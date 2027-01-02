import { spawn } from "node:child_process";
import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import {
  accessSync,
  constants,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import http from "node:http";
import https from "node:https";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import tls from "node:tls";
import { gunzipSync, inflateRawSync } from "node:zlib";
import {
  RELEASE_VERSION,
  sanitizeText,
  type AutoUpdateMode,
  type BootstrapErrorCode,
  type BootstrapState,
  type CoreUpgradeOffer,
} from "./protocol.js";

export const GITHUB_RELEASES_API = "https://api.github.com/repos/Wilson1030/riglock/releases?per_page=20" as const;
export const GITHUB_RELEASE_DOWNLOAD_BASE = "https://github.com/Wilson1030/riglock/releases/download" as const;
export const MANAGED_MARKER = ".riglock-managed-install" as const;
export const MANAGED_MARKER_VALUE = "riglock-installer-v1" as const;
export const CACHE_TTL_MS = 24 * 60 * 60 * 1000;
export const MAX_ARCHIVE_FILES = 500;
export const MAX_UNCOMPRESSED_BYTES = 25 * 1024 * 1024;
export const MAX_TEXT_BYTES = 1024 * 1024;
const MAX_REDIRECTS = 5;
const REQUEST_TIMEOUT_MS = 30_000;
const CHECK_TIMEOUT_MS = 5_000;
const HEALTH_CHECK_TIMEOUT_MS = 10_000;
const LOCK_ACQUIRE_TIMEOUT_MS = 5_000;
const RETRY_DELAYS_MS = [50, 100, 150, 200, 250] as const;

export const RIGLOCK_MODULE_BOOTSTRAP =
  "import runpy, sys; root = sys.argv.pop(1); sys.path.insert(0, root); runpy.run_module('riglock', run_name='__main__')" as const;

export function buildRigLockCliArgs(
  installRoot: string,
  pythonPrefixArgs: readonly string[],
  cliArgs: readonly string[] = [],
): string[] {
  return [
    ...pythonPrefixArgs,
    "-X",
    "utf8",
    "-I",
    "-B",
    "-c",
    RIGLOCK_MODULE_BOOTSTRAP,
    resolve(installRoot),
    ...cliArgs,
  ];
}

const UPDATER_LOCK_HOLDER_SCRIPT = [
  "import os, sys",
  "target = sys.argv[1]",
  "os.makedirs(os.path.dirname(os.path.abspath(target)), exist_ok=True)",
  "fh = open(target, 'a+b')",
  "locked = False",
  "try:",
  "    fh.seek(0)",
  "    if os.fstat(fh.fileno()).st_size == 0:",
  "        fh.write(b'0')",
  "        fh.flush()",
  "    fh.seek(0)",
  "    if sys.platform == 'win32':",
  "        import msvcrt",
  "        try:",
  "            msvcrt.locking(fh.fileno(), msvcrt.LK_NBLCK, 1)",
  "            locked = True",
  "        except OSError:",
  "            locked = False",
  "    else:",
  "        import fcntl",
  "        try:",
  "            fcntl.flock(fh.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)",
  "            locked = True",
  "        except (BlockingIOError, OSError):",
  "            locked = False",
  "    sys.stdout.write('LOCKED\\n' if locked else 'BUSY\\n')",
  "    sys.stdout.flush()",
  "    if locked:",
  "        sys.stdin.read()",
  "finally:",
  "    if locked:",
  "        try:",
  "            fh.seek(0)",
  "            if sys.platform == 'win32':",
  "                import msvcrt",
  "                msvcrt.locking(fh.fileno(), msvcrt.LK_UNLCK, 1)",
  "            else:",
  "                import fcntl",
  "                fcntl.flock(fh.fileno(), fcntl.LOCK_UN)",
  "        except OSError:",
  "            pass",
  "    fh.close()",
].join("\n");

const ALLOWED_HTTPS_HOSTS = new Set([
  "api.github.com",
  "github.com",
  "objects.githubusercontent.com",
  "release-assets.githubusercontent.com",
]);

const TRUTHY_ENV = new Set(["1", "true", "yes", "on"]);
const NUM_ID_RE = "(?:0|[1-9][0-9]*)";
const PRE_ID_RE = "(?:0|[1-9][0-9]*|[0-9]*[A-Za-z-][0-9A-Za-z-]*)";
const SEMVER_CORE_RE = /^(?:v|V)?(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/;
const SEMVER_FULL_RE = new RegExp(
  `^[vV]?(${NUM_ID_RE})\\.(${NUM_ID_RE})\\.(${NUM_ID_RE})(?:-((?:${PRE_ID_RE})(?:\\.${PRE_ID_RE})*))?(?:\\+[0-9A-Za-z-]+(?:\\.[0-9A-Za-z-]+)*)?$`,
);

export const WINDOWS_SHIM_JS = [
  join("node_modules", "@wilson1030", "riglock", "bin", "riglock.js"),
  join("..", "@wilson1030", "riglock", "bin", "riglock.js"),
] as const;

export function resolveJsFromShim(shimPath: string): string | null {
  const dir = dirname(shimPath);
  let content = "";
  try {
    content = readFileSync(shimPath, "utf8");
  } catch {
    return null;
  }
  const m = /"(?:%dp0%|%~dp0)[\\/]([^"]+?riglock\.js)"/i.exec(content);
  if (m?.[1]) {
    const c = resolve(dir, m[1]);
    if (isFile(c)) return c;
  }
  if (/riglock\.js/i.test(content)) {
    for (const rel of WINDOWS_SHIM_JS) {
      const c = resolve(dir, rel);
      if (isFile(c)) return c;
    }
  }
  return null;
}

function isExecFile(p: string, platform: NodeJS.Platform): boolean {
  if (!isFile(p)) return false;
  if (platform === "win32") return true;
  try {
    accessSync(p, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export interface PythonInvocation {
  readonly command: string;
  readonly prefixArgs: readonly string[];
}

export interface TransportResponse {
  readonly statusCode: number;
  readonly body: Buffer;
}

export type HttpFetcher = (url: string, timeoutMs: number, maxBytes: number) => Promise<Buffer>;

export interface HealthCheckerResult {
  readonly ok: boolean;
  readonly output: string;
  readonly error?: string;
}

export type HealthChecker = (
  python: PythonInvocation,
  appDir: string,
  expectedVersion: string,
  env: NodeJS.ProcessEnv,
) => Promise<HealthCheckerResult>;

export interface BootstrapOptions {
  readonly env?: NodeJS.ProcessEnv;
  readonly platform?: NodeJS.Platform;
  readonly riglockHome?: string;
  readonly fetcher?: HttpFetcher;
  readonly pythonProbe?: (env: NodeJS.ProcessEnv, platform: NodeJS.Platform) => Promise<PythonInvocation | null>;
  readonly healthCheck?: HealthChecker;
  readonly renameDir?: (from: string, to: string) => Promise<void>;
  readonly removeDir?: (target: string) => Promise<void>;
  readonly targetVersion?: string;
  readonly expectedInstalledVersion?: string;
  readonly nowMs?: number;
  readonly autoUpdateMode?: AutoUpdateMode;
  readonly onProgress?: (state: BootstrapState) => void;
  readonly force?: boolean;
}

export interface ReleaseSelection {
  readonly latestStable: string | null;
  readonly latestPatch: string | null;
}

export interface ParsedSemver {
  readonly major: number;
  readonly minor: number;
  readonly patch: number;
  readonly raw: string;
}

function isFile(p: string): boolean {
  try {
    return statSync(p).isFile();
  } catch {
    return false;
  }
}

function isDir(p: string): boolean {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}

export function envTruthy(env: NodeJS.ProcessEnv, key: string): boolean {
  const val = (env[key] ?? "").trim().toLowerCase();
  return TRUTHY_ENV.has(val);
}

export function isCiEnv(env: NodeJS.ProcessEnv = process.env): boolean {
  return (
    envTruthy(env, "CI") ||
    envTruthy(env, "GITHUB_ACTIONS") ||
    Boolean((env.PYTEST_CURRENT_TEST ?? "").trim())
  );
}

export function isAutoBootstrapBlocked(env: NodeJS.ProcessEnv = process.env): boolean {
  return envTruthy(env, "RIGLOCK_NO_AUTO_BOOTSTRAP");
}

export function isAutoUpdateBlocked(env: NodeJS.ProcessEnv = process.env): boolean {
  return (
    envTruthy(env, "RIGLOCK_NO_AUTO_UPDATE") ||
    envTruthy(env, "RIGLOCK_NO_UPDATE_CHECK") ||
    isCiEnv(env)
  );
}

export function getRigLockHome(env: NodeJS.ProcessEnv = process.env): string {
  const override = (env.RIGLOCK_HOME ?? "").trim();
  if (override) {
    if (override === "~") return homedir();
    if (override.startsWith("~/") || override.startsWith("~\\")) {
      return join(homedir(), override.slice(2));
    }
    if (isAbsolute(override)) {
      return resolve(override);
    }
    // Never resolve a relative RIGLOCK_HOME against cwd / focused workspace repo.
    return join(homedir(), ".riglock");
  }
  return join(homedir(), ".riglock");
}

export function getTrustedExecutableHome(env: NodeJS.ProcessEnv = process.env): string {
  // Keep bootstrap and CLI resolution consistent: relative RIGLOCK_HOME falls back to ~/.riglock,
  // never resolving against cwd / focused workspace repo.
  return getRigLockHome(env);
}

export function getManagedAppDir(riglockHome: string): string {
  return join(riglockHome, "app");
}

export function isValidRigLockAppDir(dir: string): boolean {
  if (!dir) return false;
  return isFile(join(dir, "riglock", "__init__.py")) && isFile(join(dir, "riglock", "__main__.py"));
}

function canonicalizeDeepestExisting(targetPath: string): string {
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

export function findEnclosingGitRoot(targetPath: string): string | null {
  let cursor = canonicalizeDeepestExisting(targetPath);
  while (true) {
    if (existsSync(join(cursor, ".git"))) {
      return cursor;
    }
    const parent = dirname(cursor);
    if (parent === cursor) return null;
    cursor = parent;
  }
}

export function isManagedInstall(dir: string): boolean {
  const markerPath = join(dir, MANAGED_MARKER);
  if (!isFile(markerPath)) return false;
  try {
    return readFileSync(markerPath, "utf8").trim() === MANAGED_MARKER_VALUE;
  } catch {
    return false;
  }
}

export function readInstalledVersion(appDir: string): string | null {
  const initPath = join(appDir, "riglock", "__init__.py");
  if (!isFile(initPath)) return null;
  try {
    const content = readFileSync(initPath, "utf8");
    const m = /__version__\s*=\s*["']([^"']+)["']/.exec(content);
    const ver = m?.[1]?.trim().replace(/^[vV]/, "");
    return ver && parseStableSemver(ver) ? ver : null;
  } catch {
    return null;
  }
}

export function getPythonInstallHint(platform: NodeJS.Platform = process.platform): string {
  if (platform === "win32") return "winget install Python.Python.3.12";
  if (platform === "darwin") return "brew install python@3.12";
  return "sudo apt install python3";
}

export function parseStableSemver(version: string): ParsedSemver | null {
  const trimmed = version.trim();
  const m = SEMVER_CORE_RE.exec(trimmed);
  if (!m) return null;
  const major = Number(m[1]);
  const minor = Number(m[2]);
  const patch = Number(m[3]);
  if (!Number.isSafeInteger(major) || !Number.isSafeInteger(minor) || !Number.isSafeInteger(patch)) {
    return null;
  }
  return { major, minor, patch, raw: `${major}.${minor}.${patch}` };
}

export function compareSemver(a: ParsedSemver, b: ParsedSemver): number {
  if (a.major !== b.major) return a.major - b.major;
  if (a.minor !== b.minor) return a.minor - b.minor;
  return a.patch - b.patch;
}

export function isSameMinorPatchBump(current: string, candidate: string): boolean {
  const c = parseStableSemver(current);
  const t = parseStableSemver(candidate);
  if (!c || !t) return false;
  return c.major === t.major && c.minor === t.minor && t.patch > c.patch;
}

export type SemverKey = readonly [
  number,
  number,
  number,
  0 | 1,
  readonly (readonly [0 | 1, number, string])[],
];

/**
 * Parse full SemVer 2.0.0 (including prerelease and build metadata) matching
 * Python `riglock.updater.parse_semver_key` for `pinned_version` comparison parity.
 */
export function parseSemverKey(version: string): SemverKey | null {
  const m = SEMVER_FULL_RE.exec(version.trim());
  if (!m) return null;
  const major = Number(m[1]);
  const minor = Number(m[2]);
  const patch = Number(m[3]);
  if (!Number.isSafeInteger(major) || !Number.isSafeInteger(minor) || !Number.isSafeInteger(patch)) {
    return null;
  }
  const preRaw = m[4];
  if (!preRaw) {
    return [major, minor, patch, 1, []];
  }
  const ids: Array<readonly [0 | 1, number, string]> = [];
  for (const ident of preRaw.split(".")) {
    if (/^[0-9]+$/.test(ident)) {
      const n = Number(ident);
      if (!Number.isSafeInteger(n)) return null;
      ids.push([0, n, ""]);
    } else {
      ids.push([1, 0, ident]);
    }
  }
  return [major, minor, patch, 0, ids];
}

export function compareSemverKeys(a: SemverKey, b: SemverKey): number {
  if (a[0] !== b[0]) return a[0] - b[0];
  if (a[1] !== b[1]) return a[1] - b[1];
  if (a[2] !== b[2]) return a[2] - b[2];
  if (a[3] !== b[3]) return a[3] - b[3];
  const minLen = Math.min(a[4].length, b[4].length);
  for (let i = 0; i < minLen; i += 1) {
    const ai = a[4][i]!;
    const bi = b[4][i]!;
    if (ai[0] !== bi[0]) return ai[0] - bi[0];
    if (ai[1] !== bi[1]) return ai[1] - bi[1];
    if (ai[2] !== bi[2]) return ai[2] < bi[2] ? -1 : 1;
  }
  return a[4].length - b[4].length;
}

export function isPinnedBlocking(candidate: string, pinned: unknown): boolean {
  if (typeof pinned !== "string" || !pinned.trim()) return false;
  const p = parseSemverKey(pinned);
  const c = parseSemverKey(candidate);
  if (!p || !c) return false;
  return compareSemverKeys(c, p) > 0;
}

export function selectReleaseVersions(releases: unknown, currentVersion: string): ReleaseSelection {
  const cur = parseStableSemver(currentVersion);
  let latestStable: ParsedSemver | null = null;
  let latestPatch: ParsedSemver | null = null;

  if (Array.isArray(releases)) {
    for (const item of releases) {
      if (typeof item !== "object" || item === null || Array.isArray(item)) continue;
      const rec = item as Record<string, unknown>;
      if (rec.draft === true || rec.prerelease === true) continue;
      if (typeof rec.tag_name !== "string") continue;
      const parsed = parseStableSemver(rec.tag_name);
      if (!parsed) continue;
      if (!latestStable || compareSemver(parsed, latestStable) > 0) {
        latestStable = parsed;
      }
      if (
        cur &&
        parsed.major === cur.major &&
        parsed.minor === cur.minor &&
        parsed.patch > cur.patch &&
        (!latestPatch || compareSemver(parsed, latestPatch) > 0)
      ) {
        latestPatch = parsed;
      }
    }
  }

  return {
    latestStable: latestStable?.raw ?? null,
    latestPatch: latestPatch?.raw ?? null,
  };
}

let cachedPython: PythonInvocation | null | undefined;
let cachedPythonEnvKey: string | null = null;

export function clearPythonProbeCache(): void {
  cachedPython = undefined;
  cachedPythonEnvKey = null;
}

function runQuickProcess(
  command: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
  cwd?: string,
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
      if (timer) clearTimeout(timer);
      done({
        exitCode,
        stdout: Buffer.concat(stdoutChunks).toString("utf8"),
        stderr: Buffer.concat(stderrChunks).toString("utf8"),
        error,
      });
    };

    let child;
    try {
      child = spawn(command, [...args], {
        cwd,
        env,
        stdio: ["ignore", "pipe", "pipe"],
        shell: false,
        windowsHide: true,
      });
    } catch (err) {
      finish(null, err instanceof Error ? err.message : String(err));
      return;
    }

    const timer = setTimeout(() => {
      try { child.kill("SIGKILL"); } catch { /* ignore */ }
      finish(null, "Timed out");
    }, timeoutMs);
    timer.unref();

    child.stdout?.on("data", (chunk: Buffer) => {
      if (outBytes < 64 * 1024) {
        const slice = chunk.subarray(0, 64 * 1024 - outBytes);
        outBytes += slice.length;
        stdoutChunks.push(slice);
      }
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

export async function probePython(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  useCache = true,
): Promise<PythonInvocation | null> {
  const pathVal = Object.entries(env).find(([k]) => k.toUpperCase() === "PATH")?.[1] ?? "";
  const envKey = `${platform}|${pathVal}`;
  if (useCache && cachedPython !== undefined && cachedPythonEnvKey === envKey) {
    return cachedPython;
  }

  const candidates: readonly PythonInvocation[] =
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

  for (const candidate of candidates) {
    const res = await runQuickProcess(
      candidate.command,
      [
        ...candidate.prefixArgs,
        "-X",
        "utf8",
        "-I",
        "-B",
        "-c",
        "import sys; sys.exit(1) if sys.version_info < (3, 10) else sys.stdout.write(sys.executable)",
      ],
      env,
      3_000,
    );
    if (res.exitCode === 0 && !res.error) {
      const resolvedExe = res.stdout.trim();
      const found: PythonInvocation =
        resolvedExe && isAbsolute(resolvedExe) && isFile(resolvedExe)
          ? { command: resolvedExe, prefixArgs: [] }
          : candidate;
      cachedPython = found;
      cachedPythonEnvKey = envKey;
      return found;
    }
  }
  cachedPython = null;
  cachedPythonEnvKey = envKey;
  return null;
}

export function probePythonSync(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): PythonInvocation | null {
  const pathVal = Object.entries(env).find(([k]) => k.toUpperCase() === "PATH")?.[1] ?? "";
  const envKey = `${platform}|${pathVal}`;
  if (cachedPython !== undefined && cachedPythonEnvKey === envKey) {
    return cachedPython;
  }
  return null;
}

function sleepMs(ms: number): Promise<void> {
  return new Promise((r) => {
    const t = setTimeout(r, ms);
    t.unref();
  });
}

export interface UpdaterLockHandle {
  readonly path: string;
  release(): Promise<void>;
}

/**
 * Acquire the unified cross-process OS advisory lock on `lockPath`
 * (msvcrt.locking on Windows, fcntl.flock on POSIX) so Node and Python
 * (`riglock/updater.py`, `riglock/selfupdate.py`) are strictly mutually exclusive.
 */
export async function acquireUpdaterLock(
  lockPath: string,
  python: PythonInvocation,
  env: NodeJS.ProcessEnv = process.env,
): Promise<UpdaterLockHandle | null> {
  const absLock = resolve(lockPath);
  mkdirSync(dirname(absLock), { recursive: true });
  return new Promise<UpdaterLockHandle | null>((done) => {
    let settled = false;
    let locked = false;
    let stdoutBuf = "";
    let childExited = false;
    let exitWaiters: Array<() => void> = [];

    const cleanupStreams = (): void => {
      try { child.stdin?.destroy(); } catch { /* ignore */ }
      try { child.stdout?.destroy(); } catch { /* ignore */ }
      try { child.stderr?.destroy(); } catch { /* ignore */ }
      try { child.unref(); } catch { /* ignore */ }
    };

    const finishAcquire = (handle: UpdaterLockHandle | null): void => {
      if (settled) return;
      settled = true;
      if (acquireTimer) clearTimeout(acquireTimer);
      if (!handle) {
        cleanupStreams();
      }
      done(handle);
    };

    const child = spawn(
      python.command,
      [...python.prefixArgs, "-X", "utf8", "-I", "-B", "-c", UPDATER_LOCK_HOLDER_SCRIPT, absLock],
      {
        env,
        stdio: ["pipe", "pipe", "pipe"],
        shell: false,
        windowsHide: true,
      },
    );
    child.stderr?.resume();

    let busyPendingClose = false;

    const release = async (): Promise<void> => {
      if (childExited) {
        cleanupStreams();
        return;
      }
      await new Promise<void>((resolveRelease) => {
        const killTimer = setTimeout(() => {
          try {
            child.kill("SIGKILL");
          } catch {
            // ignore
          }
          cleanupStreams();
          resolveRelease();
        }, 2_000);
        killTimer.unref();
        exitWaiters.push(() => {
          clearTimeout(killTimer);
          cleanupStreams();
          resolveRelease();
        });
        try {
          child.stdin?.end();
        } catch {
          clearTimeout(killTimer);
          cleanupStreams();
          resolveRelease();
        }
      });
    };

    const acquireTimer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        // ignore
      }
      finishAcquire(null);
    }, LOCK_ACQUIRE_TIMEOUT_MS);
    acquireTimer.unref();

    child.stdout?.on("data", (chunk: Buffer) => {
      if (settled || busyPendingClose) return;
      stdoutBuf += chunk.toString("utf8");
      const nl = stdoutBuf.indexOf("\n");
      if (nl < 0) return;
      const verdict = stdoutBuf.slice(0, nl).trim();
      if (verdict === "LOCKED") {
        locked = true;
        finishAcquire({ path: absLock, release });
      } else {
        busyPendingClose = true;
        try {
          child.stdin?.end();
        } catch {
          // ignore
        }
      }
    });

    child.on("error", () => {
      finishAcquire(null);
    });

    child.on("close", () => {
      childExited = true;
      const waiters = exitWaiters;
      exitWaiters = [];
      cleanupStreams();
      for (const fn of waiters) fn();
      if (!locked) {
        finishAcquire(null);
      }
    });
  });
}

export class BootstrapError extends Error {
  readonly code: BootstrapErrorCode;
  constructor(code: BootstrapErrorCode, message: string) {
    super(message);
    this.name = "BootstrapError";
    this.code = code;
  }
}

export function classifyNetworkError(err: unknown, usingProxy: boolean): BootstrapErrorCode {
  if (err instanceof BootstrapError) return err.code;
  const msg = err instanceof Error ? err.message : String(err);
  const code = String((err as { code?: unknown } | null)?.code ?? "");
  const combined = `${code} ${msg}`;
  if (
    /UNABLE_TO_VERIFY_LEAF_SIGNATURE|SELF_SIGNED_CERT_IN_CHAIN|DEPTH_ZERO_SELF_SIGNED_CERT|CERT_|ERR_TLS_|certificate/i.test(
      combined,
    )
  ) {
    return "tls_error";
  }
  if (usingProxy && /proxy|407|ECONNREFUSED|ECONNRESET|socket hang up|tunnel/i.test(combined)) {
    return "proxy_error";
  }
  if (/ENOTFOUND|EAI_AGAIN|ENETUNREACH|EHOSTUNREACH|ECONNREFUSED|ETIMEDOUT|timeout/i.test(combined)) {
    return "offline";
  }
  return "http_error";
}

export function shouldBypassProxy(target: URL | string, noProxyRaw: string): boolean {
  if (!noProxyRaw.trim()) return false;
  const targetUrl = typeof target === "string" ? new URL(target) : target;
  const host = targetUrl.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  const targetPort = targetUrl.port || (targetUrl.protocol === "http:" ? "80" : "443");

  for (const rawEntry of noProxyRaw.split(",")) {
    const entry = rawEntry.trim().toLowerCase();
    if (!entry) continue;
    if (entry === "*") return true;

    let entryHost = entry;
    let entryPort: string | null = null;
    if (entry.startsWith("[")) {
      const closeIdx = entry.indexOf("]");
      if (closeIdx > 0) {
        entryHost = entry.slice(1, closeIdx);
        const rest = entry.slice(closeIdx + 1);
        if (rest.startsWith(":")) {
          entryPort = rest.slice(1) || null;
        }
      }
    } else {
      const colonIdx = entry.lastIndexOf(":");
      if (colonIdx > 0 && entry.indexOf(":") === colonIdx) {
        entryHost = entry.slice(0, colonIdx);
        entryPort = entry.slice(colonIdx + 1) || null;
      }
    }

    const cleanHost = entryHost.replace(/^\./, "");
    if (!cleanHost) continue;
    if (entryPort !== null && entryPort !== targetPort) continue;
    if (host === cleanHost || host.endsWith(`.${cleanHost}`)) return true;
  }
  return false;
}

export function pickProxyUrl(target: URL, env: NodeJS.ProcessEnv): URL | null {
  const noProxy = env.NO_PROXY ?? env.no_proxy ?? "";
  if (shouldBypassProxy(target, noProxy)) return null;
  const raw = (env.HTTPS_PROXY ?? env.https_proxy ?? env.HTTP_PROXY ?? env.http_proxy ?? "").trim();
  if (!raw) return null;
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    // Never echo raw proxy string (may contain credentials).
    throw new BootstrapError("proxy_error", "Invalid proxy URL configuration.");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new BootstrapError(
      "proxy_error",
      `Unsupported proxy scheme '${parsed.protocol}' (only http: and https: are supported).`,
    );
  }
  if (parsed.protocol === "http:" && (parsed.username || parsed.password)) {
    throw new BootstrapError(
      "proxy_error",
      "Authenticated plaintext HTTP proxy is refused; use an HTTPS proxy URL.",
    );
  }
  return parsed;
}

function requestViaHttps(
  url: URL,
  timeoutMs: number,
  maxBytes: number,
  env: NodeJS.ProcessEnv,
): Promise<{ statusCode: number; location?: string; body: Buffer }> {
  const proxy = pickProxyUrl(url, env);
  const targetPort = url.port ? Number(url.port) : 443;
  const headers: Record<string, string> = {
    "User-Agent": `riglock-plugin/${RELEASE_VERSION}`,
    Accept: url.hostname === "api.github.com" ? "application/vnd.github+json" : "*/*",
  };

  const doRequest = (createConnection?: () => ReturnType<typeof tls.connect>): Promise<{ statusCode: number; location?: string; body: Buffer }> =>
    new Promise((resolvePromise, rejectPromise) => {
      const req = https.request(
        {
          protocol: "https:",
          hostname: url.hostname,
          port: targetPort,
          path: `${url.pathname}${url.search}`,
          method: "GET",
          headers,
          timeout: timeoutMs,
          ...(createConnection ? { createConnection } : {}),
        },
        (res) => {
          const statusCode = res.statusCode ?? 0;
          const location = typeof res.headers.location === "string" ? res.headers.location : undefined;
          if (statusCode >= 300 && statusCode < 400 && location) {
            res.resume();
            resolvePromise({ statusCode, location, body: Buffer.alloc(0) });
            return;
          }
          const chunks: Buffer[] = [];
          let total = 0;
          res.on("data", (chunk: Buffer) => {
            total += chunk.length;
            if (total > maxBytes) {
              req.destroy(new BootstrapError("archive_invalid", `Response exceeded ${maxBytes} bytes limit.`));
              return;
            }
            chunks.push(chunk);
          });
          res.on("end", () => {
            resolvePromise({ statusCode, location, body: Buffer.concat(chunks) });
          });
          res.on("error", (err) => rejectPromise(err));
        },
      );
      req.on("timeout", () => {
        req.destroy(new Error(`Request timed out after ${timeoutMs}ms`));
      });
      req.on("error", (err) => rejectPromise(err));
      req.end();
    });

  if (!proxy) {
    return doRequest().catch((err) => {
      throw new BootstrapError(classifyNetworkError(err, false), err instanceof Error ? err.message : String(err));
    });
  }

  return new Promise<{ statusCode: number; location?: string; body: Buffer }>((resolvePromise, rejectPromise) => {
    const proxyPort = proxy.port ? Number(proxy.port) : proxy.protocol === "https:" ? 443 : 80;
    const proxyHeaders: Record<string, string> = {
      Host: `${url.hostname}:${targetPort}`,
    };
    if (proxy.username || proxy.password) {
      const auth = Buffer.from(
        `${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`,
      ).toString("base64");
      proxyHeaders["Proxy-Authorization"] = `Basic ${auth}`;
    }
    const transport = proxy.protocol === "https:" ? https : http;
    const connectReq = transport.request({
      hostname: proxy.hostname,
      port: proxyPort,
      method: "CONNECT",
      path: `${url.hostname}:${targetPort}`,
      headers: proxyHeaders,
      timeout: timeoutMs,
    });
    connectReq.on("connect", (res, socket, head) => {
      if ((res.statusCode ?? 0) !== 200) {
        socket.destroy();
        rejectPromise(
          new BootstrapError("proxy_error", `Proxy CONNECT failed with HTTP ${String(res.statusCode ?? 0)}.`),
        );
        return;
      }
      if (head && head.length > 0) {
        socket.unshift(head);
      }
      const tlsSocket = tls.connect({ socket, servername: url.hostname });
      tlsSocket.on("error", (err) => {
        rejectPromise(new BootstrapError(classifyNetworkError(err, true), err.message));
      });
      void doRequest(() => tlsSocket)
        .then(resolvePromise)
        .catch((err) => {
          rejectPromise(new BootstrapError(classifyNetworkError(err, true), err instanceof Error ? err.message : String(err)));
        });
    });
    connectReq.on("timeout", () => {
      connectReq.destroy(new Error("Proxy connection timed out"));
    });
    connectReq.on("error", (err) => {
      rejectPromise(new BootstrapError(classifyNetworkError(err, true), err.message));
    });
    connectReq.end();
  });
}

export function createDefaultFetcher(env: NodeJS.ProcessEnv = process.env): HttpFetcher {
  return async (urlString: string, timeoutMs: number, maxBytes: number): Promise<Buffer> => {
    let current = new URL(urlString);
    for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
      if (current.protocol !== "https:") {
        throw new BootstrapError("http_error", `Refusing non-HTTPS URL: ${current.protocol}`);
      }
      if (!ALLOWED_HTTPS_HOSTS.has(current.hostname.toLowerCase())) {
        throw new BootstrapError("http_error", `Refusing unexpected host: ${current.hostname}`);
      }
      const res = await requestViaHttps(current, timeoutMs, maxBytes, env);
      if (res.statusCode >= 300 && res.statusCode < 400 && res.location) {
        if (hop === MAX_REDIRECTS) {
          throw new BootstrapError("http_error", "Too many redirects.");
        }
        current = new URL(res.location, current);
        continue;
      }
      if (res.statusCode < 200 || res.statusCode >= 300) {
        throw new BootstrapError("http_error", `HTTP ${res.statusCode} fetching ${current.hostname}`);
      }
      return res.body;
    }
    throw new BootstrapError("http_error", "Exceeded redirect limit.");
  };
}

export function parseSha256Sums(sumsText: string, archiveName: string): string | null {
  for (const rawLine of sumsText.split(/\r?\n/)) {
    const parts = rawLine.trim().split(/\s+/);
    if (parts.length >= 2 && (parts[1] ?? "").replace(/^\*/, "") === archiveName) {
      const digest = (parts[0] ?? "").trim().toLowerCase();
      if (/^[0-9a-f]{64}$/.test(digest)) {
        return digest;
      }
    }
  }
  return null;
}

export function verifySha256ConstantTime(data: Buffer, expectedHex: string): boolean {
  const normExpected = expectedHex.trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(normExpected)) return false;
  const actualBuf = createHash("sha256").update(data).digest();
  const expectedBuf = Buffer.from(normExpected, "hex");
  if (actualBuf.length !== expectedBuf.length) return false;
  return timingSafeEqual(actualBuf, expectedBuf);
}

export function validateArchiveEntryPath(rawName: string): string | null {
  if (!rawName) return null;
  if (rawName.includes("\0")) return null;
  if (rawName.startsWith("/") || rawName.startsWith("\\") || rawName.includes(":")) {
    return null;
  }
  const normalized = rawName.replace(/\\/g, "/");
  const parts = normalized.split("/");
  const clean: string[] = [];
  for (const part of parts) {
    if (!part || part === ".") continue;
    if (part === "..") return null;
    clean.push(part);
  }
  return clean.length > 0 ? clean.join("/") : "";
}

function assertInsideDir(destRoot: string, relPosix: string): string {
  const target = resolve(destRoot, ...relPosix.split("/"));
  const rel = relative(destRoot, target);
  if (!rel || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new BootstrapError("archive_invalid", `Archive entry escapes destination: ${relPosix}`);
  }
  return target;
}

function extractZipSafe(archiveBytes: Buffer, destDir: string): void {
  const absDest = resolve(destDir);
  mkdirSync(absDest, { recursive: true });

  // Locate End of Central Directory (EOCD)
  const minEocdSize = 22;
  if (archiveBytes.length < minEocdSize) {
    throw new BootstrapError("archive_invalid", "ZIP archive is truncated.");
  }
  const maxSearch = Math.min(archiveBytes.length, 65535 + minEocdSize);
  let eocdOffset = -1;
  for (let i = archiveBytes.length - minEocdSize; i >= archiveBytes.length - maxSearch; i -= 1) {
    if (archiveBytes.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) {
    throw new BootstrapError("archive_invalid", "ZIP end-of-central-directory record not found.");
  }

  const totalEntries = archiveBytes.readUInt16LE(eocdOffset + 10);
  const cdSize = archiveBytes.readUInt32LE(eocdOffset + 12);
  const cdOffset = archiveBytes.readUInt32LE(eocdOffset + 16);
  if (totalEntries > MAX_ARCHIVE_FILES) {
    throw new BootstrapError("archive_invalid", `ZIP archive exceeds ${MAX_ARCHIVE_FILES} file limit.`);
  }
  if (cdOffset + cdSize > archiveBytes.length) {
    throw new BootstrapError("archive_invalid", "ZIP central directory exceeds archive bounds.");
  }

  let cursor = cdOffset;
  let fileCount = 0;
  let totalBytes = 0;
  const seenFiles = new Set<string>();
  const seenDirs = new Set<string>();

  for (let i = 0; i < totalEntries; i += 1) {
    if (cursor + 46 > archiveBytes.length || archiveBytes.readUInt32LE(cursor) !== 0x02014b50) {
      throw new BootstrapError("archive_invalid", "Invalid ZIP central directory entry.");
    }
    const versionMadeBy = archiveBytes.readUInt16LE(cursor + 4);
    const flags = archiveBytes.readUInt16LE(cursor + 8);
    const method = archiveBytes.readUInt16LE(cursor + 10);
    const compSize = archiveBytes.readUInt32LE(cursor + 20);
    const uncompSize = archiveBytes.readUInt32LE(cursor + 24);
    const nameLen = archiveBytes.readUInt16LE(cursor + 28);
    const extraLen = archiveBytes.readUInt16LE(cursor + 30);
    const commentLen = archiveBytes.readUInt16LE(cursor + 32);
    const externalAttr = archiveBytes.readUInt32LE(cursor + 38);
    const localOffset = archiveBytes.readUInt32LE(cursor + 42);
    const nameStart = cursor + 46;
    const nameEnd = nameStart + nameLen;
    if (nameEnd > archiveBytes.length) {
      throw new BootstrapError("archive_invalid", "ZIP entry filename exceeds archive bounds.");
    }
    const rawName = archiveBytes.subarray(nameStart, nameEnd).toString("utf8");
    cursor = nameEnd + extraLen + commentLen;

    if ((flags & 0x1) !== 0) {
      throw new BootstrapError("archive_invalid", `Encrypted ZIP entry refused: ${rawName}`);
    }

    // Reject symlinks/special files encoded via Unix mode
    const osMade = versionMadeBy >>> 8;
    if (osMade === 3) {
      const fileType = (externalAttr >>> 16) & 0o170000;
      if (fileType !== 0 && fileType !== 0o100000 && fileType !== 0o040000) {
        throw new BootstrapError("archive_invalid", `Refusing special/symlink ZIP entry: ${rawName}`);
      }
    }

    const validated = validateArchiveEntryPath(rawName);
    if (validated === null) {
      throw new BootstrapError("archive_invalid", `Unsafe ZIP entry path: ${rawName}`);
    }
    if (!validated) continue;

    const isDirectory = rawName.endsWith("/") || rawName.endsWith("\\");
    const collisionKey = validated.toLowerCase();
    const targetPath = assertInsideDir(absDest, validated);
    if (isDirectory) {
      if (seenFiles.has(collisionKey) || seenDirs.has(collisionKey)) {
        throw new BootstrapError("archive_invalid", `Duplicate archive entry path: ${rawName}`);
      }
      seenDirs.add(collisionKey);
      mkdirSync(targetPath, { recursive: true });
      continue;
    }
    if (seenFiles.has(collisionKey) || seenDirs.has(collisionKey)) {
      throw new BootstrapError("archive_invalid", `Duplicate archive entry path: ${rawName}`);
    }
    seenFiles.add(collisionKey);

    fileCount += 1;
    if (fileCount > MAX_ARCHIVE_FILES) {
      throw new BootstrapError("archive_invalid", `Archive exceeds ${MAX_ARCHIVE_FILES} file limit.`);
    }
    if (uncompSize > MAX_UNCOMPRESSED_BYTES || totalBytes + uncompSize > MAX_UNCOMPRESSED_BYTES) {
      throw new BootstrapError("archive_invalid", "Archive exceeds 25 MiB uncompressed size limit.");
    }

    if (localOffset + 30 > archiveBytes.length || archiveBytes.readUInt32LE(localOffset) !== 0x04034b50) {
      throw new BootstrapError("archive_invalid", `Invalid ZIP local file header for: ${rawName}`);
    }
    const localNameLen = archiveBytes.readUInt16LE(localOffset + 26);
    const localExtraLen = archiveBytes.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + localNameLen + localExtraLen;
    const dataEnd = dataStart + compSize;
    if (dataEnd > archiveBytes.length) {
      throw new BootstrapError("archive_invalid", `ZIP entry data truncated: ${rawName}`);
    }
    const compData = archiveBytes.subarray(dataStart, dataEnd);

    let outData: Buffer;
    if (method === 0) {
      outData = compData;
    } else if (method === 8) {
      const remaining = MAX_UNCOMPRESSED_BYTES - totalBytes;
      try {
        outData = inflateRawSync(compData, { maxOutputLength: remaining });
      } catch (err) {
        throw new BootstrapError(
          "archive_invalid",
          `ZIP decompression failed for ${rawName}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    } else {
      throw new BootstrapError("archive_invalid", `Unsupported ZIP compression method ${method} for: ${rawName}`);
    }

    if (outData.length !== uncompSize) {
      throw new BootstrapError("archive_invalid", `ZIP entry size mismatch for: ${rawName}`);
    }
    totalBytes += outData.length;
    if (totalBytes > MAX_UNCOMPRESSED_BYTES) {
      throw new BootstrapError("archive_invalid", "Archive exceeds 25 MiB uncompressed size limit.");
    }
    mkdirSync(dirname(targetPath), { recursive: true });
    writeFileSync(targetPath, outData);
  }
}

function readTarString(buf: Buffer, start: number, len: number): string {
  const slice = buf.subarray(start, start + len);
  const zeroIdx = slice.indexOf(0);
  return (zeroIdx >= 0 ? slice.subarray(0, zeroIdx) : slice).toString("utf8");
}

function readTarOctal(buf: Buffer, start: number, len: number): number {
  const raw = readTarString(buf, start, len).trim();
  if (!raw) return 0;
  if (!/^[0-7]+$/.test(raw)) {
    throw new BootstrapError("archive_invalid", `Invalid TAR octal field: ${raw}`);
  }
  return parseInt(raw, 8);
}

function parsePaxPath(content: Buffer): string | null {
  let pos = 0;
  let pathVal: string | null = null;
  while (pos < content.length) {
    const sp = content.indexOf(0x20, pos);
    if (sp < 0) break;
    const lenStr = content.subarray(pos, sp).toString("ascii");
    if (!/^[0-9]+$/.test(lenStr)) break;
    const recLen = parseInt(lenStr, 10);
    if (recLen <= sp - pos + 1 || pos + recLen > content.length) break;
    const rec = content.subarray(sp + 1, pos + recLen).toString("utf8").replace(/\n$/, "");
    pos += recLen;
    const eq = rec.indexOf("=");
    if (eq > 0 && rec.slice(0, eq) === "path") {
      pathVal = rec.slice(eq + 1);
    }
  }
  return pathVal;
}

function extractTarGzSafe(archiveBytes: Buffer, destDir: string): void {
  const absDest = resolve(destDir);
  mkdirSync(absDest, { recursive: true });

  let tarBytes: Buffer;
  try {
    tarBytes = gunzipSync(archiveBytes, { maxOutputLength: MAX_UNCOMPRESSED_BYTES });
  } catch (err) {
    throw new BootstrapError(
      "archive_invalid",
      `Failed to decompress tar.gz archive: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  let offset = 0;
  let fileCount = 0;
  let totalBytes = 0;
  let gnuLongName: string | null = null;
  let paxPath: string | null = null;
  const seenFiles = new Set<string>();
  const seenDirs = new Set<string>();

  while (offset + 512 <= tarBytes.length) {
    const header = tarBytes.subarray(offset, offset + 512);
    offset += 512;
    if (header.every((b) => b === 0)) {
      break;
    }

    const baseName = readTarString(header, 0, 100);
    const size = readTarOctal(header, 124, 12);
    const typeFlag = String.fromCharCode(header[156] ?? 0);
    const magic = readTarString(header, 257, 6);
    const prefix = magic.startsWith("ustar") ? readTarString(header, 345, 155) : "";
    const paddedSize = Math.ceil(size / 512) * 512;
    if (offset + paddedSize > tarBytes.length) {
      throw new BootstrapError("archive_invalid", "TAR entry data exceeds archive bounds.");
    }
    const content = tarBytes.subarray(offset, offset + size);
    offset += paddedSize;

    if (typeFlag === "L") {
      gnuLongName = content.toString("utf8").replace(/\0+$/, "");
      continue;
    }
    if (typeFlag === "x") {
      const parsedPax = parsePaxPath(content);
      if (parsedPax !== null) {
        paxPath = parsedPax;
      }
      continue;
    }
    if (typeFlag === "g") {
      continue;
    }

    const rawName = paxPath ?? gnuLongName ?? (prefix ? `${prefix}/${baseName}` : baseName);
    paxPath = null;
    gnuLongName = null;

    if (typeFlag === "1" || typeFlag === "2") {
      throw new BootstrapError("archive_invalid", `Refusing symlink/hardlink in TAR archive: ${rawName}`);
    }
    if (typeFlag !== "0" && typeFlag !== "\0" && typeFlag !== "5") {
      throw new BootstrapError("archive_invalid", `Refusing special TAR entry type '${typeFlag}': ${rawName}`);
    }

    const validated = validateArchiveEntryPath(rawName);
    if (validated === null) {
      throw new BootstrapError("archive_invalid", `Unsafe TAR entry path: ${rawName}`);
    }
    if (!validated) continue;

    const collisionKey = validated.toLowerCase();
    const targetPath = assertInsideDir(absDest, validated);
    if (typeFlag === "5") {
      if (seenFiles.has(collisionKey) || seenDirs.has(collisionKey)) {
        throw new BootstrapError("archive_invalid", `Duplicate archive entry path: ${rawName}`);
      }
      seenDirs.add(collisionKey);
      mkdirSync(targetPath, { recursive: true });
      continue;
    }
    if (seenFiles.has(collisionKey) || seenDirs.has(collisionKey)) {
      throw new BootstrapError("archive_invalid", `Duplicate archive entry path: ${rawName}`);
    }
    seenFiles.add(collisionKey);

    fileCount += 1;
    if (fileCount > MAX_ARCHIVE_FILES) {
      throw new BootstrapError("archive_invalid", `Archive exceeds ${MAX_ARCHIVE_FILES} file limit.`);
    }
    totalBytes += size;
    if (totalBytes > MAX_UNCOMPRESSED_BYTES) {
      throw new BootstrapError("archive_invalid", "Archive exceeds 25 MiB uncompressed size limit.");
    }
    mkdirSync(dirname(targetPath), { recursive: true });
    writeFileSync(targetPath, content);
  }
}

export function extractArchiveSafe(archiveBytes: Buffer, archiveName: string, destDir: string): string {
  if (archiveName.endsWith(".zip")) {
    extractZipSafe(archiveBytes, destDir);
  } else if (archiveName.endsWith(".tar.gz")) {
    extractTarGzSafe(archiveBytes, destDir);
  } else {
    throw new BootstrapError("archive_invalid", `Unsupported archive format: ${archiveName}`);
  }
  const entries = readdirSync(destDir);
  const dirs = entries.filter((name) => isDir(join(destDir, name)));
  if (dirs.length === 1 && entries.length === 1) {
    const candidate = join(destDir, dirs[0]!);
    if (isValidRigLockAppDir(candidate)) {
      return candidate;
    }
  }
  return destDir;
}

export async function renameWithRetry(src: string, dst: string): Promise<void> {
  for (let i = 0; i < RETRY_DELAYS_MS.length; i += 1) {
    try {
      renameSync(src, dst);
      return;
    } catch (err) {
      const code = String((err as NodeJS.ErrnoException)?.code ?? "");
      const retryable = code === "EPERM" || code === "EBUSY" || code === "EACCES";
      if (!retryable || i + 1 >= RETRY_DELAYS_MS.length) {
        throw err;
      }
      await sleepMs(RETRY_DELAYS_MS[i]!);
    }
  }
}

async function rmDirWithRetry(target: string): Promise<void> {
  for (let i = 0; i < RETRY_DELAYS_MS.length; i += 1) {
    try {
      rmSync(target, { recursive: true, force: true });
      return;
    } catch (err) {
      const code = String((err as NodeJS.ErrnoException)?.code ?? "");
      const retryable = code === "EPERM" || code === "EBUSY" || code === "EACCES";
      if (!retryable || i + 1 >= RETRY_DELAYS_MS.length) {
        throw err;
      }
      await sleepMs(RETRY_DELAYS_MS[i]!);
    }
  }
}

async function defaultHealthCheck(
  python: PythonInvocation,
  appDir: string,
  expectedVersion: string,
  env: NodeJS.ProcessEnv,
): Promise<HealthCheckerResult> {
  const args = buildRigLockCliArgs(appDir, python.prefixArgs, ["--version"]);
  const res = await runQuickProcess(
    python.command,
    args,
    {
      ...env,
      RIGLOCK_NO_UPDATE_CHECK: "1",
      RIGLOCK_NO_AUTO_UPDATE: "1",
    },
    HEALTH_CHECK_TIMEOUT_MS,
    appDir,
  );
  const combined = `${res.stdout}\n${res.stderr}`.trim();
  if (res.error || res.exitCode !== 0) {
    return {
      ok: false,
      output: combined,
      error: res.error ?? `Exit code ${String(res.exitCode)}: ${sanitizeText(combined, 200)}`,
    };
  }
  if (!combined.includes(expectedVersion)) {
    return {
      ok: false,
      output: combined,
      error: `Version mismatch: expected ${expectedVersion}, got '${sanitizeText(combined, 120)}'`,
    };
  }
  return { ok: true, output: combined };
}

export function readJsonSafe(path: string): Record<string, unknown> {
  if (!isFile(path)) return {};
  try {
    const raw = JSON.parse(readFileSync(path, "utf8")) as unknown;
    return typeof raw === "object" && raw !== null && !Array.isArray(raw)
      ? (raw as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

export async function writeJsonAtomic(path: string, data: Record<string, unknown>): Promise<void> {
  mkdirSync(dirname(path), { recursive: true });
  const tmpPath = `${path}.${randomUUID()}.tmp`;
  writeFileSync(tmpPath, `${JSON.stringify(data, null, 2)}\n`, "utf8");
  try {
    await renameWithRetry(tmpPath, path);
  } catch (err) {
    rmSync(tmpPath, { force: true });
    throw err;
  }
}

async function quarantineAndDeleteManagedDir(
  riglockHome: string,
  target: string,
  label: string,
  removeDirFn: (dir: string) => Promise<void> = rmDirWithRetry,
): Promise<string | null> {
  if (!existsSync(target)) return null;
  if (!isManagedInstall(target)) {
    return `Refusing to delete unmarked ${label} directory.`;
  }
  const quarantine = join(riglockHome, `.app.discard.${randomUUID()}`);
  try {
    await renameWithRetry(target, quarantine);
  } catch (err) {
    return `Failed to quarantine ${label}: ${sanitizeText(err instanceof Error ? err.message : String(err), 240)}`;
  }
  if (!isManagedInstall(quarantine)) {
    try {
      await renameWithRetry(quarantine, target);
    } catch {
      // best effort restore of unmarked directory
    }
    return `Managed marker disappeared from ${label} during async check; restored original directory untouched.`;
  }
  try {
    await removeDirFn(quarantine);
  } catch {
    // Once target is vacated and deletion started, never rename a partially deleted
    // (possibly unmarked) directory back to target; leave it outside managed paths.
  }
  return null;
}

async function runHealthCheckWithCatch(
  healthCheckFn: HealthChecker,
  python: PythonInvocation,
  dir: string,
  expectedVer: string,
  env: NodeJS.ProcessEnv,
): Promise<HealthCheckerResult> {
  try {
    return await healthCheckFn(python, dir, expectedVer, env);
  } catch (err) {
    return {
      ok: false,
      output: "",
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

interface RecoveryResult {
  readonly error: string | null;
  readonly restored: boolean;
}

async function recoverPendingTempBackup(
  riglockHome: string,
  appDir: string,
  tempBackupDir: string,
  python: PythonInvocation,
  healthCheckFn: HealthChecker,
  env: NodeJS.ProcessEnv,
  mode: "install" | "startup" = "install",
  nowMs?: number,
  removeDirFn: (dir: string) => Promise<void> = rmDirWithRetry,
): Promise<RecoveryResult> {
  const fail = (error: string): RecoveryResult => ({ error, restored: false });
  if (!existsSync(tempBackupDir)) return { error: null, restored: false };
  if (!isManagedInstall(tempBackupDir)) {
    return fail("Refusing to remove unmarked ~/.riglock/.app.prev.tmp directory.");
  }
  const appExistsNow = existsSync(appDir);
  if (appExistsNow && !isManagedInstall(appDir)) {
    return fail("Refusing to modify unmarked ~/.riglock/app directory.");
  }
  const existingAppHealthy =
    appExistsNow && isValidRigLockAppDir(appDir)
      ? (await runHealthCheckWithCatch(healthCheckFn, python, appDir, readInstalledVersion(appDir) ?? "", env)).ok
      : false;
  if (existingAppHealthy) {
    if (mode === "startup") {
      const backupDir = join(riglockHome, "app.prev");
      if (existsSync(backupDir) && !isManagedInstall(backupDir)) {
        return fail("Refusing to overwrite unmarked ~/.riglock/app.prev directory; recoverable backup retained at ~/.riglock/.app.prev.tmp.");
      }
      if (!existsSync(tempBackupDir) || !isManagedInstall(tempBackupDir)) {
        return fail("Managed marker disappeared from ~/.riglock/.app.prev.tmp during async check; aborting recovery.");
      }
      const previousVer = readInstalledVersion(tempBackupDir);
      const activeVer = readInstalledVersion(appDir);
      let postOldTrash: string | null = null;
      if (existsSync(backupDir)) {
        const candidateTrash = join(riglockHome, `.app.prev.old-${randomUUID()}`);
        try {
          await renameWithRetry(backupDir, candidateTrash);
          postOldTrash = candidateTrash;
        } catch (err) {
          return fail(`Failed to rotate existing app.prev during startup recovery (backup retained at ~/.riglock/.app.prev.tmp): ${sanitizeText(err instanceof Error ? err.message : String(err), 240)}`);
        }
        if (!isManagedInstall(postOldTrash) || !existsSync(tempBackupDir) || !isManagedInstall(tempBackupDir)) {
          try {
            if (!existsSync(backupDir)) {
              await renameWithRetry(postOldTrash, backupDir);
            }
          } catch {
            // best effort restore
          }
          return fail("Managed marker changed during startup backup rotation; aborting without losing backups.");
        }
      }
      try {
        await renameWithRetry(tempBackupDir, backupDir);
      } catch (err) {
        if (postOldTrash && !existsSync(backupDir) && existsSync(postOldTrash)) {
          try {
            await renameWithRetry(postOldTrash, backupDir);
          } catch {
            // best effort restore
          }
        }
        return fail(`Failed to rotate .app.prev.tmp to app.prev during startup recovery (backup retained at ~/.riglock/.app.prev.tmp): ${sanitizeText(err instanceof Error ? err.message : String(err), 240)}`);
      }
      if (postOldTrash && existsSync(postOldTrash)) {
        try {
          await rmDirWithRetry(postOldTrash);
        } catch {
          // best effort cleanup of replaced old backup
        }
      }
      if (activeVer) {
        const journalPath = join(riglockHome, "updater_journal.json");
        const journal = readJsonSafe(journalPath);
        journal.previous_version = previousVer ?? activeVer;
        journal.installed_version = activeVer;
        journal.last_auto_update_at =
          typeof journal.last_auto_update_at === "number"
            ? journal.last_auto_update_at
            : (nowMs ?? Date.now()) / 1000;
        journal.rollback_available = isDir(backupDir);
        journal.rollback_dir = backupDir;
        journal.last_result = "upgraded";
        journal.failed_notice = null;
        try {
          await writeJsonAtomic(journalPath, journal);
        } catch {
          // non-fatal journal write
        }
      }
      return { error: null, restored: false };
    }
    const delErr = await quarantineAndDeleteManagedDir(
      riglockHome,
      tempBackupDir,
      "~/.riglock/.app.prev.tmp",
      removeDirFn,
    );
    return { error: delErr, restored: false };
  }
  const tmpHealthy = isValidRigLockAppDir(tempBackupDir)
    ? (await runHealthCheckWithCatch(healthCheckFn, python, tempBackupDir, readInstalledVersion(tempBackupDir) ?? "", env)).ok
    : false;
  if (!tmpHealthy) {
    return fail("Recoverable managed backup exists in ~/.riglock/.app.prev.tmp while app is missing or unhealthy; refusing to delete it.");
  }
  if (existsSync(tempBackupDir) && !isManagedInstall(tempBackupDir)) {
    return fail("Managed marker disappeared from ~/.riglock/.app.prev.tmp during async check; aborting recovery.");
  }
  if (existsSync(appDir)) {
    const delAppErr = await quarantineAndDeleteManagedDir(riglockHome, appDir, "~/.riglock/app", removeDirFn);
    if (delAppErr) return fail(delAppErr);
  }
  if (!existsSync(tempBackupDir) || !isManagedInstall(tempBackupDir)) {
    return fail("Managed backup ~/.riglock/.app.prev.tmp changed during async check; aborting recovery.");
  }
  try {
    await renameWithRetry(tempBackupDir, appDir);
  } catch (err) {
    return fail(`Failed to recover app from .app.prev.tmp: ${sanitizeText(err instanceof Error ? err.message : String(err), 240)}`);
  }
  const recoveredCheck = await runHealthCheckWithCatch(healthCheckFn, python, appDir, readInstalledVersion(appDir) ?? "", env);
  if (!recoveredCheck.ok) {
    try {
      await renameWithRetry(appDir, tempBackupDir);
    } catch {
      // best effort preserve recovered copy
    }
    return fail(`Recovered app from .app.prev.tmp failed health check: ${sanitizeText(recoveredCheck.error ?? recoveredCheck.output, 240)}`);
  }
  return { error: null, restored: true };
}

export async function installCoreArchive(
  targetVersion: string,
  options: BootstrapOptions = {},
): Promise<
  | { ok: true; skipped?: boolean; version: string; appDir: string; sha256: string }
  | { ok: false; skipped?: boolean; errorCode: BootstrapErrorCode; errorDetail: string }
> {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const riglockHome = options.riglockHome ?? getRigLockHome(env);
  const appDir = getManagedAppDir(riglockHome);
  const backupDir = join(riglockHome, "app.prev");
  const tempBackupDir = join(riglockHome, ".app.prev.tmp");
  const parsed = parseStableSemver(targetVersion);
  if (!parsed) {
    return { ok: false, errorCode: "archive_invalid", errorDetail: `Invalid target version: ${targetVersion}` };
  }
  const ver = parsed.raw;
  const tag = `v${ver}`;
  const ext = platform === "win32" ? "zip" : "tar.gz";
  const archiveName = `riglock-${tag}.${ext}`;
  const archiveUrl = `${GITHUB_RELEASE_DOWNLOAD_BASE}/${tag}/${archiveName}`;
  const sumsUrl = `${GITHUB_RELEASE_DOWNLOAD_BASE}/${tag}/SHA256SUMS.txt`;
  const fetcher = options.fetcher ?? createDefaultFetcher(env);
  const pythonProbeFn = options.pythonProbe ?? ((e, p) => probePython(e, p, true));
  const healthCheckFn = options.healthCheck ?? defaultHealthCheck;
  const renameDirFn = options.renameDir ?? renameWithRetry;
  const removeDirFn = options.removeDir ?? rmDirWithRetry;

  const gitRoot = findEnclosingGitRoot(riglockHome);
  if (gitRoot) {
    return {
      ok: false,
      errorCode: "io_error",
      errorDetail: `Refusing to write managed RigLock files inside a Git working tree (${gitRoot}).`,
    };
  }

  const checkUnmanagedTargets = (): string | null => {
    if (existsSync(appDir) && !isManagedInstall(appDir)) {
      return "Refusing to modify unmarked ~/.riglock/app directory.";
    }
    if (existsSync(backupDir) && !isManagedInstall(backupDir)) {
      return "Refusing to overwrite unmarked ~/.riglock/app.prev directory.";
    }
    if (existsSync(tempBackupDir) && !isManagedInstall(tempBackupDir)) {
      return "Refusing to remove unmarked ~/.riglock/.app.prev.tmp directory.";
    }
    return null;
  };

  const preflightErr = checkUnmanagedTargets();
  if (preflightErr) {
    return { ok: false, errorCode: "io_error", errorDetail: preflightErr };
  }

  const python = await pythonProbeFn(env, platform);
  if (!python) {
    return { ok: false, errorCode: "health_check_failed", errorDetail: "Python 3.10+ is required." };
  }

  const lock = await acquireUpdaterLock(join(riglockHome, "updater.lock"), python, env);
  if (!lock) {
    return { ok: false, errorCode: "io_error", errorDetail: "Another RigLock update is already in progress." };
  }

  const stageRoot = join(riglockHome, `.stage-${randomUUID()}`);
  const lockedErr = checkUnmanagedTargets();
  if (lockedErr) {
    await lock.release();
    return { ok: false, errorCode: "io_error", errorDetail: lockedErr };
  }

  // Re-verify expectedInstalledVersion under updater.lock to prevent concurrent downgrades.
  if (options.expectedInstalledVersion !== undefined) {
    const actualInstalled = existsSync(appDir) ? readInstalledVersion(appDir) : null;
    if (actualInstalled !== options.expectedInstalledVersion) {
      await lock.release();
      return {
        ok: false,
        skipped: true,
        errorCode: "io_error",
        errorDetail: `Installed version changed concurrently (${String(options.expectedInstalledVersion)} -> ${String(actualInstalled)}); skipping auto-sync.`,
      };
    }
  }

  const hadExistingApp = existsSync(appDir);
  const previousVersion = hadExistingApp ? readInstalledVersion(appDir) : null;

  try {
    mkdirSync(stageRoot, { recursive: true });
    let archiveBytes: Buffer;
    let sumsBytes: Buffer;
    try {
      archiveBytes = await fetcher(archiveUrl, REQUEST_TIMEOUT_MS, MAX_UNCOMPRESSED_BYTES);
      sumsBytes = await fetcher(sumsUrl, REQUEST_TIMEOUT_MS, MAX_TEXT_BYTES);
    } catch (err) {
      let usingProxy = false;
      try {
        usingProxy = Boolean(pickProxyUrl(new URL(archiveUrl), env));
      } catch {
        usingProxy = true;
      }
      return {
        ok: false,
        errorCode: classifyNetworkError(err, usingProxy),
        errorDetail: sanitizeText(err instanceof Error ? err.message : String(err), 300),
      };
    }

    const expectedSha = parseSha256Sums(sumsBytes.toString("utf8"), archiveName);
    if (!expectedSha) {
      return {
        ok: false,
        errorCode: "checksum_mismatch",
        errorDetail: `SHA256SUMS.txt missing valid SHA-256 entry for ${archiveName}.`,
      };
    }
    if (!verifySha256ConstantTime(archiveBytes, expectedSha)) {
      return {
        ok: false,
        errorCode: "checksum_mismatch",
        errorDetail: `SHA-256 verification failed for ${archiveName}.`,
      };
    }

    let payloadDir: string;
    try {
      payloadDir = extractArchiveSafe(archiveBytes, archiveName, join(stageRoot, "extract"));
    } catch (err) {
      return {
        ok: false,
        errorCode: "archive_invalid",
        errorDetail: sanitizeText(err instanceof Error ? err.message : String(err), 300),
      };
    }

    if (!isValidRigLockAppDir(payloadDir)) {
      return {
        ok: false,
        errorCode: "archive_invalid",
        errorDetail: "Verified archive is missing riglock/__init__.py or riglock/__main__.py.",
      };
    }

    writeFileSync(join(payloadDir, MANAGED_MARKER), MANAGED_MARKER_VALUE, "utf8");

    // Re-check managed markers immediately before swap to close TOCTOU window during download.
    const preSwapErr = checkUnmanagedTargets();
    if (preSwapErr) {
      return { ok: false, errorCode: "io_error", errorDetail: preSwapErr };
    }
    const appExistsNow = existsSync(appDir);
    if (appExistsNow !== hadExistingApp) {
      return {
        ok: false,
        errorCode: "io_error",
        errorDetail: "Target ~/.riglock/app state changed during download; aborting swap.",
      };
    }

    const runHealthCheckSafe = (
      dir: string,
      expectedVer: string,
    ): Promise<HealthCheckerResult> => runHealthCheckWithCatch(healthCheckFn, python, dir, expectedVer, env);

    const recovery = await recoverPendingTempBackup(
      riglockHome,
      appDir,
      tempBackupDir,
      python,
      healthCheckFn,
      env,
      "install",
      undefined,
      removeDirFn,
    );
    if (recovery.error) {
      return { ok: false, errorCode: "io_error", errorDetail: recovery.error };
    }

    const activeAppExists = existsSync(appDir);
    const activePreviousVersion = activeAppExists ? readInstalledVersion(appDir) : previousVersion;

    // Re-check active version after recovery so recovering a newer/equal backup never gets downgraded.
    if (recovery.restored && activePreviousVersion) {
      const recoveredParsed = parseStableSemver(activePreviousVersion);
      if (recoveredParsed && compareSemver(recoveredParsed, parsed) >= 0) {
        return {
          ok: true,
          skipped: true,
          version: activePreviousVersion,
          appDir,
          sha256: "",
        };
      }
    }
    if (options.expectedInstalledVersion !== undefined) {
      const recoveredInstalled = activeAppExists ? readInstalledVersion(appDir) : null;
      const recoveredParsed = recoveredInstalled ? parseStableSemver(recoveredInstalled) : null;
      if (
        recoveredInstalled !== options.expectedInstalledVersion ||
        (recoveredParsed !== null && compareSemver(recoveredParsed, parsed) >= 0)
      ) {
        return {
          ok: false,
          skipped: true,
          errorCode: "io_error",
          errorDetail: `Installed version after recovery (${String(recoveredInstalled)}) prevents installing v${ver} (expected ${String(options.expectedInstalledVersion)}); skipping.`,
        };
      }
    }

    // Rotate existing app.prev out atomically OUTSIDE stageRoot BEFORE touching app,
    // so a locked app.prev aborts cleanly before moving app AND finally stage cleanup
    // never deletes app.prev during an incomplete rollback.
    const oldBackupTrash = join(riglockHome, `.app.prev.old-${randomUUID()}`);
    let movedOldBackupToTrash = false;
    let newInstallCommitted = false;
    if (activeAppExists && existsSync(backupDir)) {
      if (!isManagedInstall(backupDir)) {
        return {
          ok: false,
          errorCode: "io_error",
          errorDetail: "Refusing to overwrite unmarked ~/.riglock/app.prev directory.",
        };
      }
      try {
        await renameWithRetry(backupDir, oldBackupTrash);
        movedOldBackupToTrash = true;
      } catch (err) {
        return {
          ok: false,
          errorCode: "io_error",
          errorDetail: `Failed to rotate existing app.prev: ${sanitizeText(err instanceof Error ? err.message : String(err), 240)}`,
        };
      }
    }

    const restoreOldBackupIfMoved = async (): Promise<void> => {
      if (movedOldBackupToTrash && !existsSync(backupDir) && existsSync(oldBackupTrash)) {
        try {
          await renameWithRetry(oldBackupTrash, backupDir);
          movedOldBackupToTrash = false;
        } catch {
          // best effort restore of prior backup
        }
      }
    };

    const cleanupOldBackupTrash = (): void => {
      if (newInstallCommitted && movedOldBackupToTrash && existsSync(oldBackupTrash)) {
        try {
          rmSync(oldBackupTrash, { recursive: true, force: true });
          movedOldBackupToTrash = false;
        } catch {
          // best effort cleanup; never block lock release
        }
      }
    };

    let displacedPath: string | null = null;
    let placedNewApp = false;

    const rollbackFromDisplaced = async (): Promise<{ restored: boolean; valid: boolean }> => {
      let removeFailed = false;
      let discardPath: string | null = null;
      if (placedNewApp && existsSync(appDir)) {
        if (!isManagedInstall(appDir)) {
          removeFailed = true;
        } else {
          const candidateDiscard = join(riglockHome, `.app.discard.${randomUUID()}`);
          try {
            await renameDirFn(appDir, candidateDiscard);
            if (!isManagedInstall(candidateDiscard)) {
              try {
                if (!existsSync(appDir)) {
                  await renameWithRetry(candidateDiscard, appDir);
                }
              } catch {
                // best effort restore of unmarked directory
              }
              removeFailed = true;
            } else {
              discardPath = candidateDiscard;
              placedNewApp = false;
            }
          } catch {
            removeFailed = true;
          }
        }
      }
      const cleanupDiscard = async (): Promise<void> => {
        if (discardPath && existsSync(discardPath)) {
          try {
            await removeDirFn(discardPath);
          } catch {
            // Best-effort cleanup outside managed paths; never block rollback or leave unmarked app.
          }
        }
      };
      if (!removeFailed && displacedPath && existsSync(displacedPath)) {
        try {
          await renameWithRetry(displacedPath, appDir);
          displacedPath = null;
          await restoreOldBackupIfMoved();
          await cleanupDiscard();
          const rbCheck =
            isValidRigLockAppDir(appDir)
              ? await runHealthCheckSafe(appDir, readInstalledVersion(appDir) ?? "")
              : { ok: false, output: "", error: "Missing CLI entrypoints after rollback." };
          return { restored: true, valid: rbCheck.ok };
        } catch {
          await restoreOldBackupIfMoved();
          await cleanupDiscard();
          return { restored: false, valid: false };
        }
      }
      await restoreOldBackupIfMoved();
      await cleanupDiscard();
      if (removeFailed) {
        return { restored: false, valid: false };
      }
      return { restored: !activeAppExists, valid: !activeAppExists || isValidRigLockAppDir(appDir) };
    };

    try {
      try {
        if (activeAppExists) {
          await renameWithRetry(appDir, tempBackupDir);
          displacedPath = tempBackupDir;
          // Post-move TOCTOU check: confirm the moved directory still carries our managed marker.
          if (!isManagedInstall(displacedPath)) {
            await rollbackFromDisplaced();
            return {
              ok: false,
              errorCode: "io_error",
              errorDetail: "Managed marker disappeared from ~/.riglock/app during swap; restored original directory.",
            };
          }
        }
        await renameWithRetry(payloadDir, appDir);
        placedNewApp = true;
      } catch (err) {
        await rollbackFromDisplaced();
        return {
          ok: false,
          errorCode: "io_error",
          errorDetail: `Atomic directory swap failed: ${sanitizeText(err instanceof Error ? err.message : String(err), 240)}`,
        };
      }

      // Post-install health check; rollback strictly from displacedPath (never app.prev) on failure OR rejection.
      const health = await runHealthCheckSafe(appDir, ver);
      if (!health.ok) {
        const rb = await rollbackFromDisplaced();
        const suffix =
          !activeAppExists
            ? rb.restored
              ? "removed failed install"
              : "rollback incomplete; failed install could not be removed"
            : rb.restored && rb.valid
              ? "rolled back"
              : `rollback incomplete; backup retained at ${displacedPath ?? backupDir}`;
        return {
          ok: false,
          errorCode: "health_check_failed",
          errorDetail: `Post-install health check failed (${suffix}): ${sanitizeText(health.error ?? health.output, 240)}`,
        };
      }

      // Rotate the verified displaced app into app.prev only after the new install passes health check.
      if (displacedPath && existsSync(displacedPath)) {
        if (existsSync(backupDir)) {
          if (!isManagedInstall(backupDir)) {
            return {
              ok: false,
              errorCode: "io_error",
              errorDetail: "Unmarked app.prev appeared after swap; previous managed install retained at .app.prev.tmp.",
            };
          }
          const postOldTrash = join(riglockHome, `.app.prev.old-${randomUUID()}`);
          try {
            await renameWithRetry(backupDir, postOldTrash);
          } catch (err) {
            return {
              ok: false,
              errorCode: "io_error",
              errorDetail: `New install passed health check, but failed to rotate app.prev (previous install retained at .app.prev.tmp): ${sanitizeText(err instanceof Error ? err.message : String(err), 240)}`,
            };
          }
          try {
            await renameWithRetry(displacedPath, backupDir);
            displacedPath = backupDir;
            try {
              rmSync(postOldTrash, { recursive: true, force: true });
            } catch {
              // best effort cleanup of replaced old backup
            }
          } catch (err) {
            try {
              await renameWithRetry(postOldTrash, backupDir);
            } catch {
              // best effort restore
            }
            return {
              ok: false,
              errorCode: "io_error",
              errorDetail: `New install passed health check, but failed to move previous install to app.prev (retained at .app.prev.tmp): ${sanitizeText(err instanceof Error ? err.message : String(err), 240)}`,
            };
          }
        } else {
          try {
            await renameWithRetry(displacedPath, backupDir);
            displacedPath = backupDir;
          } catch (err) {
            return {
              ok: false,
              errorCode: "io_error",
              errorDetail: `New install passed health check, but failed to move previous install to app.prev (retained at .app.prev.tmp): ${sanitizeText(err instanceof Error ? err.message : String(err), 240)}`,
            };
          }
        }
      }

      newInstallCommitted = true;

      // Persist shared updater journal
      const journalPath = join(riglockHome, "updater_journal.json");
      const journal = readJsonSafe(journalPath);
      const nowSec = (options.nowMs ?? Date.now()) / 1000;
      journal.previous_version = activePreviousVersion ?? ver;
      journal.installed_version = ver;
      journal.last_auto_update_at = nowSec;
      journal.rollback_available = isDir(backupDir);
      journal.rollback_dir = backupDir;
      journal.last_result = "upgraded";
      journal.failed_notice = null;
      try {
        await writeJsonAtomic(journalPath, journal);
      } catch {
        // non-fatal journal write
      }

      return { ok: true, version: ver, appDir, sha256: expectedSha };
    } finally {
      cleanupOldBackupTrash();
    }
  } finally {
    try {
      rmSync(stageRoot, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup; never mask structured errors or skip lock release.
    } finally {
      await lock.release();
    }
  }
}

export interface ReleaseDiscoveryResult {
  readonly selection: ReleaseSelection | null;
  readonly errorCode: BootstrapErrorCode | null;
  readonly errorDetail: string | null;
}

export async function fetchRemoteReleaseSelectionDetailed(
  currentVersion: string,
  options: { env?: NodeJS.ProcessEnv; fetcher?: HttpFetcher } = {},
): Promise<ReleaseDiscoveryResult> {
  const env = options.env ?? process.env;
  const fetcher = options.fetcher ?? createDefaultFetcher(env);
  try {
    const body = await fetcher(GITHUB_RELEASES_API, CHECK_TIMEOUT_MS, MAX_TEXT_BYTES);
    const parsed = JSON.parse(body.toString("utf8")) as unknown;
    return {
      selection: selectReleaseVersions(parsed, currentVersion),
      errorCode: null,
      errorDetail: null,
    };
  } catch (err) {
    let usingProxy = false;
    try {
      usingProxy = Boolean(pickProxyUrl(new URL(GITHUB_RELEASES_API), env));
    } catch {
      usingProxy = true;
    }
    return {
      selection: null,
      errorCode: classifyNetworkError(err, usingProxy),
      errorDetail: sanitizeText(err instanceof Error ? err.message : String(err), 240),
    };
  }
}

export async function fetchRemoteReleaseSelection(
  currentVersion: string,
  options: { env?: NodeJS.ProcessEnv; fetcher?: HttpFetcher } = {},
): Promise<ReleaseSelection | null> {
  return (await fetchRemoteReleaseSelectionDetailed(currentVersion, options)).selection;
}

export function hasRigLockOnPath(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): boolean {
  const pathVal = Object.entries(env).find(([k]) => k.toUpperCase() === "PATH")?.[1] ?? "";
  const sepChar = platform === "win32" ? ";" : ":";
  const dirs = pathVal
    .split(sepChar)
    .map((d) => d.trim().replace(/^"(.*)"$/, "$1"))
    .filter((d) => d.length > 0 && isAbsolute(d));
  for (const dir of dirs) {
    if (platform === "win32") {
      if (isFile(join(dir, "riglock.exe"))) return true;
      const cmd = join(dir, "riglock.cmd");
      if (isFile(cmd) && resolveJsFromShim(cmd)) return true;
    } else if (isExecFile(join(dir, "riglock"), platform)) {
      return true;
    }
  }
  return false;
}

export function makeBootstrapState(partial: Partial<BootstrapState> & Pick<BootstrapState, "phase">): BootstrapState {
  return {
    version: null,
    message: null,
    errorCode: null,
    errorDetail: null,
    pythonCommandHint: null,
    installSource: "none",
    upgradeOffer: null,
    ...partial,
  };
}

export async function ensureRigLockReady(options: BootstrapOptions = {}): Promise<BootstrapState> {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const riglockHome = options.riglockHome ?? getRigLockHome(env);
  const managedDir = getManagedAppDir(riglockHome);
  const notify = (s: BootstrapState): BootstrapState => {
    options.onProgress?.(s);
    return s;
  };

  // Priority 1: RIGLOCK_APP_DIR env override (must be absolute trusted path)
  const envAppDir = (env.RIGLOCK_APP_DIR ?? "").trim();
  if (envAppDir && isAbsolute(envAppDir) && isValidRigLockAppDir(envAppDir)) {
    const py = await (options.pythonProbe ?? ((e, p) => probePython(e, p, !options.force)))(env, platform);
    if (!py) {
      return notify(
        makeBootstrapState({
          phase: "python_missing",
          installSource: "env",
          pythonCommandHint: getPythonInstallHint(platform),
          message: "Python 3.10+ is required to run RigLock.",
        }),
      );
    }
    return notify(
      makeBootstrapState({
        phase: "ready",
        installSource: "env",
        version: readInstalledVersion(envAppDir),
        message: "Ready (RIGLOCK_APP_DIR)",
      }),
    );
  }

  // Priority 2a: Offline startup recovery for pending .app.prev.tmp before validity / PATH / opt-out checks
  const pendingTmpBackup = join(riglockHome, ".app.prev.tmp");
  let probedManagedPython: PythonInvocation | null | undefined;
  if (existsSync(pendingTmpBackup) && !findEnclosingGitRoot(riglockHome)) {
    const py = await (options.pythonProbe ?? ((e, p) => probePython(e, p, !options.force)))(env, platform);
    probedManagedPython = py;
    if (!py) {
      return notify(
        makeBootstrapState({
          phase: "python_missing",
          installSource:
            isValidRigLockAppDir(managedDir) || isManagedInstall(pendingTmpBackup) ? "managed" : "none",
          pythonCommandHint: getPythonInstallHint(platform),
          message: "Python 3.10+ is required to run RigLock.",
        }),
      );
    }
    const lock = await acquireUpdaterLock(join(riglockHome, "updater.lock"), py, env);
    if (!lock) {
      return notify(
        makeBootstrapState({
          phase: "error",
          installSource: isValidRigLockAppDir(managedDir) ? "managed" : "none",
          errorCode: "io_error",
          errorDetail: "Another RigLock update is already in progress while recovering .app.prev.tmp.",
          message: "Recovery pending (lock busy).",
        }),
      );
    }
    let recovery: RecoveryResult = { error: null, restored: false };
    try {
      recovery = await recoverPendingTempBackup(
        riglockHome,
        managedDir,
        pendingTmpBackup,
        py,
        options.healthCheck ?? defaultHealthCheck,
        env,
        "startup",
        options.nowMs,
        options.removeDir ?? rmDirWithRetry,
      );
    } finally {
      await lock.release();
    }
    if (recovery.error) {
      return notify(
        makeBootstrapState({
          phase: "error",
          installSource: isValidRigLockAppDir(managedDir) ? "managed" : "none",
          errorCode: "io_error",
          errorDetail: recovery.error,
          message: "Pending recovery failed.",
        }),
      );
    }
  }

  // Priority 2b: Managed ~/.riglock/app (fast-path when no pending .app.prev.tmp recovery exists)
  if (isValidRigLockAppDir(managedDir)) {
    const py =
      probedManagedPython !== undefined
        ? probedManagedPython
        : await (options.pythonProbe ?? ((e, p) => probePython(e, p, !options.force)))(env, platform);
    if (!py) {
      return notify(
        makeBootstrapState({
          phase: "python_missing",
          installSource: "managed",
          pythonCommandHint: getPythonInstallHint(platform),
          message: "Python 3.10+ is required to run RigLock.",
        }),
      );
    }
    return notify(
      makeBootstrapState({
        phase: "ready",
        installSource: "managed",
        version: readInstalledVersion(managedDir),
        message: "Ready",
      }),
    );
  }

  // Priority 3: Existing riglock on PATH (never overwrite external install)
  if (hasRigLockOnPath(env, platform)) {
    return notify(
      makeBootstrapState({
        phase: "ready",
        installSource: "path",
        message: "Ready (PATH)",
      }),
    );
  }

  // Priority 4: Auto-bootstrap (unless opted out, CI/no-update-check, or target inside a Git working tree)
  if (!options.force && (isAutoBootstrapBlocked(env) || isAutoUpdateBlocked(env))) {
    return notify(
      makeBootstrapState({
        phase: "disabled",
        installSource: "none",
        message: isAutoBootstrapBlocked(env)
          ? "Auto-bootstrap disabled by RIGLOCK_NO_AUTO_BOOTSTRAP=1."
          : "Auto-bootstrap disabled by CI / RIGLOCK_NO_UPDATE_CHECK / RIGLOCK_NO_AUTO_UPDATE.",
      }),
    );
  }

  const gitRoot = findEnclosingGitRoot(riglockHome);
  if (gitRoot) {
    return notify(
      makeBootstrapState({
        phase: "disabled",
        installSource: "none",
        errorCode: "io_error",
        errorDetail: `Refusing to write managed RigLock files inside a Git working tree (${gitRoot}).`,
        message: "Auto-bootstrap disabled inside Git working tree.",
      }),
    );
  }

  if (existsSync(managedDir) && !isManagedInstall(managedDir)) {
    return notify(
      makeBootstrapState({
        phase: "error",
        installSource: "none",
        errorCode: "io_error",
        errorDetail: "Refusing to modify unmarked ~/.riglock/app directory.",
        message: "Unmarked ~/.riglock/app exists; refusing to overwrite.",
      }),
    );
  }

  const py = await (options.pythonProbe ?? ((e, p) => probePython(e, p, !options.force)))(env, platform);
  if (!py) {
    return notify(
      makeBootstrapState({
        phase: "python_missing",
        installSource: "none",
        pythonCommandHint: getPythonInstallHint(platform),
        message: "Python 3.10+ is required to run RigLock.",
      }),
    );
  }

  const bootState = readJsonSafe(join(riglockHome, "update_state.json"));
  const pinnedVersion = bootState.pinned_version;
  let targetVersion = options.targetVersion ?? null;
  let discoveryError: { code: BootstrapErrorCode; detail: string } | null = null;
  if (!targetVersion) {
    const discovered = await fetchRemoteReleaseSelectionDetailed("0.0.0", { env, fetcher: options.fetcher });
    if (discovered.selection?.latestStable) {
      targetVersion = discovered.selection.latestStable;
    } else {
      if (discovered.errorCode && discovered.errorCode === "proxy_error") {
        return notify(
          makeBootstrapState({
            phase: "error",
            installSource: "none",
            errorCode: discovered.errorCode,
            errorDetail: discovered.errorDetail,
            message: `Bootstrap failed (${discovered.errorCode}).`,
          }),
        );
      }
      if (discovered.errorCode && discovered.errorDetail) {
        discoveryError = { code: discovered.errorCode, detail: discovered.errorDetail };
      }
      targetVersion = RELEASE_VERSION;
    }
  }

  if (isPinnedBlocking(targetVersion, pinnedVersion)) {
    return notify(
      makeBootstrapState({
        phase: "disabled",
        version: targetVersion,
        installSource: "none",
        errorDetail: discoveryError
          ? `Blocked by pinned_version (${String(pinnedVersion)}); discovery note: ${discoveryError.detail}`
          : `Blocked by pinned_version (${String(pinnedVersion)}).`,
        message: `Install blocked by pinned_version (${String(pinnedVersion)}).`,
      }),
    );
  }

  notify(
    makeBootstrapState({
      phase: "installing",
      version: targetVersion,
      installSource: "none",
      message: `Installing v${targetVersion}...`,
    }),
  );

  const result = await installCoreArchive(targetVersion, {
    ...options,
    env,
    platform,
    riglockHome,
    pythonProbe: async () => py,
  });

  if (!result.ok) {
    return notify(
      makeBootstrapState({
        phase: "error",
        version: targetVersion,
        installSource: "none",
        errorCode: result.errorCode,
        errorDetail: result.errorDetail,
        message: `Bootstrap failed (${result.errorCode}).`,
      }),
    );
  }

  return notify(
    makeBootstrapState({
      phase: "ready",
      version: result.version,
      installSource: "managed",
      message: "Ready",
    }),
  );
}

export interface CoreSyncResult {
  readonly action: "skipped" | "up_to_date" | "upgraded" | "offer" | "error";
  readonly currentVersion: string | null;
  readonly targetVersion: string | null;
  readonly upgradeOffer: CoreUpgradeOffer | null;
  readonly errorCode: BootstrapErrorCode | null;
  readonly errorDetail: string | null;
}

export async function runCoreAutoSync(options: BootstrapOptions = {}): Promise<CoreSyncResult> {
  const env = options.env ?? process.env;
  const mode: AutoUpdateMode = options.autoUpdateMode ?? "patch";
  const riglockHome = options.riglockHome ?? getRigLockHome(env);
  const managedDir = getManagedAppDir(riglockHome);
  const nowMs = options.nowMs ?? Date.now();
  const nowSec = nowMs / 1000;

  if (mode === "off" || isAutoUpdateBlocked(env)) {
    return {
      action: "skipped",
      currentVersion: null,
      targetVersion: null,
      upgradeOffer: null,
      errorCode: null,
      errorDetail: null,
    };
  }

  if (findEnclosingGitRoot(riglockHome)) {
    return {
      action: "skipped",
      currentVersion: null,
      targetVersion: null,
      upgradeOffer: null,
      errorCode: null,
      errorDetail: null,
    };
  }

  if (!isValidRigLockAppDir(managedDir) || !isManagedInstall(managedDir)) {
    return {
      action: "skipped",
      currentVersion: null,
      targetVersion: null,
      upgradeOffer: null,
      errorCode: null,
      errorDetail: null,
    };
  }

  const currentVersion = readInstalledVersion(managedDir);
  if (!currentVersion) {
    return {
      action: "skipped",
      currentVersion: null,
      targetVersion: null,
      upgradeOffer: null,
      errorCode: null,
      errorDetail: null,
    };
  }

  const statePath = join(riglockHome, "update_state.json");
  const state = readJsonSafe(statePath);
  if (state.update_check === false) {
    return {
      action: "skipped",
      currentVersion,
      targetVersion: null,
      upgradeOffer: null,
      errorCode: null,
      errorDetail: null,
    };
  }
  const lastCheckedSec = typeof state.last_checked_at === "number" ? state.last_checked_at : null;
  const cachedLatest = typeof state.latest_version === "string" ? state.latest_version : null;
  const cachedPatch = typeof state.latest_patch_version === "string" ? state.latest_patch_version : null;
  const cacheFresh =
    !options.force &&
    lastCheckedSec !== null &&
    nowSec >= lastCheckedSec &&
    (nowSec - lastCheckedSec) * 1000 < CACHE_TTL_MS;

  let selection: ReleaseSelection | null;
  let effectiveState = state;
  if (cacheFresh && (cachedLatest || cachedPatch)) {
    selection = {
      latestStable: cachedLatest,
      latestPatch: cachedPatch && isSameMinorPatchBump(currentVersion, cachedPatch) ? cachedPatch : null,
    };
  } else {
    const discovered = await fetchRemoteReleaseSelectionDetailed(currentVersion, { env, fetcher: options.fetcher });
    selection = discovered.selection;
    if (!selection) {
      return {
        action: "error",
        currentVersion,
        targetVersion: null,
        upgradeOffer: null,
        errorCode: discovered.errorCode ?? "offline",
        errorDetail: discovered.errorDetail ?? "Failed to check GitHub Releases.",
      };
    }
    // Re-read fresh update_state.json AFTER network I/O so concurrent edits (e.g. pinned_version) are preserved.
    effectiveState = readJsonSafe(statePath);
    const nextState: Record<string, unknown> = {
      ...effectiveState,
      last_checked_at: nowSec,
      latest_version: selection.latestStable ?? selection.latestPatch ?? currentVersion,
      latest_patch_version: selection.latestPatch,
      source: "github",
    };
    try {
      await writeJsonAtomic(statePath, nextState);
    } catch {
      // non-fatal cache write
    }
  }

  if (effectiveState.update_check === false) {
    return {
      action: "skipped",
      currentVersion,
      targetVersion: null,
      upgradeOffer: null,
      errorCode: null,
      errorDetail: null,
    };
  }

  const freshInstalled = readInstalledVersion(managedDir);
  if (!freshInstalled || freshInstalled !== currentVersion) {
    return {
      action: "skipped",
      currentVersion: freshInstalled ?? currentVersion,
      targetVersion: null,
      upgradeOffer: null,
      errorCode: null,
      errorDetail: null,
    };
  }
  const freshPinned = effectiveState.pinned_version;

  const curParsed = parseStableSemver(freshInstalled);
  const stableParsed = selection.latestStable ? parseStableSemver(selection.latestStable) : null;
  const patchParsed = selection.latestPatch ? parseStableSemver(selection.latestPatch) : null;

  const hasNewerStable = Boolean(curParsed && stableParsed && compareSemver(stableParsed, curParsed) > 0);
  const hasNewerPatch = Boolean(curParsed && patchParsed && isSameMinorPatchBump(freshInstalled, patchParsed.raw));

  if (!hasNewerStable && !hasNewerPatch) {
    return {
      action: "up_to_date",
      currentVersion: freshInstalled,
      targetVersion: null,
      upgradeOffer: null,
      errorCode: null,
      errorDetail: null,
    };
  }

  if (mode === "all") {
    const target = selection.latestStable;
    if (!target || !hasNewerStable || isPinnedBlocking(target, freshPinned)) {
      return {
        action: "skipped",
        currentVersion: freshInstalled,
        targetVersion: target,
        upgradeOffer: null,
        errorCode: null,
        errorDetail: null,
      };
    }
    const res = await installCoreArchive(target, {
      ...options,
      env,
      riglockHome,
      expectedInstalledVersion: freshInstalled,
    });
    if (res.skipped) {
      return {
        action: "skipped",
        currentVersion: res.ok ? res.version : (readInstalledVersion(managedDir) ?? freshInstalled),
        targetVersion: target,
        upgradeOffer: null,
        errorCode: null,
        errorDetail: null,
      };
    }
    if (!res.ok) {
      return {
        action: "error",
        currentVersion: freshInstalled,
        targetVersion: target,
        upgradeOffer: null,
        errorCode: res.errorCode,
        errorDetail: res.errorDetail,
      };
    }
    return {
      action: "upgraded",
      currentVersion: freshInstalled,
      targetVersion: res.version,
      upgradeOffer: null,
      errorCode: null,
      errorDetail: null,
    };
  }

  // mode === "patch" (default): silent same-minor patch + 1-click offer for cross-minor/major
  const offer: CoreUpgradeOffer | null =
    hasNewerStable &&
    selection.latestStable &&
    !isSameMinorPatchBump(freshInstalled, selection.latestStable) &&
    !isPinnedBlocking(selection.latestStable, freshPinned)
      ? { currentVersion: freshInstalled, targetVersion: selection.latestStable }
      : null;

  if (hasNewerPatch && selection.latestPatch && !isPinnedBlocking(selection.latestPatch, freshPinned)) {
    const res = await installCoreArchive(selection.latestPatch, {
      ...options,
      env,
      riglockHome,
      expectedInstalledVersion: freshInstalled,
    });
    if (res.skipped) {
      return {
        action: "skipped",
        currentVersion: res.ok ? res.version : (readInstalledVersion(managedDir) ?? freshInstalled),
        targetVersion: selection.latestPatch,
        upgradeOffer: null,
        errorCode: null,
        errorDetail: null,
      };
    }
    if (!res.ok) {
      return {
        action: "error",
        currentVersion: freshInstalled,
        targetVersion: selection.latestPatch,
        upgradeOffer: offer,
        errorCode: res.errorCode,
        errorDetail: res.errorDetail,
      };
    }
    const updatedOffer: CoreUpgradeOffer | null = offer
      ? { currentVersion: res.version, targetVersion: offer.targetVersion }
      : null;
    return {
      action: "upgraded",
      currentVersion: freshInstalled,
      targetVersion: res.version,
      upgradeOffer: updatedOffer,
      errorCode: null,
      errorDetail: null,
    };
  }

  if (offer) {
    return {
      action: "offer",
      currentVersion: freshInstalled,
      targetVersion: offer.targetVersion,
      upgradeOffer: offer,
      errorCode: null,
      errorDetail: null,
    };
  }

  return {
    action: "up_to_date",
    currentVersion: freshInstalled,
    targetVersion: null,
    upgradeOffer: null,
    errorCode: null,
    errorDetail: null,
  };
}
