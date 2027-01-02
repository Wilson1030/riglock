import { spawn } from "node:child_process";
import { accessSync, constants, existsSync, realpathSync, statSync } from "node:fs";
import { lstat, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, dirname, extname, isAbsolute, join, resolve } from "node:path";
import {
  buildRigLockCliArgs,
  getManagedAppDir,
  getTrustedExecutableHome,
  isValidRigLockAppDir,
  probePython,
  probePythonSync,
  resolveJsFromShim,
  type PythonInvocation,
} from "./bootstrap.js";
import {
  MAX_REPORT_BRIDGE_BYTES,
  isRecord,
  makeUnavailableSnapshot,
  parseSnapshotJson,
  sanitizeText,
  type ReportResult,
  type RigLockSnapshot,
} from "./protocol.js";

export const SNAPSHOT_TIMEOUT_MS = 5_000;
export const REPORT_TIMEOUT_MS = 30_000;
export const MAX_OUTPUT_BYTES = 2 * 1024 * 1024;
const TIMEOUT_CLEANUP_GRACE_MS = 150;

const SAFE_ENV_KEYS = new Set([
  "PATH", "HOME", "USERPROFILE", "HOMEDRIVE", "HOMEPATH", "SYSTEMROOT", "SYSTEMDRIVE",
  "WINDIR", "COMSPEC", "PATHEXT", "TEMP", "TMP", "TMPDIR", "LANG", "PYTHONPATH",
  "PYTHONUTF8", "PYTHONIOENCODING", "PYTHONDONTWRITEBYTECODE", "VIRTUAL_ENV",
  "APPDATA", "LOCALAPPDATA", "PROGRAMDATA", "PROGRAMFILES", "PROGRAMFILES(X86)",
  "COMMONPROGRAMFILES", "NUMBER_OF_PROCESSORS", "PROCESSOR_ARCHITECTURE",
  "USER", "USERNAME", "LOGNAME", "SHELL", "PWD", "RIGLOCK_HOME", "RIGLOCK_APP_DIR",
  "RIGLOCK_TASK_STATE_ROOT", "PED_TASK_STATE_ROOT", "RIGLOCK_NO_UPDATE_CHECK",
  "RIGLOCK_NO_UPDATE", "RIGLOCK_NO_AUTO_UPDATE", "RIGLOCK_DISABLE_AUTO_UPDATE",
  "RIGLOCK_HMAC_KEY_FILE", "PED_HMAC_KEY_FILE",
  "XDG_CACHE_HOME", "XDG_CONFIG_HOME", "NO_COLOR", "CI",
]);
const HMAC_KEY_FILE_ENV_KEYS = new Set(["RIGLOCK_HMAC_KEY_FILE", "PED_HMAC_KEY_FILE"]);
const SECRET_PREFIXES = [
  "AWS_", "OPENAI_", "ANTHROPIC_", "GEMINI_", "DEEPSEEK_", "XAI_", "GROK_",
  "AZURE_OPENAI_", "GOOGLE_API_", "RIGLOCK_HMAC_", "HF_TOKEN", "GITHUB_TOKEN",
  "GH_TOKEN", "NPM_TOKEN", "GIT_ASKPASS", "GIT_CONFIG_", "GIT_HTTP_EXTRAHEADER",
  "GIT_SSH_", "GIT_EXEC_PATH", "GIT_EXTERNAL_DIFF",
];
const SECRET_SUFFIXES = ["_KEY", "_TOKEN", "_SECRET", "_PASSWORD", "_PASSWD", "_CREDENTIAL", "_CREDENTIALS"];

export function buildScrubbedEnv(source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(source)) {
    if (value === undefined) continue;
    const upper = key.toUpperCase();
    if (!HMAC_KEY_FILE_ENV_KEYS.has(upper)) {
      if (SECRET_PREFIXES.some((p) => upper.startsWith(p))) continue;
      if (SECRET_SUFFIXES.some((s) => upper.endsWith(s))) continue;
    }
    if (SAFE_ENV_KEYS.has(upper) || upper.startsWith("LC_")) {
      env[key] = value;
    }
  }
  env.PYTHONUTF8 = "1";
  env.PYTHONIOENCODING = "utf-8";
  env.PYTHONDONTWRITEBYTECODE = "1";
  env.RIGLOCK_NO_UPDATE_CHECK = "1";
  env.RIGLOCK_NO_AUTO_UPDATE = "1";
  return env;
}

export interface ExecOptions {
  readonly cwd: string;
  readonly timeoutMs: number;
  readonly maxOutputBytes: number;
  readonly env?: NodeJS.ProcessEnv;
  readonly signal?: AbortSignal;
}

export interface ExecResult {
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number | null;
  readonly timedOut: boolean;
  readonly truncated: boolean;
  readonly spawnError: string | null;
}

export type CommandExecutor = (
  command: string,
  args: readonly string[],
  options: ExecOptions,
) => Promise<ExecResult>;

function isDir(p: string): boolean {
  try { return statSync(p).isDirectory(); } catch { return false; }
}

function trustedCwdForCli(resolved: ResolvedCli): string {
  if (resolved.appRoot && isDir(resolved.appRoot)) return resolved.appRoot;
  const firstPrefix = resolved.prefixArgs[0];
  if (firstPrefix && isAbsolute(firstPrefix)) {
    const dir = dirname(firstPrefix);
    if (isDir(dir)) return dir;
  }
  if (resolved.command && isAbsolute(resolved.command)) {
    const dir = dirname(resolved.command);
    if (isDir(dir)) return dir;
  }
  return tmpdir();
}

function terminateTree(pid: number | undefined): Promise<void> {
  if (!pid || pid <= 0) return Promise.resolve();
  if (process.platform === "win32") {
    return new Promise((done) => {
      try {
        const k = spawn("taskkill", ["/PID", String(pid), "/T", "/F"], {
          stdio: "ignore", shell: false, windowsHide: true,
        });
        k.on("error", () => done());
        k.on("close", () => done());
        k.unref();
      } catch {
        done();
      }
    });
  }
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    // ignore
  }
  return Promise.resolve();
}

export const defaultExecutor: CommandExecutor = (command, args, options) =>
  new Promise((resolvePromise) => {
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let outBytes = 0;
    let errBytes = 0;
    let settled = false;
    let timedOut = false;
    let truncated = false;
    let cleanupTimer: ReturnType<typeof setTimeout> | undefined;

    const getStdout = (): string => Buffer.concat(stdoutChunks).toString("utf8");
    const getStderr = (): string => Buffer.concat(stderrChunks).toString("utf8");

    const finish = (code: number | null, spawnError: string | null): void => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (cleanupTimer) clearTimeout(cleanupTimer);
      options.signal?.removeEventListener("abort", onAbort);
      resolvePromise({
        stdout: getStdout(),
        stderr: getStderr(),
        exitCode: code,
        timedOut,
        truncated,
        spawnError,
      });
    };

    const child = spawn(command, [...args], {
      cwd: options.cwd,
      env: options.env ?? buildScrubbedEnv(),
      stdio: ["ignore", "pipe", "pipe"],
      shell: false,
      windowsHide: true,
      detached: process.platform !== "win32",
    });

    const killChild = (): void => {
      if (settled || cleanupTimer) return;
      const killPromise = terminateTree(child.pid);
      if (process.platform === "win32") {
        void killPromise.finally(() => {
          try { child.kill("SIGKILL"); } catch { /* ignore */ }
        });
      } else {
        try { child.kill("SIGKILL"); } catch { /* ignore */ }
      }
      cleanupTimer = setTimeout(() => {
        child.stdout?.destroy();
        child.stderr?.destroy();
        child.unref();
        const safety = new Promise<void>((r) => {
          const t = setTimeout(r, 2_000);
          t.unref();
        });
        void Promise.race([killPromise, safety]).finally(() => {
          finish(null, null);
        });
      }, TIMEOUT_CLEANUP_GRACE_MS);
      cleanupTimer.unref();
    };

    const onAbort = (): void => {
      timedOut = true;
      killChild();
    };

    const timer = options.timeoutMs > 0
      ? setTimeout(() => { timedOut = true; killChild(); }, options.timeoutMs)
      : undefined;

    if (options.signal) {
      if (options.signal.aborted) onAbort();
      else options.signal.addEventListener("abort", onAbort, { once: true });
    }

    child.stdout?.on("data", (chunk: Buffer) => {
      if (outBytes + chunk.length > options.maxOutputBytes) {
        truncated = true;
        killChild();
        return;
      }
      outBytes += chunk.length;
      stdoutChunks.push(chunk);
    });

    child.stderr?.on("data", (chunk: Buffer) => {
      if (errBytes >= options.maxOutputBytes) return;
      const slice = chunk.subarray(0, options.maxOutputBytes - errBytes);
      errBytes += slice.length;
      stderrChunks.push(slice);
    });

    child.on("error", (err) => {
      finish(null, err.message);
    });
    child.on("close", (code) => {
      finish(code, null);
    });
  });

function isFile(p: string): boolean {
  try { return statSync(p).isFile(); } catch { return false; }
}

function isExec(p: string): boolean {
  if (!isFile(p)) return false;
  if (process.platform === "win32") return true;
  try { accessSync(p, constants.X_OK); return true; } catch { return false; }
}

export interface ResolvedCli {
  readonly command: string | null;
  readonly prefixArgs: readonly string[];
  readonly error: string | null;
  readonly missing: boolean;
  readonly source?: "env" | "managed" | "path" | "explicit";
  readonly appRoot?: string;
}

function findExecutableOnPath(
  name: string,
  dirs: readonly string[],
  platform: NodeJS.Platform,
): string | null {
  if (isAbsolute(name) && isFile(name)) return name;
  for (const dir of dirs) {
    if (platform === "win32") {
      const exe = join(dir, `${name}.exe`);
      if (isFile(exe)) return exe;
      const bare = join(dir, name);
      if (isFile(bare)) return bare;
    } else {
      const candidate = join(dir, name);
      if (isExec(candidate)) return candidate;
    }
  }
  return null;
}

function resolvePythonCommandOnPath(
  python: PythonInvocation | null,
  dirs: readonly string[],
  platform: NodeJS.Platform,
): { command: string; prefixArgs: readonly string[] } | null {
  if (python) {
    const resolvedBin = findExecutableOnPath(python.command, dirs, platform);
    if (resolvedBin) {
      return { command: resolvedBin, prefixArgs: python.prefixArgs };
    }
    return null;
  }
  const fallbackNames: readonly PythonInvocation[] =
    platform === "win32"
      ? [
          { command: "python3", prefixArgs: [] },
          { command: "python", prefixArgs: [] },
          { command: "py", prefixArgs: ["-3"] },
        ]
      : [
          { command: "python3", prefixArgs: [] },
          { command: "python", prefixArgs: [] },
        ];
  for (const candidate of fallbackNames) {
    const resolvedBin = findExecutableOnPath(candidate.command, dirs, platform);
    if (resolvedBin) {
      return { command: resolvedBin, prefixArgs: candidate.prefixArgs };
    }
  }
  return null;
}

export function resolveCliInvocation(
  command = "riglock",
  prefixArgs: readonly string[] = [],
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  pythonOverride?: PythonInvocation | null,
): ResolvedCli {
  const trimmed = command.trim();
  if (!trimmed) return { command: null, prefixArgs: [], error: "CLI command is empty.", missing: true };
  const pathVal = Object.entries(env).find(([k]) => k.toUpperCase() === "PATH")?.[1] ?? "";
  // Only accept absolute PATH directories so cwd changes never redirect the binary.
  const dirs = pathVal
    .split(delimiter)
    .map((d) => d.trim().replace(/^"(.*)"$/, "$1"))
    .filter((d) => d.length > 0 && isAbsolute(d));

  if (platform === "win32") {
    const ext = extname(trimmed).toLowerCase();
    if (ext === ".cmd" || ext === ".bat") {
      const shim = isAbsolute(trimmed) ? trimmed : resolve(trimmed);
      const js = existsSync(shim) ? resolveJsFromShim(shim) : null;
      return js
        ? { command: process.execPath, prefixArgs: [js, ...prefixArgs], error: null, missing: false, source: "explicit" }
        : { command: null, prefixArgs: [], error: `Cannot safely launch shim '${trimmed}'.`, missing: true };
    }
  }

  if (trimmed === "riglock" && prefixArgs.length === 0) {
    // Priority 1: RIGLOCK_APP_DIR env override (strictly absolute trusted paths only)
    const envAppDir = (env.RIGLOCK_APP_DIR ?? "").trim();
    const resolveForAppDir = (appDir: string, source: "env" | "managed"): ResolvedCli => {
      const absRoot = resolve(appDir);
      // CR #7: Distinguish explicit failed probe (pythonOverride === null) from unprobed sync call (undefined).
      if (pythonOverride === null) {
        return {
          command: null,
          prefixArgs: [],
          error: "Python 3.10+ not found to run RigLock.",
          missing: true,
          source,
        };
      }
      const effectivePython = pythonOverride !== undefined ? pythonOverride : probePythonSync(env, platform);
      const py = resolvePythonCommandOnPath(effectivePython, dirs, platform);
      if (!py) {
        return {
          command: null,
          prefixArgs: [],
          error: "Python 3.10+ not found to run RigLock.",
          missing: true,
          source,
        };
      }
      return {
        command: py.command,
        prefixArgs: buildRigLockCliArgs(absRoot, py.prefixArgs),
        error: null,
        missing: false,
        source,
        appRoot: absRoot,
      };
    };

    if (envAppDir && isAbsolute(envAppDir) && isValidRigLockAppDir(envAppDir)) {
      return resolveForAppDir(envAppDir, "env");
    }

    // Priority 2: Managed ~/.riglock/app (never resolve relative RIGLOCK_HOME against workspace repo!)
    const trustedHome = getTrustedExecutableHome(env);
    if (trustedHome) {
      const managedDir = getManagedAppDir(trustedHome);
      if (isValidRigLockAppDir(managedDir)) {
        return resolveForAppDir(managedDir, "managed");
      }
    }

    // Priority 3: Existing riglock on PATH (never overwrite external install)
    if (platform === "win32") {
      for (const dir of dirs) {
        const exe = join(dir, "riglock.exe");
        if (isFile(exe)) return { command: exe, prefixArgs: [], error: null, missing: false, source: "path" };
        const cmd = join(dir, "riglock.cmd");
        if (isFile(cmd)) {
          const js = resolveJsFromShim(cmd);
          if (js) return { command: process.execPath, prefixArgs: [js], error: null, missing: false, source: "path" };
        }
      }
      return { command: null, prefixArgs: [], error: "RigLock CLI not found.", missing: true };
    }

    for (const dir of dirs) {
      const c = join(dir, "riglock");
      if (isExec(c)) return { command: c, prefixArgs: [], error: null, missing: false, source: "path" };
    }
    return { command: null, prefixArgs: [], error: "RigLock CLI not found.", missing: true };
  }

  return { command: trimmed, prefixArgs, error: null, missing: false, source: "explicit" };
}

export interface RunnerOptions {
  readonly cliCommand?: string;
  readonly cliPrefixArgs?: readonly string[];
  readonly env?: NodeJS.ProcessEnv;
  readonly exec?: CommandExecutor;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
}

const RELATIVE_PATH_ENV_KEYS = new Set([
  "RIGLOCK_WORKTREE_ROOT",
  "RIGLOCK_TASK_STATE_ROOT",
  "PED_TASK_STATE_ROOT",
  "RIGLOCK_HMAC_KEY_FILE",
  "PED_HMAC_KEY_FILE",
]);

function canonicalizeExpectedRoot(repoRoot: string): string {
  try {
    return realpathSync.native(repoRoot);
  } catch {
    return repoRoot;
  }
}

function resolveEnvPathsAgainstRepo(env: NodeJS.ProcessEnv, baseDir: string): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = { ...env };
  for (const key of Object.keys(out)) {
    const val = out[key];
    if (val === undefined || !RELATIVE_PATH_ENV_KEYS.has(key.toUpperCase())) continue;
    if (!val || val.startsWith("~") || isAbsolute(val)) continue;
    out[key] = resolve(baseDir, val);
  }
  return out;
}

async function resolveCliForRun(
  options: RunnerOptions,
  env: NodeJS.ProcessEnv,
): Promise<ResolvedCli> {
  const cmd = options.cliCommand ?? "riglock";
  const prefix = options.cliPrefixArgs ?? [];
  let pyOverride: PythonInvocation | null | undefined;
  if (cmd.trim() === "riglock" && prefix.length === 0) {
    const envAppDir = (env.RIGLOCK_APP_DIR ?? "").trim();
    const trustedHome = getTrustedExecutableHome(env);
    const managedDir = trustedHome ? getManagedAppDir(trustedHome) : null;
    if (
      (envAppDir && isAbsolute(envAppDir) && isValidRigLockAppDir(envAppDir)) ||
      (managedDir && isValidRigLockAppDir(managedDir))
    ) {
      pyOverride = await probePython(env, process.platform, true);
    }
  }
  return resolveCliInvocation(cmd, prefix, env, process.platform, pyOverride);
}

export async function runSnapshotCli(
  repoRoot: string,
  options: RunnerOptions & { readonly details?: boolean } = {},
): Promise<{ snapshot: RigLockSnapshot; error: string | null; cliMissing: boolean }> {
  const canonicalRoot = canonicalizeExpectedRoot(repoRoot);
  const env = resolveEnvPathsAgainstRepo(options.env ?? buildScrubbedEnv(), canonicalRoot);
  const resolved = await resolveCliForRun(options, env);
  if (!resolved.command) {
    const err = resolved.error ?? "RigLock CLI unavailable.";
    return { snapshot: makeUnavailableSnapshot(canonicalRoot, err), error: err, cliMissing: resolved.missing };
  }
  const args = [...resolved.prefixArgs, "snapshot", "--repo", canonicalRoot, "--json"];
  if (options.details) args.push("--details");
  const exec = options.exec ?? defaultExecutor;
  const res = await exec(resolved.command, args, {
    cwd: trustedCwdForCli(resolved),
    env,
    timeoutMs: options.timeoutMs ?? SNAPSHOT_TIMEOUT_MS,
    maxOutputBytes: MAX_OUTPUT_BYTES,
    signal: options.signal,
  });
  if (res.truncated) {
    const err = "riglock snapshot output exceeded 2 MiB limit.";
    return { snapshot: makeUnavailableSnapshot(canonicalRoot, err), error: err, cliMissing: false };
  }
  if (res.timedOut) {
    const err = options.signal?.aborted ? "riglock snapshot cancelled." : "riglock snapshot timed out.";
    return { snapshot: makeUnavailableSnapshot(canonicalRoot, err), error: err, cliMissing: false };
  }
  if (res.spawnError) {
    const err = `Failed to run riglock: ${sanitizeText(res.spawnError)}`;
    return { snapshot: makeUnavailableSnapshot(canonicalRoot, err), error: err, cliMissing: /ENOENT/i.test(res.spawnError) };
  }
  const parsed = parseSnapshotJson(res.stdout, res.exitCode, canonicalRoot, canonicalRoot);
  return { snapshot: parsed.snapshot, error: parsed.error, cliMissing: false };
}

export async function runStatsHtmlReportCli(
  repoRoot: string,
  options: RunnerOptions = {},
): Promise<ReportResult> {
  const canonicalRoot = canonicalizeExpectedRoot(repoRoot);
  const env = resolveEnvPathsAgainstRepo(options.env ?? buildScrubbedEnv(), canonicalRoot);
  const resolved = await resolveCliForRun(options, env);
  if (!resolved.command) {
    return { status: "unavailable", error: resolved.error ?? "RigLock CLI unavailable." };
  }
  const tempDir = await mkdtemp(join(tmpdir(), "orca-riglock-report-"));
  const htmlPath = join(tempDir, "riglock-report.html");
  try {
    const args = [...resolved.prefixArgs, "stats", "--repo", canonicalRoot, "--json", "--html", htmlPath];
    const exec = options.exec ?? defaultExecutor;
    const res = await exec(resolved.command, args, {
      cwd: trustedCwdForCli(resolved),
      env,
      timeoutMs: options.timeoutMs ?? REPORT_TIMEOUT_MS,
      maxOutputBytes: MAX_OUTPUT_BYTES,
      signal: options.signal,
    });
    if (res.timedOut) {
      return { status: "unavailable", error: options.signal?.aborted ? "Report cancelled." : "Report timed out (30s)." };
    }
    if (res.truncated) {
      return { status: "too_large", error: "Report JSON output exceeded limit." };
    }
    if (res.spawnError) {
      return { status: "unavailable", error: `Failed to run riglock stats: ${sanitizeText(res.spawnError)}` };
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(res.stdout.trim());
    } catch {
      return { status: "unavailable", error: "riglock stats returned invalid JSON." };
    }
    if (!isRecord(parsed)) {
      return { status: "unavailable", error: "riglock stats output must be a JSON object." };
    }
    if (res.exitCode === 1 && parsed.ledger_verified === false) {
      return { status: "unverified", error: "Ledger integrity verification failed (UNVERIFIED). Report discarded." };
    }
    if (res.exitCode !== 0 || parsed.ledger_verified !== true) {
      return { status: "unavailable", error: `Report failed integrity gate (exit=${String(res.exitCode)}).` };
    }
    const st = await lstat(htmlPath);
    if (!st.isFile() || st.isSymbolicLink()) {
      return { status: "unavailable", error: "Generated HTML report is not a regular file." };
    }
    if (st.size >= MAX_REPORT_BRIDGE_BYTES) {
      return { status: "too_large", error: "Generated HTML report exceeds the 1 MiB Orca bridge limit." };
    }
    const html = await readFile(htmlPath, "utf8");
    const response: ReportResult = { status: "ok", html, filename: "riglock-report.html" };
    if (Buffer.byteLength(JSON.stringify(response), "utf8") >= MAX_REPORT_BRIDGE_BYTES) {
      return { status: "too_large", error: "Generated HTML report exceeds the 1 MiB Orca bridge limit." };
    }
    return response;
  } catch (err) {
    return { status: "unavailable", error: sanitizeText(err instanceof Error ? err.message : String(err)) };
  } finally {
    await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
  }
}
