import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  accessSync,
  constants,
  mkdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { delimiter, extname, isAbsolute, join, resolve } from "node:path";
import {
  compareSemver,
  createDefaultFetcher,
  findEnclosingGitRoot,
  getRigLockHome,
  isAutoUpdateBlocked,
  parseStableSemver,
  readJsonSafe,
  renameWithRetry,
  selectReleaseVersions,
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
  "https://api.github.com/repos/Wilson1030/orca-riglock/releases?per_page=20" as const;
export const PLUGIN_SYNC_STATE_FILE = "plugin_sync_state.json" as const;
export const PLUGIN_UPDATER_LOCK_FILE = "plugin_updater.lock" as const;
export const PLUGIN_RUNNER_REL = join("run", "plugin-sync-runner.mjs");
export const PLUGIN_SYNC_COOLDOWN_MS = 24 * 60 * 60 * 1000;
export const PLUGIN_RESTART_COOLDOWN_MS = 60 * 1000;
export const PLUGIN_MAX_CONSECUTIVE_FAILURES = 3;
export const PLUGIN_TRAMPOLINE_DELAY_MS = 500;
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

export function isValidPluginKey(key: string): boolean {
  const trimmed = key.trim();
  if (!PLUGIN_KEY_RE.test(trimmed)) return false;
  const lower = trimmed.toLowerCase();
  return lower === PLUGIN_ID || lower.endsWith(`.${PLUGIN_ID}`);
}

export function sanitizeSecretError(raw: string, maxLen = 240): string {
  const scrubbed = raw
    .replace(/(gh[pousr]_[A-Za-z0-9_]{12,}|github_pat_[A-Za-z0-9_]{12,}|sk-[A-Za-z0-9_-]{12,}|Bearer\s+[A-Za-z0-9._~+/=-]+)/gi, "[REDACTED]")
    .replace(/([a-z]+:\/\/)[^@\s/]+@/gi, "$1[REDACTED]@");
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
    approvalCommand: null,
    approvalGrants: [],
    consecutiveFailures: 0,
    lastFailedTargetVersion: null,
    lastCheckedAt: null,
    lastUpdatedAt: null,
    lastAttemptAt: null,
    backoffUntil: null,
    lastError: null,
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
  const raw = readJsonSafe(getPluginSyncStatePath(riglockHome));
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
    approvalCommand: asNullableString(raw.approvalCommand, 600),
    approvalGrants,
    consecutiveFailures,
    lastFailedTargetVersion: asNullableString(raw.lastFailedTargetVersion, 64),
    lastCheckedAt: asNullableNumber(raw.lastCheckedAt),
    lastUpdatedAt: asNullableNumber(raw.lastUpdatedAt),
    lastAttemptAt: asNullableNumber(raw.lastAttemptAt),
    backoffUntil: asNullableNumber(raw.backoffUntil),
    lastError: asNullableString(raw.lastError, 240),
  };
}

async function writePluginSyncStateAtomic(riglockHome: string, state: PluginSyncState): Promise<void> {
  await writeJsonAtomic(getPluginSyncStatePath(riglockHome), { ...state });
}

export interface OrcaInvocation {
  readonly command: string;
  readonly prefixArgs: readonly string[];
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
      return isExec(cmd, platform) ? { command: cmd, prefixArgs: [...(explicit.prefixArgs ?? [])] } : null;
    }
    if (BARE_CMD_RE.test(cmd)) {
      const fromPath = findInPath(cmd, env, platform);
      if (fromPath) return { command: fromPath, prefixArgs: [...(explicit.prefixArgs ?? [])] };
    }
    return null;
  }

  const envCmd = (env.ORCA_CLI_COMMAND ?? "").trim();
  if (envCmd && !envCmd.includes("\0") && !isShellScript(envCmd)) {
    if (isAbsolute(envCmd)) {
      if (isExec(envCmd, platform)) return { command: envCmd, prefixArgs: [] };
    } else if (BARE_CMD_RE.test(envCmd)) {
      const fromPath = findInPath(envCmd, env, platform);
      if (fromPath) return { command: fromPath, prefixArgs: [] };
    }
  }

  const pathMatch = findInPath("orca", env, platform);
  if (pathMatch) return { command: pathMatch, prefixArgs: [] };

  if (platform === "win32") {
    const localAppData = (env.LOCALAPPDATA ?? "").trim();
    if (localAppData && isAbsolute(localAppData)) {
      const candidate = join(localAppData, "Programs", "orca", "resources", "bin", "orca.exe");
      if (isFile(candidate)) return { command: candidate, prefixArgs: [] };
    }
  }
  return null;
}

function findInPath(
  name: string,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): string | null {
  const pathVal = Object.entries(env).find(([k]) => k.toUpperCase() === "PATH")?.[1] ?? "";
  const sepChar = platform === "win32" ? ";" : delimiter;
  const dirs = pathVal
    .split(sepChar)
    .map((d) => d.trim().replace(/^"(.*)"$/, "$1"))
    .filter((d) => d.length > 0 && isAbsolute(d));

  for (const dir of dirs) {
    if (platform === "win32") {
      const candidate = name.toLowerCase().endsWith(".exe") ? join(dir, name) : join(dir, `${name}.exe`);
      if (isFile(candidate)) return candidate;
    } else {
      const candidate = join(dir, name);
      if (isExec(candidate, platform)) return candidate;
    }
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

  let fallback: InstalledPluginInfo | null = null;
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
    const kind = source?.kind;
    if (kind !== "marketplace" && kind !== "git") continue;
    const version = typeof row.version === "string" ? row.version.trim() : "";
    if (!parseStableSemver(version)) continue;

    const info: InstalledPluginInfo = {
      pluginKey: key,
      version,
      sourceKind: kind,
    };
    if (key.toLowerCase() === PLUGIN_KEY_DEFAULT) {
      return info;
    }
    if (!fallback) {
      fallback = info;
    }
  }
  return fallback;
}

export async function discoverInstalledPlugin(
  orca: OrcaInvocation,
  env: NodeJS.ProcessEnv = process.env,
): Promise<InstalledPluginInfo | null> {
  const res = await runOrcaListProcess(orca, env);
  if (res.error || res.exitCode !== 0) return null;
  return parseInstalledPluginFromList(res.stdout);
}

/**
 * Self-contained detached trampoline runner written to ~/.riglock/run/plugin-sync-runner.mjs.
 * Uses only Node built-in modules and never invokes a shell so plugin worker restarts cannot
 * kill an in-flight `orca plugin update` child or leave stale locks behind.
 */
export function buildTrampolineScript(): string {
  return `import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute } from "node:path";

const MAX_FAILURES = ${PLUGIN_MAX_CONSECUTIVE_FAILURES};
const BACKOFF_MS = [${PLUGIN_BACKOFF_SCHEDULE_MS.join(", ")}];
const STALE_LOCK_MS = 5 * 60 * 1000;
const UPDATE_TIMEOUT_MS = 120 * 1000;
const MAX_OUTPUT_BYTES = 2 * 1024 * 1024;
const RETRY_DELAYS_MS = [50, 100, 150, 200, 250];
const PLUGIN_KEY_RE = /^[a-z0-9][a-z0-9._-]{0,127}$/i;

function sanitize(raw, maxLen = 240) {
  if (typeof raw !== "string") return "";
  const scrubbed = raw
    .replace(/(gh[pousr]_[A-Za-z0-9_]{12,}|github_pat_[A-Za-z0-9_]{12,}|sk-[A-Za-z0-9_-]{12,}|Bearer\\s+[A-Za-z0-9._~+/=-]+)/gi, "[REDACTED]")
    .replace(/([a-z]+:\\/\\/)[^@\\s/]+@/gi, "$1[REDACTED]@")
    .replace(/[\\x00-\\x08\\x0b\\x0c\\x0e-\\x1f\\x7f]/g, " ")
    .trim();
  return scrubbed.length > maxLen ? scrubbed.slice(0, maxLen - 3) + "..." : scrubbed;
}

function readState(statePath) {
  try {
    const raw = JSON.parse(readFileSync(statePath, "utf8"));
    return raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  } catch {
    return {};
  }
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function writeStateAtomic(statePath, state) {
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

function acquireLock(lockPath) {
  mkdirSync(dirname(lockPath), { recursive: true });
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const fd = openSync(lockPath, "wx");
      writeFileSync(fd, String(process.pid) + "\\n", "utf8");
      closeSync(fd);
      return true;
    } catch (err) {
      if (err && err.code === "EEXIST") {
        try {
          const st = statSync(lockPath);
          if (Date.now() - st.mtimeMs > STALE_LOCK_MS) {
            unlinkSync(lockPath);
            continue;
          }
        } catch {}
        return false;
      }
      return false;
    }
  }
  return false;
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
  const [statePath, lockPath, orcaCmd, prefixJson, pluginKey, targetVersionArg, delayArg] = process.argv.slice(2);
  if (!statePath || !lockPath || !orcaCmd || !pluginKey) return;
  if (!isAbsolute(statePath) || !isAbsolute(lockPath)) return;
  if (!PLUGIN_KEY_RE.test(pluginKey)) return;
  const lowerKey = pluginKey.toLowerCase();
  if (lowerKey !== "${PLUGIN_ID}" && !lowerKey.endsWith(".${PLUGIN_ID}")) return;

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

  const parsedDelay = Number(delayArg);
  const delayMs = Number.isFinite(parsedDelay) ? Math.max(0, Math.min(10000, parsedDelay)) : ${PLUGIN_TRAMPOLINE_DELAY_MS};
  if (delayMs > 0) await sleep(delayMs);

  if (!acquireLock(lockPath)) return;
  try {
    const prev = readState(statePath);
    const targetVersion = targetVersionArg && targetVersionArg.trim() ? targetVersionArg.trim() : (prev.targetVersion ?? null);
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
        approvalCommand: null,
        approvalGrants: [],
        consecutiveFailures: 0,
        lastFailedTargetVersion: null,
        lastCheckedAt: now,
        lastUpdatedAt: now,
        lastAttemptAt: prev.lastAttemptAt ?? now,
        backoffUntil: null,
        lastError: null,
      });
      return;
    }

    if (res.exitCode === 3) {
      const errData = parsed && parsed.error && typeof parsed.error === "object" ? parsed.error.data : null;
      const cmd = errData && typeof errData.command === "string" ? sanitize(errData.command, 600) : null;
      const grants = extractGrants(errData);
      const pendingVersion =
        targetVersion ||
        (errData && typeof errData.version === "string" ? errData.version : null) ||
        prev.targetVersion ||
        null;
      await writeStateAtomic(statePath, {
        ...prev,
        status: "approval_required",
        pluginKey,
        targetVersion: pendingVersion,
        approvalRequired: true,
        approvalCommand: cmd,
        approvalGrants: grants,
        lastCheckedAt: now,
        lastAttemptAt: prev.lastAttemptAt ?? now,
        lastError: null,
      });
      return;
    }

    const prevFailures = typeof prev.consecutiveFailures === "number" && Number.isInteger(prev.consecutiveFailures) && prev.consecutiveFailures >= 0
      ? prev.consecutiveFailures
      : 0;
    const nextFailures = prevFailures + 1;
    const backoffMs = BACKOFF_MS[Math.min(nextFailures - 1, BACKOFF_MS.length - 1)];
    const apiErrMsg =
      parsed && parsed.error && typeof parsed.error.message === "string" ? parsed.error.message : "";
    const detail = sanitize(
      res.error || apiErrMsg || res.stderr || ("orca plugin update exited with code " + String(res.exitCode)),
      240,
    );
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
    });
  } finally {
    try {
      if (existsSync(lockPath)) unlinkSync(lockPath);
    } catch {}
  }
}

void main();
`;
}

export async function writeTrampolineScript(riglockHome: string): Promise<string> {
  const gitRoot = findEnclosingGitRoot(riglockHome);
  if (gitRoot) {
    throw new Error(`Refusing to write plugin sync trampoline inside a Git working tree (${gitRoot}).`);
  }
  const runnerPath = getPluginRunnerPath(riglockHome);
  mkdirSync(join(riglockHome, "run"), { recursive: true });
  const tmpPath = `${runnerPath}.${randomUUID()}.tmp`;
  writeFileSync(tmpPath, buildTrampolineScript(), "utf8");
  try {
    await renameWithRetry(tmpPath, runnerPath);
  } catch (err) {
    rmSync(tmpPath, { force: true });
    throw err;
  }
  return runnerPath;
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
) => { unref(): void };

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
  readonly spawner?: TrampolineSpawner;
  readonly trampolineDelayMs?: number;
}

export interface PluginSyncResult {
  readonly action: "skipped" | "up_to_date" | "approval_required" | "circuit_open" | "scheduled";
  readonly state: PluginSyncState;
  readonly runnerPath?: string;
}

async function defaultUpstreamVersionCheck(
  currentVersion: string,
  env: NodeJS.ProcessEnv,
  fetcher?: HttpFetcher,
): Promise<string | null> {
  const effectiveFetcher = fetcher ?? createDefaultFetcher(env);
  try {
    const body = await effectiveFetcher(PLUGIN_RELEASES_API, PLUGIN_CHECK_TIMEOUT_MS, MAX_TEXT_BYTES);
    const parsed = JSON.parse(body.toString("utf8")) as unknown;
    const selection = selectReleaseVersions(parsed, currentVersion);
    return selection.latestStable;
  } catch {
    return null;
  }
}

export async function runPluginAutoSync(
  options: PluginSyncOptions = {},
): Promise<PluginSyncResult> {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const riglockHome = resolve(options.riglockHome ?? getRigLockHome(env));
  const nowMs = options.nowMs ?? Date.now();
  const manualRetry = options.manualRetry === true;

  // Opt-out guards: zero writes, zero calls, zero spawns.
  if (options.autoSyncPlugin === false || isAutoUpdateBlocked(env)) {
    return {
      action: "skipped",
      state: makeDefaultPluginSyncState({ status: "skipped" }),
    };
  }

  // Refuse any writes inside a Git working tree.
  if (findEnclosingGitRoot(riglockHome)) {
    return {
      action: "skipped",
      state: makeDefaultPluginSyncState({ status: "skipped" }),
    };
  }

  const updateState = readJsonSafe(join(riglockHome, "update_state.json"));
  if (updateState.update_check === false) {
    return {
      action: "skipped",
      state: makeDefaultPluginSyncState({ status: "skipped" }),
    };
  }

  let state = readPluginSyncState(riglockHome);

  if (!manualRetry) {
    // Restart-loop guard: never re-trigger immediately after a recent attempt.
    if (
      state.lastAttemptAt !== null &&
      nowMs >= state.lastAttemptAt &&
      nowMs - state.lastAttemptAt < PLUGIN_RESTART_COOLDOWN_MS
    ) {
      return {
        action: state.approvalRequired
          ? "approval_required"
          : state.consecutiveFailures >= PLUGIN_MAX_CONSECUTIVE_FAILURES
            ? "circuit_open"
            : "skipped",
        state,
      };
    }

    // 24h cooldown guard (also keeps approval_required / circuit_open quiet without re-checking).
    if (
      state.lastCheckedAt !== null &&
      nowMs >= state.lastCheckedAt &&
      nowMs - state.lastCheckedAt < PLUGIN_SYNC_COOLDOWN_MS
    ) {
      return {
        action: state.approvalRequired
          ? "approval_required"
          : state.consecutiveFailures >= PLUGIN_MAX_CONSECUTIVE_FAILURES
            ? "circuit_open"
            : "skipped",
        state,
      };
    }

    // Exponential backoff guard after non-zero failures.
    if (state.backoffUntil !== null && nowMs < state.backoffUntil) {
      return {
        action: state.consecutiveFailures >= PLUGIN_MAX_CONSECUTIVE_FAILURES
          ? "circuit_open"
          : "skipped",
        state,
      };
    }
  }

  const orca = resolveOrcaExecutable(env, platform, {
    command: options.orcaCommand,
    prefixArgs: options.orcaPrefixArgs,
  });
  if (!orca) {
    return {
      action: state.approvalRequired
        ? "approval_required"
        : state.consecutiveFailures >= PLUGIN_MAX_CONSECUTIVE_FAILURES
          ? "circuit_open"
          : "skipped",
      state,
    };
  }

  const installed =
    options.installedPlugin !== undefined
      ? options.installedPlugin
      : await (options.discoverPlugin ?? discoverInstalledPlugin)(orca, env);
  if (!installed || !isValidPluginKey(installed.pluginKey)) {
    return { action: "skipped", state };
  }

  const currentParsed = parseStableSemver(installed.version);
  if (!currentParsed) {
    return { action: "skipped", state };
  }

  // If user manually upgraded past a previously pending approval target, clear the banner & failures.
  if (state.approvalRequired && state.targetVersion) {
    const pendingParsed = parseStableSemver(state.targetVersion);
    if (pendingParsed && compareSemver(currentParsed, pendingParsed) >= 0) {
      state = makeDefaultPluginSyncState({
        status: "up_to_date",
        pluginKey: installed.pluginKey,
        currentVersion: installed.version,
        lastCheckedAt: nowMs,
        lastUpdatedAt: nowMs,
      });
      await writePluginSyncStateAtomic(riglockHome, state);
    }
  }

  const upstreamRaw = options.upstreamVersionCheck
    ? await options.upstreamVersionCheck(installed.version, env)
    : await defaultUpstreamVersionCheck(installed.version, env, options.fetcher);
  const upstreamParsed = upstreamRaw ? parseStableSemver(upstreamRaw) : null;

  if (!upstreamParsed) {
    // Upstream check unavailable (e.g., not published yet or offline): do not increment failure counter or spawn.
    if (!manualRetry) {
      return {
        action: state.approvalRequired
          ? "approval_required"
          : state.consecutiveFailures >= PLUGIN_MAX_CONSECUTIVE_FAILURES
            ? "circuit_open"
            : "skipped",
        state,
      };
    }
  } else if (compareSemver(upstreamParsed, currentParsed) <= 0) {
    const nextState = makeDefaultPluginSyncState({
      status: "up_to_date",
      pluginKey: installed.pluginKey,
      currentVersion: installed.version,
      lastCheckedAt: nowMs,
      lastUpdatedAt: state.lastUpdatedAt,
    });
    await writePluginSyncStateAtomic(riglockHome, nextState);
    return { action: "up_to_date", state: nextState };
  }

  const targetVersion = upstreamParsed?.raw ?? null;

  if (!manualRetry) {
    // Pending approval guard: never retry or spam for a version awaiting user approval.
    if (state.approvalRequired) {
      const pendingParsed = state.targetVersion ? parseStableSemver(state.targetVersion) : null;
      const strictlyNewer = Boolean(
        upstreamParsed && pendingParsed && compareSemver(upstreamParsed, pendingParsed) > 0,
      );
      if (!strictlyNewer) {
        const nextState: PluginSyncState = {
          ...state,
          status: "approval_required",
          pluginKey: installed.pluginKey,
          currentVersion: installed.version,
          lastCheckedAt: nowMs,
        };
        await writePluginSyncStateAtomic(riglockHome, nextState);
        return { action: "approval_required", state: nextState };
      }
    }

    // 3-consecutive-failure circuit breaker: pause until target version changes or manual retry.
    if (state.consecutiveFailures >= PLUGIN_MAX_CONSECUTIVE_FAILURES) {
      const versionChanged = Boolean(
        targetVersion &&
        state.lastFailedTargetVersion &&
        targetVersion !== state.lastFailedTargetVersion,
      );
      if (!versionChanged) {
        const nextState: PluginSyncState = {
          ...state,
          status: "circuit_open",
          pluginKey: installed.pluginKey,
          currentVersion: installed.version,
          lastCheckedAt: nowMs,
        };
        await writePluginSyncStateAtomic(riglockHome, nextState);
        return { action: "circuit_open", state: nextState };
      }
    }
  }

  // Write detached trampoline script outside plugin folder & Git working trees.
  const runnerPath = await writeTrampolineScript(riglockHome);
  const statePath = getPluginSyncStatePath(riglockHome);
  const lockPath = getPluginUpdaterLockPath(riglockHome);
  const delayMs = options.trampolineDelayMs ?? PLUGIN_TRAMPOLINE_DELAY_MS;

  const scheduledState: PluginSyncState = {
    ...state,
    status: "scheduled",
    pluginKey: installed.pluginKey,
    currentVersion: installed.version,
    targetVersion,
    lastCheckedAt: nowMs,
    lastAttemptAt: nowMs,
    backoffUntil: manualRetry ? null : state.backoffUntil,
    ...(manualRetry && state.consecutiveFailures >= PLUGIN_MAX_CONSECUTIVE_FAILURES
      ? { consecutiveFailures: 0, lastFailedTargetVersion: null }
      : {}),
  };
  await writePluginSyncStateAtomic(riglockHome, scheduledState);

  const spawnArgs = [
    runnerPath,
    statePath,
    lockPath,
    orca.command,
    JSON.stringify(orca.prefixArgs),
    installed.pluginKey,
    targetVersion ?? "",
    String(delayMs),
  ];

  const spawnOpts: TrampolineSpawnOptions = {
    detached: true,
    stdio: "ignore",
    cwd: homedir(),
    env: buildTrampolineEnv(env),
    windowsHide: true,
    shell: false,
  };

  const spawner: TrampolineSpawner =
    options.spawner ??
    ((cmd, args, opts) =>
      spawn(cmd, [...args], {
        detached: opts.detached,
        stdio: opts.stdio,
        cwd: opts.cwd,
        env: opts.env,
        windowsHide: opts.windowsHide,
        shell: opts.shell,
      }));

  let child: { unref(): void };
  try {
    child = spawner(process.execPath, spawnArgs, spawnOpts);
    child.unref();
  } catch (err) {
    const detail = sanitizeSecretError(err instanceof Error ? err.message : String(err));
    const failedState: PluginSyncState = {
      ...state,
      status: "error",
      pluginKey: installed.pluginKey,
      currentVersion: installed.version,
      targetVersion,
      lastCheckedAt: nowMs,
      lastAttemptAt: nowMs,
      consecutiveFailures: state.consecutiveFailures + 1,
      lastFailedTargetVersion: targetVersion,
      lastError: detail,
    };
    await writePluginSyncStateAtomic(riglockHome, failedState);
    return { action: "skipped", state: failedState };
  }

  return {
    action: "scheduled",
    state: scheduledState,
    runnerPath,
  };
}
