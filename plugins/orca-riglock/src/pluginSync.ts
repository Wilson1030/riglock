import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  accessSync,
  closeSync,
  constants,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  realpathSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { delimiter, dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import {
  compareSemver,
  createDefaultFetcher,
  findEnclosingGitRoot,
  getRigLockHome,
  isAutoUpdateBlocked,
  parseStableSemver,
  readJsonSafe,
  renameWithRetry,
  writeJsonAtomic,
  type HttpFetcher,
} from "./bootstrap.js";
import {
  sanitizeText,
  type PluginSyncState,
  type PluginSyncStatus,
} from "./protocol.js";

export const PLUGIN_ID = "riglock" as const;
export const PLUGIN_KEY_DEFAULT = "wilson1030.riglock" as const;
export const PLUGIN_RELEASES_API =
  "https://api.github.com/repos/Wilson1030/riglock/contents/plugins/orca-riglock/orca-plugin.json?ref=main" as const;
export const PLUGIN_MANIFEST_API = PLUGIN_RELEASES_API;
export const PLUGIN_SYNC_STATE_FILE = "plugin_sync_state.json" as const;
export const PLUGIN_UPDATER_LOCK_FILE = "plugin_updater.lock" as const;
export const PLUGIN_RUNNER_REL = join("run", "plugin-sync-runner.mjs");
export const PLUGIN_SYNC_COOLDOWN_MS = 24 * 60 * 60 * 1000;
export const PLUGIN_PREFLIGHT_COOLDOWN_MS = 60 * 60 * 1000;
export const PLUGIN_RESTART_COOLDOWN_MS = 60 * 1000;
export const PLUGIN_STALE_LOCK_MS = 5 * 60 * 1000;
export const PLUGIN_MAX_CONSECUTIVE_FAILURES = 3;
export const PLUGIN_TRAMPOLINE_DELAY_MS = 500;
export const PLUGIN_MANUAL_UPDATE_HINT =
  "Orca CLI not found. Update RigLock manually from the Orca Plugins page." as const;
export const PLUGIN_BACKOFF_SCHEDULE_MS = [
  1 * 60 * 60 * 1000,
  6 * 60 * 60 * 1000,
  24 * 60 * 60 * 1000,
] as const;

const PLUGIN_LIST_TIMEOUT_MS = 10_000;
const PLUGIN_CHECK_TIMEOUT_MS = 5_000;
const MAX_LIST_BYTES = 2 * 1024 * 1024;
const MAX_TEXT_BYTES = 1024 * 1024;
const PLUGIN_KEY_RE = /^[a-z0-9][a-z0-9._-]{0,127}$/i;
const BARE_CMD_RE = /^[a-zA-Z0-9._-]+$/;
const TRUSTED_REPO_RE =
  /^(?:git\+)?https:\/\/github\.com\/wilson1030\/(?:riglock|orca-riglock)(?:\.git)?(?:\/|$)/i;
const OFFICIAL_MIRROR_RE =
  /^(?:git\+)?https:\/\/github\.com\/stablyai\/orca-community-mirror(?:\.git)?(?:\/|$)/i;

const VALID_SYNC_STATUSES = new Set<string>([
  "idle",
  "checking",
  "scheduled",
  "up_to_date",
  "updated",
  "approval_required",
  "circuit_open",
  "error",
  "skipped",
]);

const TRAMPOLINE_SAFE_ENV_KEYS = new Set([
  "PATH",
  "HOME",
  "USERPROFILE",
  "HOMEDRIVE",
  "HOMEPATH",
  "SYSTEMROOT",
  "SYSTEMDRIVE",
  "WINDIR",
  "COMSPEC",
  "PATHEXT",
  "TEMP",
  "TMP",
  "TMPDIR",
  "LANG",
  "APPDATA",
  "LOCALAPPDATA",
  "PROGRAMDATA",
  "PROGRAMFILES",
  "PROGRAMFILES(X86)",
  "COMMONPROGRAMFILES",
  "USER",
  "USERNAME",
  "LOGNAME",
  "SHELL",
  "XDG_CACHE_HOME",
  "XDG_CONFIG_HOME",
  "XDG_DATA_HOME",
  "NO_COLOR",
  "RIGLOCK_HOME",
  "ORCA_CLI_COMMAND",
  "ORCA_ENVIRONMENT",
]);

const SECRET_PREFIXES = [
  "AWS_",
  "OPENAI_",
  "ANTHROPIC_",
  "GEMINI_",
  "DEEPSEEK_",
  "XAI_",
  "GROK_",
  "AZURE_OPENAI_",
  "GOOGLE_API_",
  "RIGLOCK_HMAC_",
  "HF_TOKEN",
  "GITHUB_TOKEN",
  "GH_TOKEN",
  "NPM_TOKEN",
  "ORCA_PAIRING_CODE",
];
const SECRET_SUFFIXES = [
  "_KEY",
  "_TOKEN",
  "_SECRET",
  "_PASSWORD",
  "_PASSWD",
  "_CREDENTIAL",
  "_CREDENTIALS",
];

function isFile(p: string): boolean {
  try {
    return statSync(p).isFile();
  } catch {
    return false;
  }
}

function isExec(p: string, platform: NodeJS.Platform): boolean {
  if (!isFile(p)) return false;
  if (platform === "win32") return true;
  try {
    accessSync(p, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function canonicalizeDeepest(targetPath: string): string {
  const abs = resolve(targetPath);
  const tail: string[] = [];
  let cursor = abs;
  while (true) {
    if (existsSync(cursor)) {
      try {
        const real = realpathSync.native(cursor);
        return tail.length > 0 ? join(real, ...tail.reverse()) : real;
      } catch {
        return abs;
      }
    }
    const parent = dirname(cursor);
    if (parent === cursor) return abs;
    const rel = relative(parent, cursor);
    if (rel) tail.push(rel);
    cursor = parent;
  }
}

function pathExistsOrLstat(p: string): ReturnType<typeof lstatSync> | null {
  try {
    return lstatSync(p);
  } catch {
    return null;
  }
}

function isStrictlyInside(baseDir: string, candidatePath: string): boolean {
  const rel = relative(baseDir, candidatePath);
  return Boolean(rel && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

export interface SafePluginSyncPaths {
  readonly riglockHome: string;
  readonly runDir: string;
  readonly runnerPath: string;
  readonly statePath: string;
  readonly lockPath: string;
}

/**
 * Verifies that `riglockHome`, `runDir`, `runnerPath`, `statePath`, and `lockPath`
 * are not symlinks/junctions, resolve strictly inside `riglockHome`, and do not
 * reside inside any Git working tree.
 */
export function assertSafePluginSyncPaths(riglockHome: string): SafePluginSyncPaths {
  const absHome = resolve(riglockHome);
  const homeLstat = pathExistsOrLstat(absHome);
  if (homeLstat) {
    if (homeLstat.isSymbolicLink() || !homeLstat.isDirectory()) {
      throw new Error("Refusing unsafe RIGLOCK_HOME (symlink/junction or non-directory).");
    }
  }
  const realHome = canonicalizeDeepest(absHome);
  const homeGit = findEnclosingGitRoot(absHome) ?? findEnclosingGitRoot(realHome);
  if (homeGit) {
    throw new Error(`Refusing to write plugin sync files inside a Git working tree (${homeGit}).`);
  }

  const checkChild = (childRel: string, expectKind: "dir" | "file"): string => {
    const lexicalPath = join(realHome, childRel);
    const lst = pathExistsOrLstat(lexicalPath);
    if (lst) {
      if (lst.isSymbolicLink()) {
        throw new Error(`Refusing symlink/junction at plugin sync path: ${childRel}`);
      }
      if (expectKind === "dir" && !lst.isDirectory()) {
        throw new Error(`Expected directory at plugin sync path: ${childRel}`);
      }
      if (expectKind === "file" && !lst.isFile()) {
        throw new Error(`Expected regular file at plugin sync path: ${childRel}`);
      }
    }
    const realChild = canonicalizeDeepest(lexicalPath);
    if (!isStrictlyInside(realHome, realChild)) {
      throw new Error(`Plugin sync path escapes RIGLOCK_HOME: ${childRel}`);
    }
    const childGit = findEnclosingGitRoot(realChild);
    if (childGit) {
      throw new Error(`Refusing plugin sync target inside a Git working tree (${childGit}).`);
    }
    return realChild;
  };

  const runDir = checkChild("run", "dir");
  const runnerPath = checkChild(PLUGIN_RUNNER_REL, "file");
  if (!isStrictlyInside(runDir, runnerPath)) {
    throw new Error("Plugin sync runner escapes run directory.");
  }
  const statePath = checkChild(PLUGIN_SYNC_STATE_FILE, "file");
  const lockPath = checkChild(PLUGIN_UPDATER_LOCK_FILE, "file");

  return { riglockHome: realHome, runDir, runnerPath, statePath, lockPath };
}

export function isValidPluginKey(key: string): boolean {
  const trimmed = key.trim();
  if (!PLUGIN_KEY_RE.test(trimmed)) return false;
  const lower = trimmed.toLowerCase();
  return lower === PLUGIN_ID || lower.endsWith(`.${PLUGIN_ID}`);
}

export function classifySyncErrorCategory(code: string | null | undefined, message: string): string {
  const combined = `${code ?? ""} ${message}`.toLowerCase();
  if (combined.includes("git_auth_failed")) return "git_auth_failed";
  if (combined.includes("approval_required") || combined.includes("approval_stale")) return "approval_required";
  if (combined.includes("timed out") || combined.includes("timeout")) return "timeout";
  if (combined.includes("unauth") || combined.includes("401") || combined.includes("403") || combined.includes("auth")) {
    return "auth_failed";
  }
  if (combined.includes("enotfound") || combined.includes("network") || combined.includes("econn")) {
    return "network_error";
  }
  if (combined.includes("not found") || combined.includes("enoent")) return "not_found";
  if (combined.includes("spawn")) return "spawn_error";
  return "update_failed";
}

export function sanitizeSecretError(raw: string, maxLen = 200): string {
  const scrubbed = raw
    .replace(
      /(gh[pousr]_[A-Za-z0-9_]{8,}|github_pat_[A-Za-z0-9_]{8,}|sk-[A-Za-z0-9_-]{8,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{20,}|xox[baprs]-[A-Za-z0-9-]{8,})/gi,
      "[REDACTED]",
    )
    .replace(/((?:Bearer|Basic)\s+)[A-Za-z0-9._~+/=-]+/gi, "$1[REDACTED]")
    .replace(/([a-z][a-z0-9+.-]*:\/\/)[^@\s/]+@/gi, "$1[REDACTED]@")
    .replace(
      /\b([A-Za-z0-9_.-]*(?:token|secret|pass(?:word|wd)?|api[_-]?key|private[_-]?key|access[_-]?key|auth|credential|cookie|session|pairing)[A-Za-z0-9_.-]*)\s*([:=])\s*(?:"[^"]*"|'[^']*'|[^\s,;&"']+)/gi,
      "$1$2[REDACTED]",
    )
    .replace(
      /\b([A-Z][A-Z0-9_]{2,})=(?:"[^"]*"|'[^']*'|[^\s,;&"']+)/g,
      "$1=[REDACTED]",
    );
  return sanitizeText(scrubbed, maxLen);
}

export function buildTrampolineEnv(source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(source)) {
    if (value === undefined) continue;
    const upper = key.toUpperCase();
    if (SECRET_PREFIXES.some((p) => upper.startsWith(p))) continue;
    if (SECRET_SUFFIXES.some((s) => upper.endsWith(s))) continue;
    if (TRAMPOLINE_SAFE_ENV_KEYS.has(upper) || upper.startsWith("LC_")) {
      env[key] = value;
    }
  }
  if (typeof process.versions.electron === "string" && process.versions.electron.length > 0) {
    env.ELECTRON_RUN_AS_NODE = "1";
  }
  env.NO_COLOR = "1";
  return env;
}

export function makeDefaultPluginSyncState(
  overrides: Partial<PluginSyncState> = {},
): PluginSyncState {
  return {
    status: "idle",
    pluginKey: null,
    currentVersion: null,
    targetVersion: null,
    approvalRequired: false,
    approvalVersion: null,
    approvalCommand: null,
    approvalGrants: [],
    consecutiveFailures: 0,
    lastFailedTargetVersion: null,
    lastCheckedAt: null,
    lastUpdatedAt: null,
    lastAttemptAt: null,
    backoffUntil: null,
    lastError: null,
    manualHint: null,
    ...overrides,
  };
}

function asNullableString(value: unknown, maxLen = 400): string | null {
  return typeof value === "string" && value.trim() ? sanitizeText(value, maxLen) : null;
}

function asNullableNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

export function getPluginSyncStatePath(riglockHome: string): string {
  return join(riglockHome, PLUGIN_SYNC_STATE_FILE);
}

export function getPluginRunnerPath(riglockHome: string): string {
  return join(riglockHome, PLUGIN_RUNNER_REL);
}

export function getPluginUpdaterLockPath(riglockHome: string): string {
  return join(riglockHome, PLUGIN_UPDATER_LOCK_FILE);
}

export function readPluginSyncState(riglockHome: string): PluginSyncState {
  const absHome = resolve(riglockHome);
  const homeLstat = pathExistsOrLstat(absHome);
  if (homeLstat && (homeLstat.isSymbolicLink() || !homeLstat.isDirectory())) {
    return makeDefaultPluginSyncState();
  }
  const statePath = getPluginSyncStatePath(absHome);
  const stateLstat = pathExistsOrLstat(statePath);
  if (stateLstat && (stateLstat.isSymbolicLink() || !stateLstat.isFile())) {
    return makeDefaultPluginSyncState();
  }
  const raw = readJsonSafe(statePath);
  const statusStr = typeof raw.status === "string" && VALID_SYNC_STATUSES.has(raw.status)
    ? (raw.status as PluginSyncStatus)
    : "idle";
  const rawGrants = Array.isArray(raw.approvalGrants) ? raw.approvalGrants : [];
  const approvalGrants: string[] = [];
  for (const item of rawGrants) {
    if (typeof item === "string" && item.trim()) {
      approvalGrants.push(sanitizeText(item, 200));
    }
    if (approvalGrants.length >= 20) break;
  }
  const consecutiveFailures =
    typeof raw.consecutiveFailures === "number" &&
    Number.isInteger(raw.consecutiveFailures) &&
    raw.consecutiveFailures >= 0
      ? raw.consecutiveFailures
      : 0;
  return {
    status: statusStr,
    pluginKey: asNullableString(raw.pluginKey, 128),
    currentVersion: asNullableString(raw.currentVersion, 64),
    targetVersion: asNullableString(raw.targetVersion, 64),
    approvalRequired: raw.approvalRequired === true,
    approvalVersion:
      raw.approvalRequired === true
        ? (asNullableString(raw.approvalVersion, 64) ?? asNullableString(raw.targetVersion, 64))
        : asNullableString(raw.approvalVersion, 64),
    approvalCommand: asNullableString(raw.approvalCommand, 600),
    approvalGrants,
    consecutiveFailures,
    lastFailedTargetVersion: asNullableString(raw.lastFailedTargetVersion, 64),
    lastCheckedAt: asNullableNumber(raw.lastCheckedAt),
    lastUpdatedAt: asNullableNumber(raw.lastUpdatedAt),
    lastAttemptAt: asNullableNumber(raw.lastAttemptAt),
    backoffUntil: asNullableNumber(raw.backoffUntil),
    lastError: asNullableString(raw.lastError, 240),
    manualHint: asNullableString(raw.manualHint, 240),
  };
}

async function writePluginSyncStateAtomic(riglockHome: string, state: PluginSyncState): Promise<void> {
  const safe = assertSafePluginSyncPaths(riglockHome);
  await writeJsonAtomic(safe.statePath, { ...state });
}

export interface OrcaInvocation {
  readonly command: string;
  readonly prefixArgs: readonly string[];
}

function isTrustedExecutablePath(candidate: string, platform: NodeJS.Platform): string | null {
  if (!isExec(candidate, platform)) return null;
  let realCandidate: string;
  try {
    realCandidate = realpathSync.native(candidate);
  } catch {
    return null;
  }
  if (findEnclosingGitRoot(candidate) !== null || findEnclosingGitRoot(realCandidate) !== null) {
    return null;
  }
  return realCandidate;
}

function isLinuxScreenReaderOrca(filePath: string): boolean {
  try {
    const fd = openSync(filePath, "r");
    try {
      const buf = Buffer.alloc(512);
      const bytesRead = readSync(fd, buf, 0, buf.length, 0);
      const head = buf.subarray(0, bytesRead).toString("utf8");
      if (/^#!.*\bpython/i.test(head) && /\borca\b/i.test(head) && /(import\s+orca|from\s+orca|gi\.repository)/i.test(head)) {
        return true;
      }
    } finally {
      closeSync(fd);
    }
  } catch {
    return false;
  }
  return false;
}

export function resolveOrcaExecutable(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  explicit?: { readonly command?: string; readonly prefixArgs?: readonly string[] },
): OrcaInvocation | null {
  const isShellScript = (p: string): boolean => {
    const ext = extname(p).toLowerCase();
    return platform === "win32" && (ext === ".cmd" || ext === ".bat" || ext === ".ps1");
  };

  if (explicit?.command) {
    const cmd = explicit.command.trim();
    if (!cmd || cmd.includes("\0") || isShellScript(cmd)) return null;
    if (isAbsolute(cmd)) {
      const trusted = isTrustedExecutablePath(cmd, platform);
      return trusted ? { command: trusted, prefixArgs: [...(explicit.prefixArgs ?? [])] } : null;
    }
    if (BARE_CMD_RE.test(cmd)) {
      const fromPath = findInPath(cmd, env, platform, false);
      if (fromPath) return { command: fromPath, prefixArgs: [...(explicit.prefixArgs ?? [])] };
    }
    return null;
  }

  const envCmd = (env.ORCA_CLI_COMMAND ?? "").trim();
  if (envCmd && !envCmd.includes("\0") && !isShellScript(envCmd)) {
    if (isAbsolute(envCmd)) {
      const trusted = isTrustedExecutablePath(envCmd, platform);
      if (trusted) return { command: trusted, prefixArgs: [] };
    } else if (BARE_CMD_RE.test(envCmd)) {
      const fromPath = findInPath(envCmd, env, platform, platform === "linux" && envCmd === "orca");
      if (fromPath) return { command: fromPath, prefixArgs: [] };
    }
  }

  if (platform === "linux") {
    const ideMatch = findInPath("orca-ide", env, platform, false);
    if (ideMatch) return { command: ideMatch, prefixArgs: [] };
  }

  const pathMatch = findInPath("orca", env, platform, platform === "linux");
  if (pathMatch) return { command: pathMatch, prefixArgs: [] };

  if (platform === "win32") {
    const localAppData = (env.LOCALAPPDATA ?? "").trim();
    if (localAppData && isAbsolute(localAppData)) {
      const candidate = join(localAppData, "Programs", "orca", "resources", "bin", "orca.exe");
      const trusted = isTrustedExecutablePath(candidate, platform);
      if (trusted) return { command: trusted, prefixArgs: [] };
    }
  }
  return null;
}

function findInPath(
  name: string,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  filterLinuxScreenReader: boolean,
): string | null {
  const pathVal = Object.entries(env).find(([k]) => k.toUpperCase() === "PATH")?.[1] ?? "";
  const sepChar = platform === "win32" ? ";" : delimiter;
  const dirs = pathVal
    .split(sepChar)
    .map((d) => d.trim().replace(/^"(.*)"$/, "$1"))
    .filter((d) => d.length > 0 && isAbsolute(d));

  for (const dir of dirs) {
    const candidate =
      platform === "win32"
        ? name.toLowerCase().endsWith(".exe")
          ? join(dir, name)
          : join(dir, `${name}.exe`)
        : join(dir, name);
    const trusted = isTrustedExecutablePath(candidate, platform);
    if (!trusted) continue;
    if (filterLinuxScreenReader && isLinuxScreenReaderOrca(trusted)) continue;
    return trusted;
  }
  return null;
}

export interface InstalledPluginInfo {
  readonly pluginKey: string;
  readonly version: string;
  readonly sourceKind: "marketplace" | "git";
}

function runOrcaListProcess(
  orca: OrcaInvocation,
  env: NodeJS.ProcessEnv,
): Promise<{ exitCode: number | null; stdout: string; stderr: string; error: string | null }> {
  return new Promise((done) => {
    let settled = false;
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let outBytes = 0;
    let errBytes = 0;

    const finish = (exitCode: number | null, error: string | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      done({
        exitCode,
        stdout: Buffer.concat(stdoutChunks).toString("utf8"),
        stderr: Buffer.concat(stderrChunks).toString("utf8"),
        error,
      });
    };

    let child: ChildProcess;
    try {
      child = spawn(orca.command, [...orca.prefixArgs, "plugin", "list", "--json"], {
        cwd: homedir(),
        env: buildTrampolineEnv(env),
        stdio: ["ignore", "pipe", "pipe"],
        shell: false,
        windowsHide: true,
      });
    } catch (err) {
      finish(null, err instanceof Error ? err.message : String(err));
      return;
    }

    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        // ignore
      }
      finish(null, "Timed out listing Orca plugins.");
    }, PLUGIN_LIST_TIMEOUT_MS);
    timer.unref();

    child.stdout?.on("data", (chunk: Buffer) => {
      if (outBytes + chunk.length > MAX_LIST_BYTES) {
        try {
          child.kill("SIGKILL");
        } catch {
          // ignore
        }
        finish(null, "orca plugin list output exceeded size limit.");
        return;
      }
      outBytes += chunk.length;
      stdoutChunks.push(chunk);
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      if (errBytes < 64 * 1024) {
        const slice = chunk.subarray(0, 64 * 1024 - errBytes);
        errBytes += slice.length;
        stderrChunks.push(slice);
      }
    });
    child.on("error", (err) => finish(null, err.message));
    child.on("close", (code) => finish(code, null));
  });
}

function isTrustedPluginSource(
  row: Record<string, unknown>,
  source: Record<string, unknown>,
  key: string,
): boolean {
  if (key.toLowerCase() !== PLUGIN_KEY_DEFAULT) return false;
  if (typeof row.publisher === "string" && row.publisher.trim().toLowerCase() !== "wilson1030") {
    return false;
  }
  const repo = typeof row.repository === "string" ? row.repository.trim() : "";
  if (repo && !TRUSTED_REPO_RE.test(repo)) return false;

  const authorRepo = typeof source.authorRepository === "string" ? source.authorRepository.trim() : "";
  if (authorRepo && !TRUSTED_REPO_RE.test(authorRepo)) return false;

  const sourceUrl = typeof source.url === "string" ? source.url.trim() : "";
  if (sourceUrl) {
    const trustedDirect = TRUSTED_REPO_RE.test(sourceUrl);
    const trustedMirror = OFFICIAL_MIRROR_RE.test(sourceUrl) && Boolean(authorRepo && TRUSTED_REPO_RE.test(authorRepo));
    if (!trustedDirect && !trustedMirror) return false;
  }
  return true;
}

export function parseInstalledPluginFromList(rawJson: string): InstalledPluginInfo | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
  const root = parsed as { ok?: unknown; result?: { plugins?: unknown } };
  if (root.ok !== true || !Array.isArray(root.result?.plugins)) return null;

  for (const item of root.result.plugins) {
    if (typeof item !== "object" || item === null || Array.isArray(item)) continue;
    const row = item as Record<string, unknown>;
    const key = typeof row.pluginKey === "string" ? row.pluginKey.trim() : "";
    if (!isValidPluginKey(key)) continue;
    if (row.isDev === true || row.bundled === true) continue;
    const source =
      typeof row.source === "object" && row.source !== null && !Array.isArray(row.source)
        ? (row.source as Record<string, unknown>)
        : null;
    if (!source) continue;
    const kind = source.kind;
    if (kind !== "marketplace" && kind !== "git") continue;
    if (!isTrustedPluginSource(row, source, key)) continue;
    const version = typeof row.version === "string" ? row.version.trim() : "";
    if (!parseStableSemver(version)) continue;

    return {
      pluginKey: key,
      version,
      sourceKind: kind,
    };
  }
  return null;
}

export async function discoverInstalledPlugin(
  orca: OrcaInvocation,
  env: NodeJS.ProcessEnv = process.env,
): Promise<InstalledPluginInfo | null> {
  const res = await runOrcaListProcess(orca, env);
  if (res.error || res.exitCode !== 0) return null;
  return parseInstalledPluginFromList(res.stdout);
}

function readLockToken(lockPath: string): string | null {
  const lst = pathExistsOrLstat(lockPath);
  if (!lst || lst.isSymbolicLink() || !lst.isFile()) return null;
  try {
    const content = readFileSync(lockPath, "utf8");
    const firstLine = content.split(/\r?\n/, 1)[0]?.trim() ?? "";
    return firstLine || null;
  } catch {
    return null;
  }
}

export type AcquirePluginLockResult =
  | { readonly status: "acquired"; readonly lockPath: string; readonly token: string }
  | { readonly status: "busy" }
  | { readonly status: "error"; readonly error: string };

export function tryAcquirePluginLock(riglockHome: string): AcquirePluginLockResult {
  let safe: SafePluginSyncPaths;
  try {
    safe = assertSafePluginSyncPaths(riglockHome);
    mkdirSync(safe.riglockHome, { recursive: true });
    safe = assertSafePluginSyncPaths(safe.riglockHome);
  } catch (err) {
    return {
      status: "error",
      error: sanitizeSecretError(err instanceof Error ? err.message : String(err)),
    };
  }
  const token = randomUUID();
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const fd = openSync(safe.lockPath, "wx");
      try {
        writeFileSync(fd, `${token}\n${String(process.pid)}\n${String(Date.now())}\n`, "utf8");
      } finally {
        closeSync(fd);
      }
      return { status: "acquired", lockPath: safe.lockPath, token };
    } catch (err) {
      const code = String((err as NodeJS.ErrnoException)?.code ?? "");
      if (code === "EEXIST") {
        const lst = pathExistsOrLstat(safe.lockPath);
        if (!lst || lst.isSymbolicLink() || !lst.isFile()) return { status: "busy" };
        if (Date.now() - Number(lst.mtimeMs) > PLUGIN_STALE_LOCK_MS) {
          try {
            unlinkSync(safe.lockPath);
            continue;
          } catch {
            return { status: "busy" };
          }
        }
        return { status: "busy" };
      }
      return {
        status: "error",
        error: sanitizeSecretError(err instanceof Error ? err.message : String(err)),
      };
    }
  }
  return { status: "busy" };
}

export function acquirePluginLock(riglockHome: string): { lockPath: string; token: string } | null {
  const res = tryAcquirePluginLock(riglockHome);
  return res.status === "acquired" ? { lockPath: res.lockPath, token: res.token } : null;
}

export function releasePluginLock(lockPath: string, token: string): void {
  if (!token) return;
  const currentToken = readLockToken(lockPath);
  if (currentToken !== token) return;
  try {
    unlinkSync(lockPath);
  } catch {
    // ignore
  }
}

/**
 * Self-contained detached trampoline runner written to ~/.riglock/run/plugin-sync-runner.mjs.
 * Uses only Node built-in modules, refuses symlinks/junctions/Git trees, re-checks state inside
 * the lock before invoking `orca plugin update`, scrubs secrets from errors, and never uses a shell.
 */
export function buildTrampolineScript(): string {
  return `import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  realpathSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

const MAX_FAILURES = ${PLUGIN_MAX_CONSECUTIVE_FAILURES};
const BACKOFF_MS = [${PLUGIN_BACKOFF_SCHEDULE_MS.join(", ")}];
const STALE_LOCK_MS = ${PLUGIN_STALE_LOCK_MS};
const UPDATE_TIMEOUT_MS = 120 * 1000;
const MAX_OUTPUT_BYTES = 2 * 1024 * 1024;
const RETRY_DELAYS_MS = [50, 100, 150, 200, 250];
const PLUGIN_KEY_RE = /^[a-z0-9][a-z0-9._-]{0,127}$/i;
const SEMVER_CORE_RE = /^(?:v|V)?(0|[1-9][0-9]*)\\.(0|[1-9][0-9]*)\\.(0|[1-9][0-9]*)$/;

function parseSemver(v) {
  if (typeof v !== "string") return null;
  const m = SEMVER_CORE_RE.exec(v.trim());
  if (!m) return null;
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

function cmpSemver(a, b) {
  if (a[0] !== b[0]) return a[0] - b[0];
  if (a[1] !== b[1]) return a[1] - b[1];
  return a[2] - b[2];
}

function findGitRoot(targetPath) {
  let cursor = resolve(targetPath);
  while (true) {
    if (existsSync(join(cursor, ".git"))) return cursor;
    const parent = dirname(cursor);
    if (parent === cursor) return null;
    cursor = parent;
  }
}

function assertSafeFile(filePath, expectedDir) {
  const abs = resolve(filePath);
  if (findGitRoot(abs)) return false;
  let lst = null;
  try { lst = lstatSync(abs); } catch {}
  if (lst && (lst.isSymbolicLink() || !lst.isFile())) return false;
  const parent = dirname(abs);
  let pLst = null;
  try { pLst = lstatSync(parent); } catch {}
  if (!pLst || pLst.isSymbolicLink() || !pLst.isDirectory()) return false;
  let realParent = "";
  try { realParent = realpathSync.native(parent); } catch { return false; }
  if (findGitRoot(realParent)) return false;
  if (expectedDir) {
    const rel = relative(expectedDir, resolve(realParent, relative(parent, abs)));
    if (!rel || rel === ".." || rel.startsWith(".." + sep) || isAbsolute(rel)) return false;
  }
  return true;
}

function classifyError(code, message) {
  const combined = ((code || "") + " " + (message || "")).toLowerCase();
  if (combined.includes("git_auth_failed")) return "git_auth_failed";
  if (combined.includes("approval_required") || combined.includes("approval_stale")) return "approval_required";
  if (combined.includes("timed out") || combined.includes("timeout")) return "timeout";
  if (combined.includes("unauth") || combined.includes("401") || combined.includes("403") || combined.includes("auth")) return "auth_failed";
  if (combined.includes("enotfound") || combined.includes("network") || combined.includes("econn")) return "network_error";
  if (combined.includes("not found") || combined.includes("enoent")) return "not_found";
  if (combined.includes("spawn")) return "spawn_error";
  return "update_failed";
}

function sanitize(raw, maxLen = 200) {
  if (typeof raw !== "string") return "";
  const scrubbed = raw
    .replace(/(gh[pousr]_[A-Za-z0-9_]{8,}|github_pat_[A-Za-z0-9_]{8,}|sk-[A-Za-z0-9_-]{8,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{20,}|xox[baprs]-[A-Za-z0-9-]{8,})/gi, "[REDACTED]")
    .replace(/((?:Bearer|Basic)\\s+)[A-Za-z0-9._~+/=-]+/gi, "$1[REDACTED]")
    .replace(/([a-z][a-z0-9+.-]*:\\/\\/)[^@\\s/]+@/gi, "$1[REDACTED]@")
    .replace(/\\b([A-Za-z0-9_.-]*(?:token|secret|pass(?:word|wd)?|api[_-]?key|private[_-]?key|access[_-]?key|auth|credential|cookie|session|pairing)[A-Za-z0-9_.-]*)\\s*([:=])\\s*(?:"[^"]*"|'[^']*'|[^\\s,;&"']+)/gi, "$1$2[REDACTED]")
    .replace(/\\b([A-Z][A-Z0-9_]{2,})=(?:"[^"]*"|'[^']*'|[^\\s,;&"']+)/g, "$1=[REDACTED]")
    .replace(/[\\x00-\\x08\\x0b\\x0c\\x0e-\\x1f\\x7f]/g, " ")
    .trim();
  return scrubbed.length > maxLen ? scrubbed.slice(0, maxLen - 3) + "..." : scrubbed;
}

function readState(statePath) {
  try {
    const lst = lstatSync(statePath);
    if (lst.isSymbolicLink() || !lst.isFile()) return {};
    const raw = JSON.parse(readFileSync(statePath, "utf8"));
    return raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  } catch {
    return {};
  }
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function writeStateAtomic(statePath, state, expectedDir) {
  if (!assertSafeFile(statePath, expectedDir)) return;
  mkdirSync(dirname(statePath), { recursive: true });
  const tmpPath = statePath + "." + randomUUID() + ".tmp";
  writeFileSync(tmpPath, JSON.stringify(state, null, 2) + "\\n", "utf8");
  for (let i = 0; i < RETRY_DELAYS_MS.length; i += 1) {
    try {
      renameSync(tmpPath, statePath);
      return;
    } catch (err) {
      const code = err && typeof err.code === "string" ? err.code : "";
      const retryable = code === "EPERM" || code === "EBUSY" || code === "EACCES";
      if (!retryable || i + 1 >= RETRY_DELAYS_MS.length) {
        try { rmSync(tmpPath, { force: true }); } catch {}
        throw err;
      }
      await sleep(RETRY_DELAYS_MS[i]);
    }
  }
}

function readLockToken(lockPath) {
  try {
    const lst = lstatSync(lockPath);
    if (lst.isSymbolicLink() || !lst.isFile()) return null;
    const first = readFileSync(lockPath, "utf8").split(/\\r?\\n/, 1)[0];
    return first ? first.trim() : null;
  } catch {
    return null;
  }
}

function acquireOrVerifyLock(lockPath, expectedToken) {
  if (expectedToken) {
    return readLockToken(lockPath) === expectedToken ? expectedToken : null;
  }
  const token = randomUUID();
  mkdirSync(dirname(lockPath), { recursive: true });
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const fd = openSync(lockPath, "wx");
      try {
        writeFileSync(fd, token + "\\n" + String(process.pid) + "\\n" + String(Date.now()) + "\\n", "utf8");
      } finally {
        closeSync(fd);
      }
      return token;
    } catch (err) {
      if (err && err.code === "EEXIST") {
        try {
          const st = lstatSync(lockPath);
          if (st.isSymbolicLink() || !st.isFile()) return null;
          if (Date.now() - st.mtimeMs > STALE_LOCK_MS) {
            unlinkSync(lockPath);
            continue;
          }
        } catch {}
        return null;
      }
      return null;
    }
  }
  return null;
}

function releaseLock(lockPath, token) {
  if (!token) return;
  if (readLockToken(lockPath) !== token) return;
  try { unlinkSync(lockPath); } catch {}
}

function extractGrants(errorData) {
  const out = [];
  if (!errorData || typeof errorData !== "object") return out;
  const g = errorData.grants;
  if (Array.isArray(g)) {
    for (const item of g) {
      if (typeof item === "string" && item.trim()) out.push(sanitize(item, 200));
      else if (item && typeof item === "object" && typeof item.kind === "string") {
        out.push(sanitize(item.description ? item.kind + ": " + item.description : item.kind, 200));
      }
      if (out.length >= 20) break;
    }
  } else if (g && typeof g === "object") {
    if (typeof g.execution === "string") out.push(sanitize("execution: " + g.execution, 200));
    if (Array.isArray(g.capabilities)) {
      for (const c of g.capabilities) {
        if (typeof c === "string") out.push(sanitize(c, 200));
        else if (c && typeof c === "object" && typeof c.kind === "string") out.push(sanitize(c.kind, 200));
        if (out.length >= 20) break;
      }
    }
    if (Array.isArray(g.contributions)) {
      for (const c of g.contributions) {
        if (typeof c === "string") out.push(sanitize(c, 200));
        else if (c && typeof c === "object" && typeof c.kind === "string") {
          out.push(sanitize(c.name ? c.kind + ": " + c.name : c.kind, 200));
        }
        if (out.length >= 20) break;
      }
    }
  }
  return out;
}

function runOrcaUpdate(orcaCmd, prefixArgs, pluginKey) {
  return new Promise((done) => {
    let settled = false;
    const outChunks = [];
    const errChunks = [];
    let outLen = 0;
    let errLen = 0;

    const finish = (code, errMsg) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      done({
        exitCode: code,
        stdout: Buffer.concat(outChunks).toString("utf8"),
        stderr: Buffer.concat(errChunks).toString("utf8"),
        error: errMsg,
      });
    };

    let child;
    try {
      child = spawn(orcaCmd, [...prefixArgs, "plugin", "update", pluginKey, "--json"], {
        cwd: homedir(),
        shell: false,
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (err) {
      finish(null, err instanceof Error ? err.message : String(err));
      return;
    }

    const timer = setTimeout(() => {
      try { child.kill("SIGKILL"); } catch {}
      finish(null, "orca plugin update timed out.");
    }, UPDATE_TIMEOUT_MS);

    child.stdout?.on("data", (chunk) => {
      if (outLen < MAX_OUTPUT_BYTES) {
        const slice = chunk.subarray(0, MAX_OUTPUT_BYTES - outLen);
        outLen += slice.length;
        outChunks.push(slice);
      }
    });
    child.stderr?.on("data", (chunk) => {
      if (errLen < 64 * 1024) {
        const slice = chunk.subarray(0, 64 * 1024 - errLen);
        errLen += slice.length;
        errChunks.push(slice);
      }
    });
    child.on("error", (err) => finish(null, err.message));
    child.on("close", (code) => finish(code, null));
  });
}

async function main() {
  const [statePath, lockPath, orcaCmd, prefixJson, pluginKey, targetVersionArg, delayArg, lockTokenArg, manualRetryArg] = process.argv.slice(2);
  if (!statePath || !lockPath || !orcaCmd || !pluginKey) return;
  if (!isAbsolute(statePath) || !isAbsolute(lockPath)) return;
  if (!PLUGIN_KEY_RE.test(pluginKey)) return;
  if (pluginKey.toLowerCase() !== "${PLUGIN_KEY_DEFAULT}") return;

  let expectedDir = "";
  try {
    expectedDir = realpathSync.native(dirname(lockPath));
  } catch {
    return;
  }
  if (!assertSafeFile(statePath, expectedDir) || !assertSafeFile(lockPath, expectedDir)) return;

  let prefixArgs = [];
  if (prefixJson) {
    try {
      const parsedPrefix = JSON.parse(prefixJson);
      if (Array.isArray(parsedPrefix) && parsedPrefix.length <= 4 && parsedPrefix.every((x) => typeof x === "string")) {
        prefixArgs = parsedPrefix;
      } else {
        return;
      }
    } catch {
      return;
    }
  }

  const ownedToken = acquireOrVerifyLock(lockPath, lockTokenArg || "");
  if (!ownedToken) return;
  const manualRetry = manualRetryArg === "1";
  try {
    const parsedDelay = Number(delayArg);
    const delayMs = Number.isFinite(parsedDelay) ? Math.max(0, Math.min(10000, parsedDelay)) : ${PLUGIN_TRAMPOLINE_DELAY_MS};
    if (delayMs > 0) await sleep(delayMs);

    if (!assertSafeFile(statePath, expectedDir) || readLockToken(lockPath) !== ownedToken) return;
    const prev = readState(statePath);
    const targetVersion = targetVersionArg && targetVersionArg.trim() ? targetVersionArg.trim() : (prev.targetVersion ?? null);
    const targetParsed = parseSemver(targetVersion);

    if (!manualRetry) {
      if (prev.approvalRequired === true) {
        const approvalVer = prev.approvalVersion || prev.targetVersion || null;
        const pendingParsed = parseSemver(approvalVer);
        if (!targetParsed || !pendingParsed || cmpSemver(targetParsed, pendingParsed) <= 0) {
          if (prev.status === "scheduled") {
            await writeStateAtomic(statePath, { ...prev, status: "approval_required" }, expectedDir);
          }
          return;
        }
      }
      if (prev.status === "updated" && targetParsed) {
        const curParsed = parseSemver(prev.currentVersion);
        if (curParsed && cmpSemver(curParsed, targetParsed) >= 0) {
          return;
        }
      }
      if (prev.status === "scheduled" && prev.lastUpdatedAt && targetParsed) {
        const curParsed = parseSemver(prev.currentVersion);
        if (curParsed && cmpSemver(curParsed, targetParsed) >= 0) {
          await writeStateAtomic(statePath, { ...prev, status: "updated", targetVersion: null }, expectedDir);
          return;
        }
      }
      const prevFails = typeof prev.consecutiveFailures === "number" ? prev.consecutiveFailures : 0;
      if (prevFails >= MAX_FAILURES && targetVersion && prev.lastFailedTargetVersion === targetVersion) {
        if (prev.status === "scheduled") {
          await writeStateAtomic(statePath, { ...prev, status: "circuit_open" }, expectedDir);
        }
        return;
      }
      if (typeof prev.backoffUntil === "number" && Date.now() < prev.backoffUntil) {
        if (prev.status === "scheduled") {
          const reconciledStatus = prev.approvalRequired
            ? "approval_required"
            : prevFails >= MAX_FAILURES
              ? "circuit_open"
              : prevFails > 0
                ? "error"
                : "skipped";
          await writeStateAtomic(statePath, { ...prev, status: reconciledStatus }, expectedDir);
        }
        return;
      }
    }

    const res = await runOrcaUpdate(orcaCmd, prefixArgs, pluginKey);
    const now = Date.now();
    let parsed = null;
    try {
      parsed = res.stdout.trim() ? JSON.parse(res.stdout.trim()) : null;
    } catch {
      parsed = null;
    }

    if (res.exitCode === 0 && !res.error) {
      const updatedVersion =
        (parsed && parsed.result && typeof parsed.result.version === "string" && parsed.result.version) ||
        targetVersion ||
        prev.currentVersion ||
        null;
      await writeStateAtomic(statePath, {
        ...prev,
        status: "updated",
        pluginKey,
        currentVersion: updatedVersion,
        targetVersion: null,
        approvalRequired: false,
        approvalVersion: null,
        approvalCommand: null,
        approvalGrants: [],
        consecutiveFailures: 0,
        lastFailedTargetVersion: null,
        lastCheckedAt: now,
        lastUpdatedAt: now,
        lastAttemptAt: prev.lastAttemptAt ?? now,
        backoffUntil: null,
        lastError: null,
        manualHint: null,
      }, expectedDir);
      return;
    }

    if (res.exitCode === 3) {
      const errData = parsed && parsed.error && typeof parsed.error === "object" ? parsed.error.data : null;
      const cmd = errData && typeof errData.command === "string" ? sanitize(errData.command, 600) : null;
      const grants = extractGrants(errData);
      const cliVersionRaw =
        (errData && typeof errData.version === "string" && errData.version.trim()) ||
        (errData && typeof errData.targetVersion === "string" && errData.targetVersion.trim()) ||
        null;
      const cliVersionParsed = cliVersionRaw ? parseSemver(cliVersionRaw) : null;
      const pendingVersion =
        (cliVersionParsed ? cliVersionParsed.join(".") : null) ||
        targetVersion ||
        prev.targetVersion ||
        null;
      await writeStateAtomic(statePath, {
        ...prev,
        status: "approval_required",
        pluginKey,
        targetVersion: pendingVersion,
        approvalRequired: true,
        approvalVersion: pendingVersion,
        approvalCommand: cmd,
        approvalGrants: grants,
        lastCheckedAt: now,
        lastAttemptAt: prev.lastAttemptAt ?? now,
        backoffUntil: null,
        lastError: null,
        manualHint: null,
      }, expectedDir);
      return;
    }

    const prevTarget =
      typeof prev.lastFailedTargetVersion === "string" && prev.lastFailedTargetVersion.trim()
        ? prev.lastFailedTargetVersion.trim()
        : null;
    const resetForNewTarget = Boolean(targetVersion && prevTarget && targetVersion !== prevTarget);
    const prevFailures =
      !resetForNewTarget &&
      typeof prev.consecutiveFailures === "number" &&
      Number.isInteger(prev.consecutiveFailures) &&
      prev.consecutiveFailures >= 0
        ? prev.consecutiveFailures
        : 0;
    const nextFailures = prevFailures + 1;
    const backoffMs = BACKOFF_MS[Math.min(nextFailures - 1, BACKOFF_MS.length - 1)];
    const apiErrCode =
      parsed && parsed.error && typeof parsed.error.code === "string" ? parsed.error.code : "";
    const apiErrMsg =
      parsed && parsed.error && typeof parsed.error.message === "string" ? parsed.error.message : "";
    const rawDetail =
      res.error || apiErrMsg || res.stderr || ("orca plugin update exited with code " + String(res.exitCode));
    const category = classifyError(apiErrCode, rawDetail);
    const detail = sanitize("[" + category + "] " + rawDetail, 200);
    await writeStateAtomic(statePath, {
      ...prev,
      status: nextFailures >= MAX_FAILURES ? "circuit_open" : "error",
      pluginKey,
      targetVersion,
      approvalRequired: false,
      approvalCommand: null,
      approvalGrants: [],
      consecutiveFailures: nextFailures,
      lastFailedTargetVersion: targetVersion,
      lastCheckedAt: now,
      lastAttemptAt: prev.lastAttemptAt ?? now,
      backoffUntil: now + backoffMs,
      lastError: detail,
      manualHint: null,
    }, expectedDir);
  } finally {
    releaseLock(lockPath, ownedToken);
  }
}

void main();
`;
}

export async function writeTrampolineScript(riglockHome: string): Promise<string> {
  const safe = assertSafePluginSyncPaths(riglockHome);
  mkdirSync(safe.runDir, { recursive: true });
  const verifiedAfterMkdir = assertSafePluginSyncPaths(safe.riglockHome);
  const tmpPath = `${verifiedAfterMkdir.runnerPath}.${randomUUID()}.tmp`;
  writeFileSync(tmpPath, buildTrampolineScript(), "utf8");
  try {
    await renameWithRetry(tmpPath, verifiedAfterMkdir.runnerPath);
  } catch (err) {
    rmSync(tmpPath, { force: true });
    throw err;
  }
  return verifiedAfterMkdir.runnerPath;
}

export interface TrampolineSpawnOptions {
  readonly detached: true;
  readonly stdio: "ignore";
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
  readonly windowsHide: true;
  readonly shell: false;
}

export type TrampolineSpawner = (
  command: string,
  args: readonly string[],
  options: TrampolineSpawnOptions,
) => { unref(): void; on?(event: string, listener: (...args: unknown[]) => void): unknown };

export interface PluginSyncOptions {
  readonly env?: NodeJS.ProcessEnv;
  readonly platform?: NodeJS.Platform;
  readonly riglockHome?: string;
  readonly nowMs?: number;
  readonly autoSyncPlugin?: boolean;
  readonly manualRetry?: boolean;
  readonly orcaCommand?: string;
  readonly orcaPrefixArgs?: readonly string[];
  readonly installedPlugin?: InstalledPluginInfo | null;
  readonly discoverPlugin?: (
    orca: OrcaInvocation,
    env: NodeJS.ProcessEnv,
  ) => Promise<InstalledPluginInfo | null>;
  readonly upstreamVersionCheck?: (
    currentVersion: string,
    env: NodeJS.ProcessEnv,
  ) => Promise<string | null>;
  readonly fetcher?: HttpFetcher;
  readonly writeTrampoline?: (riglockHome: string) => Promise<string>;
  readonly spawner?: TrampolineSpawner;
  readonly trampolineDelayMs?: number;
  readonly isCancelled?: () => boolean;
}

export interface PluginSyncResult {
  readonly action: "skipped" | "up_to_date" | "approval_required" | "circuit_open" | "scheduled";
  readonly state: PluginSyncState;
  readonly runnerPath?: string;
}

async function defaultUpstreamVersionCheck(
  _currentVersion: string,
  env: NodeJS.ProcessEnv,
  fetcher?: HttpFetcher,
): Promise<string | null> {
  const effectiveFetcher = fetcher ?? createDefaultFetcher(env);
  try {
    const body = await effectiveFetcher(PLUGIN_MANIFEST_API, PLUGIN_CHECK_TIMEOUT_MS, MAX_TEXT_BYTES);
    const payload = JSON.parse(body.toString("utf8")) as unknown;
    if (typeof payload !== "object" || payload === null || Array.isArray(payload)) {
      return null;
    }
    const rec = payload as Record<string, unknown>;
    if (rec.encoding !== "base64" || typeof rec.content !== "string") {
      return null;
    }
    const compact = rec.content.replace(/\s+/g, "");
    if (!compact || compact.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(compact)) {
      return null;
    }
    const decoded = Buffer.from(compact, "base64").toString("utf8");
    const manifest = JSON.parse(decoded) as unknown;
    if (typeof manifest !== "object" || manifest === null || Array.isArray(manifest)) {
      return null;
    }
    const verRaw = (manifest as Record<string, unknown>).version;
    if (typeof verRaw !== "string") return null;
    return parseStableSemver(verRaw)?.raw ?? null;
  } catch {
    return null;
  }
}

function shouldResetFailureBudget(
  targetVersion: string | null,
  lastFailedTargetVersion: string | null,
): boolean {
  return Boolean(targetVersion && lastFailedTargetVersion && targetVersion !== lastFailedTargetVersion);
}

function buildSpawnErrorState(
  base: PluginSyncState,
  pluginKey: string,
  currentVersion: string,
  targetVersion: string | null,
  nowMs: number,
  err: unknown,
): PluginSyncState {
  const msg = err instanceof Error ? err.message : String(err);
  const prevFails = shouldResetFailureBudget(targetVersion, base.lastFailedTargetVersion)
    ? 0
    : base.consecutiveFailures;
  const nextFails = prevFails + 1;
  const backoffMs =
    PLUGIN_BACKOFF_SCHEDULE_MS[
      Math.min(nextFails - 1, PLUGIN_BACKOFF_SCHEDULE_MS.length - 1)
    ]!;
  return {
    ...base,
    status: nextFails >= PLUGIN_MAX_CONSECUTIVE_FAILURES ? "circuit_open" : "error",
    pluginKey,
    currentVersion,
    targetVersion,
    lastCheckedAt: nowMs,
    lastAttemptAt: nowMs,
    consecutiveFailures: nextFails,
    lastFailedTargetVersion: targetVersion,
    backoffUntil: nowMs + backoffMs,
    lastError: `[spawn_error] ${sanitizeSecretError(msg)}`,
  };
}

export async function runPluginAutoSync(
  options: PluginSyncOptions = {},
): Promise<PluginSyncResult> {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const riglockHome = resolve(options.riglockHome ?? getRigLockHome(env));
  const nowMs = options.nowMs ?? Date.now();
  const manualRetry = options.manualRetry === true;
  const isCancelled = options.isCancelled ?? (() => false);

  if (isCancelled() || options.autoSyncPlugin === false || isAutoUpdateBlocked(env)) {
    return {
      action: "skipped",
      state: makeDefaultPluginSyncState({ status: "skipped" }),
    };
  }

  let safePaths: SafePluginSyncPaths;
  try {
    safePaths = assertSafePluginSyncPaths(riglockHome);
  } catch {
    return {
      action: "skipped",
      state: makeDefaultPluginSyncState({ status: "skipped" }),
    };
  }

  const updateState = readJsonSafe(join(safePaths.riglockHome, "update_state.json"));
  if (updateState.update_check === false) {
    return {
      action: "skipped",
      state: makeDefaultPluginSyncState({ status: "skipped" }),
    };
  }

  const classifyActionFromState = (
    s: PluginSyncState,
  ): "approval_required" | "circuit_open" | "skipped" =>
    s.approvalRequired
      ? "approval_required"
      : s.consecutiveFailures >= PLUGIN_MAX_CONSECUTIVE_FAILURES
        ? "circuit_open"
        : "skipped";

  const checkFreshGuards = (
    s: PluginSyncState,
    upstreamParsedVal: ReturnType<typeof parseStableSemver>,
    targetVer: string | null,
  ): { blocked: false } | { blocked: true; action: PluginSyncResult["action"] } => {
    if (manualRetry) return { blocked: false };

    // 1. Already updated to targetVersion or newer.
    if (s.status === "updated" && targetVer) {
      const updatedParsed = s.currentVersion ? parseStableSemver(s.currentVersion) : null;
      if (
        (updatedParsed && upstreamParsedVal && compareSemver(updatedParsed, upstreamParsedVal) >= 0) ||
        s.currentVersion === targetVer
      ) {
        return { blocked: true, action: "up_to_date" };
      }
    }

    // 2. Pending approval for same or older target (strictly bound to approvalVersion).
    if (s.approvalRequired) {
      const approvalVer = s.approvalVersion ?? s.targetVersion;
      const pendingParsed = approvalVer ? parseStableSemver(approvalVer) : null;
      const strictlyNewer = Boolean(
        upstreamParsedVal && pendingParsed && compareSemver(upstreamParsedVal, pendingParsed) > 0,
      );
      if (!strictlyNewer) {
        return { blocked: true, action: "approval_required" };
      }
    }

    // 3. Circuit breaker open for same failed target.
    if (s.consecutiveFailures >= PLUGIN_MAX_CONSECUTIVE_FAILURES) {
      const versionChanged = Boolean(
        targetVer && s.lastFailedTargetVersion && targetVer !== s.lastFailedTargetVersion,
      );
      if (!versionChanged) {
        return { blocked: true, action: "circuit_open" };
      }
    }

    // 4. Restart-loop floor (60s).
    if (
      s.lastAttemptAt !== null &&
      nowMs >= s.lastAttemptAt &&
      nowMs - s.lastAttemptAt < PLUGIN_RESTART_COOLDOWN_MS
    ) {
      return { blocked: true, action: classifyActionFromState(s) };
    }

    // 5. Backoff takes precedence over 24h TTL.
    if (s.backoffUntil !== null) {
      if (nowMs < s.backoffUntil) {
        return { blocked: true, action: classifyActionFromState(s) };
      }
    } else if (
      s.lastCheckedAt !== null &&
      nowMs >= s.lastCheckedAt &&
      nowMs - s.lastCheckedAt < PLUGIN_SYNC_COOLDOWN_MS
    ) {
      return { blocked: true, action: classifyActionFromState(s) };
    }

    return { blocked: false };
  };

  // Preflight fast check before spawning discovery/network calls (no disk writes without lock).
  const initialState = readPluginSyncState(safePaths.riglockHome);
  const cooldownActive =
    !manualRetry &&
    ((initialState.lastAttemptAt !== null &&
      nowMs >= initialState.lastAttemptAt &&
      nowMs - initialState.lastAttemptAt < PLUGIN_RESTART_COOLDOWN_MS) ||
      (initialState.backoffUntil !== null
        ? nowMs < initialState.backoffUntil
        : initialState.lastCheckedAt !== null &&
          nowMs >= initialState.lastCheckedAt &&
          nowMs - initialState.lastCheckedAt < PLUGIN_SYNC_COOLDOWN_MS));

  if (cooldownActive) {
    // Reconcile already-approved installs locally during 24h cooldown without any remote GitHub fetch.
    if (initialState.approvalRequired) {
      const localApprovalVer = initialState.approvalVersion ?? initialState.targetVersion;
      const pendingParsed = localApprovalVer ? parseStableSemver(localApprovalVer) : null;
      const localOrca = pendingParsed
        ? resolveOrcaExecutable(env, platform, {
            command: options.orcaCommand,
            prefixArgs: options.orcaPrefixArgs,
          })
        : null;
      if (pendingParsed && localOrca && !isCancelled()) {
        const localInstalled =
          options.installedPlugin !== undefined
            ? options.installedPlugin
            : await (options.discoverPlugin ?? discoverInstalledPlugin)(localOrca, env);
        if (isCancelled()) return { action: "skipped", state: initialState };
        const localCurParsed =
          localInstalled &&
          isValidPluginKey(localInstalled.pluginKey) &&
          localInstalled.pluginKey.toLowerCase() === PLUGIN_KEY_DEFAULT
            ? parseStableSemver(localInstalled.version)
            : null;
        if (localInstalled && localCurParsed && compareSemver(localCurParsed, pendingParsed) >= 0) {
          const reconLock = tryAcquirePluginLock(riglockHome);
          if (reconLock.status === "acquired") {
            try {
              if (!isCancelled()) {
                const lockedFresh = readPluginSyncState(safePaths.riglockHome);
                const freshApprovalVer = lockedFresh.approvalVersion ?? lockedFresh.targetVersion;
                const freshPendingParsed = freshApprovalVer ? parseStableSemver(freshApprovalVer) : null;
                if (
                  lockedFresh.approvalRequired &&
                  freshPendingParsed &&
                  compareSemver(localCurParsed, freshPendingParsed) >= 0
                ) {
                  const reconciled = makeDefaultPluginSyncState({
                    status: "up_to_date",
                    pluginKey: localInstalled.pluginKey,
                    currentVersion: localInstalled.version,
                    lastCheckedAt: lockedFresh.lastCheckedAt ?? nowMs,
                    lastUpdatedAt: nowMs,
                  });
                  await writePluginSyncStateAtomic(safePaths.riglockHome, reconciled);
                  return { action: "up_to_date", state: reconciled };
                }
                return { action: classifyActionFromState(lockedFresh), state: lockedFresh };
              }
            } finally {
              releasePluginLock(reconLock.lockPath, reconLock.token);
            }
          }
        }
      }
    }
    return { action: classifyActionFromState(initialState), state: initialState };
  }

  const orca = resolveOrcaExecutable(env, platform, {
    command: options.orcaCommand,
    prefixArgs: options.orcaPrefixArgs,
  });
  if (!orca) {
    return {
      action: classifyActionFromState(initialState),
      state: { ...initialState, manualHint: PLUGIN_MANUAL_UPDATE_HINT },
    };
  }

  if (isCancelled()) return { action: "skipped", state: initialState };

  const installed =
    options.installedPlugin !== undefined
      ? options.installedPlugin
      : await (options.discoverPlugin ?? discoverInstalledPlugin)(orca, env);
  if (isCancelled()) return { action: "skipped", state: initialState };
  if (
    !installed ||
    !isValidPluginKey(installed.pluginKey) ||
    installed.pluginKey.toLowerCase() !== PLUGIN_KEY_DEFAULT
  ) {
    return { action: "skipped", state: initialState };
  }

  const currentParsed = parseStableSemver(installed.version);
  if (!currentParsed) {
    return { action: "skipped", state: initialState };
  }

  const upstreamRaw = options.upstreamVersionCheck
    ? await options.upstreamVersionCheck(installed.version, env)
    : await defaultUpstreamVersionCheck(installed.version, env, options.fetcher);
  if (isCancelled()) return { action: "skipped", state: initialState };
  const upstreamParsed = upstreamRaw ? parseStableSemver(upstreamRaw) : null;
  const targetVersion = upstreamParsed?.raw ?? null;

  // Re-verify safe paths and acquire exclusive lock (creating riglockHome if missing) BEFORE any state commit, runner write, or spawn.
  const lockRes = tryAcquirePluginLock(riglockHome);
  if (lockRes.status === "busy") {
    const busyState = readPluginSyncState(safePaths.riglockHome);
    return { action: classifyActionFromState(busyState), state: busyState };
  }
  if (lockRes.status === "error") {
    return {
      action: classifyActionFromState(initialState),
      state: { ...initialState, lastError: `[io_error] ${lockRes.error}` },
    };
  }
  const lock = { lockPath: lockRes.lockPath, token: lockRes.token };
  try {
    safePaths = assertSafePluginSyncPaths(riglockHome);
  } catch (err) {
    releasePluginLock(lock.lockPath, lock.token);
    return {
      action: classifyActionFromState(initialState),
      state: { ...initialState, lastError: `[io_error] ${sanitizeSecretError(err instanceof Error ? err.message : String(err))}` },
    };
  }

  let handoffToRunner = false;
  let wroteScheduledState = false;
  let hadStateFileBeforeSchedule = false;
  let stateBeforeSchedule: PluginSyncState = initialState;
  try {
    if (isCancelled()) {
      return { action: "skipped", state: initialState };
    }

    // Re-read authoritative state inside the lock so staggered preflights never clobber newer outcomes.
    let freshState = readPluginSyncState(safePaths.riglockHome);

    // Clear pending approval banner only if installed version already caught up/passed pending target.
    if (freshState.approvalRequired && (freshState.approvalVersion ?? freshState.targetVersion)) {
      const pendingParsed = parseStableSemver((freshState.approvalVersion ?? freshState.targetVersion)!);
      if (pendingParsed && compareSemver(currentParsed, pendingParsed) >= 0) {
        freshState = makeDefaultPluginSyncState({
          status: "up_to_date",
          pluginKey: installed.pluginKey,
          currentVersion: installed.version,
          lastCheckedAt: nowMs,
          lastUpdatedAt: nowMs,
        });
        await writePluginSyncStateAtomic(safePaths.riglockHome, freshState);
      }
    }

    // Offline / unavailable preflight: record bounded cooldown while preserving existing approval/circuit/error/updated state.
    if (!upstreamParsed) {
      if (!manualRetry) {
        const keepBackoff =
          freshState.backoffUntil !== null && freshState.backoffUntil > nowMs
            ? freshState.backoffUntil
            : nowMs + PLUGIN_PREFLIGHT_COOLDOWN_MS;
        const preserveLastError =
          freshState.approvalRequired ||
          freshState.consecutiveFailures >= PLUGIN_MAX_CONSECUTIVE_FAILURES ||
          freshState.status === "updated" ||
          freshState.status === "error";
        const freshNewer =
          (freshState.lastCheckedAt !== null && freshState.lastCheckedAt >= nowMs) ||
          (freshState.lastAttemptAt !== null && freshState.lastAttemptAt >= nowMs);
        if (freshNewer) {
          return { action: classifyActionFromState(freshState), state: freshState };
        }
        const cooledState: PluginSyncState = {
          ...freshState,
          pluginKey: freshState.pluginKey ?? installed.pluginKey,
          currentVersion: freshState.currentVersion ?? installed.version,
          lastCheckedAt: Math.max(freshState.lastCheckedAt ?? 0, nowMs),
          backoffUntil: freshState.approvalRequired ? null : keepBackoff,
          lastError: preserveLastError
            ? freshState.lastError
            : "[preflight_error] Upstream release check unavailable.",
        };
        if (!isCancelled()) {
          try {
            await writePluginSyncStateAtomic(safePaths.riglockHome, cooledState);
          } catch {
            // non-fatal cooldown write
          }
        }
        return {
          action: classifyActionFromState(cooledState),
          state: cooledState,
        };
      }
    } else if (compareSemver(upstreamParsed, currentParsed) <= 0) {
      if (!manualRetry) {
        const freshTargetRaw = freshState.targetVersion ?? freshState.lastFailedTargetVersion;
        const freshTargetParsed = freshTargetRaw ? parseStableSemver(freshTargetRaw) : null;
        const freshCurParsed = freshState.currentVersion ? parseStableSemver(freshState.currentVersion) : null;
        const freshNewerByTime =
          (freshState.lastCheckedAt !== null && freshState.lastCheckedAt >= nowMs) ||
          (freshState.lastAttemptAt !== null && freshState.lastAttemptAt >= nowMs);
        const freshHasNewerOutcome =
          (freshState.approvalRequired && (!freshTargetParsed || compareSemver(freshTargetParsed, upstreamParsed) > 0)) ||
          ((freshState.status === "error" ||
            freshState.status === "circuit_open" ||
            freshState.consecutiveFailures > 0 ||
            (freshState.backoffUntil !== null && freshState.backoffUntil > nowMs)) &&
            (!freshTargetParsed || compareSemver(freshTargetParsed, upstreamParsed) > 0)) ||
          (freshState.status === "updated" && Boolean(freshCurParsed && compareSemver(freshCurParsed, upstreamParsed) > 0));
        if (freshNewerByTime || freshHasNewerOutcome) {
          return { action: classifyActionFromState(freshState), state: freshState };
        }
      }
      const nextState = makeDefaultPluginSyncState({
        status: "up_to_date",
        pluginKey: installed.pluginKey,
        currentVersion: freshState.status === "updated" && freshState.currentVersion
          ? freshState.currentVersion
          : installed.version,
        lastCheckedAt: Math.max(freshState.lastCheckedAt ?? 0, nowMs),
        lastUpdatedAt: freshState.lastUpdatedAt,
      });
      await writePluginSyncStateAtomic(safePaths.riglockHome, nextState);
      return { action: "up_to_date", state: nextState };
    }

    // Full guard re-check against authoritative locked state (already-updated, approval, circuit, restart-loop, backoff, TTL).
    const guard = checkFreshGuards(freshState, upstreamParsed, targetVersion);
    if (guard.blocked) {
      return { action: guard.action, state: freshState };
    }

    const runnerPath = await (options.writeTrampoline ?? writeTrampolineScript)(safePaths.riglockHome);
    if (isCancelled()) {
      return { action: "skipped", state: freshState };
    }
    safePaths = assertSafePluginSyncPaths(riglockHome);

    const delayMs = options.trampolineDelayMs ?? PLUGIN_TRAMPOLINE_DELAY_MS;
    stateBeforeSchedule = freshState;
    hadStateFileBeforeSchedule = existsSync(safePaths.statePath);
    // Clear stale approval metadata whenever scheduling a new update attempt (including strictly newer targets or manual retry).
    const scheduledState: PluginSyncState = {
      ...freshState,
      status: "scheduled",
      pluginKey: installed.pluginKey,
      currentVersion: installed.version,
      targetVersion,
      approvalRequired: false,
      approvalVersion: null,
      approvalCommand: null,
      approvalGrants: [],
      lastCheckedAt: nowMs,
      lastAttemptAt: nowMs,
      backoffUntil: manualRetry ? null : freshState.backoffUntil,
      manualHint: null,
      ...((manualRetry && freshState.consecutiveFailures >= PLUGIN_MAX_CONSECUTIVE_FAILURES) ||
      shouldResetFailureBudget(targetVersion, freshState.lastFailedTargetVersion)
        ? { consecutiveFailures: 0, lastFailedTargetVersion: null }
        : {}),
    };
    if (isCancelled()) {
      return { action: "skipped", state: freshState };
    }
    await writePluginSyncStateAtomic(safePaths.riglockHome, scheduledState);
    wroteScheduledState = true;

    const restoreBeforeSchedule = async (): Promise<void> => {
      if (!wroteScheduledState) return;
      wroteScheduledState = false;
      try {
        if (hadStateFileBeforeSchedule) {
          await writePluginSyncStateAtomic(safePaths.riglockHome, stateBeforeSchedule);
        } else {
          const safeRestore = assertSafePluginSyncPaths(safePaths.riglockHome);
          rmSync(safeRestore.statePath, { force: true });
        }
      } catch {
        // best effort rollback before releasing lock
      }
    };

    if (isCancelled()) {
      await restoreBeforeSchedule();
      return { action: "skipped", state: freshState };
    }
    safePaths = assertSafePluginSyncPaths(riglockHome);

    const spawnArgs = [
      runnerPath,
      safePaths.statePath,
      safePaths.lockPath,
      orca.command,
      JSON.stringify(orca.prefixArgs),
      installed.pluginKey,
      targetVersion ?? "",
      String(delayMs),
      lock.token,
      manualRetry ? "1" : "0",
    ];

    const spawnOpts: TrampolineSpawnOptions = {
      detached: true,
      stdio: "ignore",
      cwd: homedir(),
      env: buildTrampolineEnv(env),
      windowsHide: true,
      shell: false,
    };

    let handledSpawnError = false;
    const handleAsyncSpawnError = (spawnErr: unknown): void => {
      if (handledSpawnError) return;
      handledSpawnError = true;
      try {
        releasePluginLock(lock.lockPath, lock.token);
        const cur = readPluginSyncState(safePaths.riglockHome);
        if (cur.status !== "scheduled" || cur.lastAttemptAt !== nowMs) return;
        const recovered = buildSpawnErrorState(
          cur,
          installed.pluginKey,
          installed.version,
          targetVersion,
          Date.now(),
          spawnErr,
        );
        void writePluginSyncStateAtomic(safePaths.riglockHome, recovered).catch(() => {});
      } catch {
        // non-fatal async error recovery
      }
    };

    const spawner: TrampolineSpawner =
      options.spawner ??
      ((cmd, args, opts) => {
        const proc = spawn(cmd, [...args], {
          detached: opts.detached,
          stdio: opts.stdio,
          cwd: opts.cwd,
          env: opts.env,
          windowsHide: opts.windowsHide,
          shell: opts.shell,
        });
        proc.on("error", handleAsyncSpawnError);
        return proc;
      });

    const child = spawner(process.execPath, spawnArgs, spawnOpts);
    child.on?.("error", handleAsyncSpawnError);
    child.unref();
    handoffToRunner = true;

    return {
      action: "scheduled",
      state: scheduledState,
      runnerPath,
    };
  } catch (err) {
    if (isCancelled()) {
      return {
        action: "skipped",
        state: wroteScheduledState ? stateBeforeSchedule : readPluginSyncState(safePaths.riglockHome),
      };
    }
    const rawBaseOnErr = wroteScheduledState ? stateBeforeSchedule : readPluginSyncState(safePaths.riglockHome);
    const baseOnErr: PluginSyncState =
      (manualRetry && rawBaseOnErr.consecutiveFailures >= PLUGIN_MAX_CONSECUTIVE_FAILURES) ||
      shouldResetFailureBudget(targetVersion, rawBaseOnErr.lastFailedTargetVersion)
        ? { ...rawBaseOnErr, consecutiveFailures: 0, lastFailedTargetVersion: null }
        : rawBaseOnErr;
    const failedState = buildSpawnErrorState(
      baseOnErr,
      installed.pluginKey,
      installed.version,
      targetVersion,
      nowMs,
      err,
    );
    wroteScheduledState = false;
    try {
      await writePluginSyncStateAtomic(safePaths.riglockHome, failedState);
    } catch {
      // non-fatal
    }
    return { action: "skipped", state: failedState };
  } finally {
    if (!handoffToRunner) {
      if (wroteScheduledState) {
        try {
          if (hadStateFileBeforeSchedule) {
            await writePluginSyncStateAtomic(safePaths.riglockHome, stateBeforeSchedule);
          } else {
            rmSync(safePaths.statePath, { force: true });
          }
        } catch {
          // non-fatal
        }
      }
      releasePluginLock(lock.lockPath, lock.token);
    }
  }
}
