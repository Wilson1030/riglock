import { spawnSync } from "node:child_process";
import { delimiter, dirname, isAbsolute, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
export const PACKAGE_ROOT = resolve(__dirname, "..");

interface PythonCandidate {
  cmd: string;
  prefixArgs: string[];
}

const CANDIDATES: PythonCandidate[] =
  process.platform === "win32"
    ? [
        { cmd: "python", prefixArgs: [] },
        { cmd: "python3", prefixArgs: [] },
        { cmd: "py", prefixArgs: ["-3"] },
      ]
    : [
        { cmd: "python3", prefixArgs: [] },
        { cmd: "python", prefixArgs: [] },
      ];

let cachedPython: PythonCandidate | null = null;

const SAFE_ENV_KEYS = new Set([
  "PATH", "HOME", "USERPROFILE", "SYSTEMROOT", "SYSTEMDRIVE", "WINDIR",
  "COMSPEC", "PATHEXT", "TEMP", "TMP", "TMPDIR", "LANG", "PYTHONPATH",
  "PYTHONUTF8", "PYTHONIOENCODING", "PYTHONDONTWRITEBYTECODE", "VIRTUAL_ENV", "NODE_PATH",
  "APPDATA", "LOCALAPPDATA", "PROGRAMDATA", "PROGRAMFILES",
  "PROGRAMFILES(X86)", "COMMONPROGRAMFILES", "NUMBER_OF_PROCESSORS",
  "PROCESSOR_ARCHITECTURE", "TERM", "COLORTERM", "USER", "USERNAME",
  "LOGNAME", "SHELL", "PWD", "SHLVL",
  "GIT_AUTHOR_NAME", "GIT_AUTHOR_EMAIL", "GIT_COMMITTER_NAME", "GIT_COMMITTER_EMAIL",
  "GIT_TERMINAL_PROMPT",  // CHANGED
  "RIGLOCK_HOME", "RIGLOCK_WORKTREE_ROOT", "RIGLOCK_TASK_STATE_ROOT", "PED_TASK_STATE_ROOT",
  "RIGLOCK_HMAC_KEY_FILE", "PED_HMAC_KEY_FILE",
  "RIGLOCK_NO_UPDATE_CHECK", "RIGLOCK_NO_UPDATE", "RIGLOCK_NO_AUTO_UPDATE",
  "RIGLOCK_DISABLE_AUTO_UPDATE", "RIGLOCK_ORCA_PROVENANCE", "RIGLOCK_TELEMETRY",
  "ORCA_CLI_COMMAND", "XDG_CACHE_HOME", "XDG_CONFIG_HOME", "NO_COLOR", "CI",
]);
const SAFE_ENV_PREFIXES = ["LC_"];
const SECRET_ENV_SUFFIXES = [
  "_KEY", "_TOKEN", "_SECRET", "_PASSWORD", "_PASSWD",
  "_CREDENTIAL", "_CREDENTIALS",
];
const SECRET_ENV_PREFIXES = [
  "AWS_", "OPENAI_", "ANTHROPIC_", "GEMINI_", "DEEPSEEK_", "XAI_", "GROK_",
  "AZURE_OPENAI_", "GOOGLE_API_", "RIGLOCK_HMAC_", "HF_TOKEN",
  "GITHUB_TOKEN", "GH_TOKEN", "NPM_TOKEN", "GIT_ASKPASS",
  "GIT_CONFIG_", "GIT_HTTP_EXTRAHEADER", "GIT_SSH_", "GIT_EXEC_PATH",
  "GIT_EXTERNAL_DIFF",
];

const HMAC_KEY_FILE_ENV_KEYS = new Set(["RIGLOCK_HMAC_KEY_FILE", "PED_HMAC_KEY_FILE"]);
const DETECT_API_KEY_NAMES = [
  "ANTHROPIC_API_KEY",
  "OPENAI_API_KEY",
  "GEMINI_API_KEY",
  "XAI_API_KEY",
  "DEEPSEEK_API_KEY",
  "OPENROUTER_API_KEY",
] as const;

function isSecretEnvName(name: string): boolean {
  const upper = name.toUpperCase();
  if (HMAC_KEY_FILE_ENV_KEYS.has(upper)) {
    return false;
  }
  if (upper === "GITHUB_TOKEN" || upper === "GH_TOKEN" || upper === "NPM_TOKEN") {
    return true;
  }
  if (SECRET_ENV_PREFIXES.some((prefix) => upper.startsWith(prefix))) {
    return true;
  }
  if (SECRET_ENV_SUFFIXES.some((suffix) => upper.endsWith(suffix))) {
    return true;
  }
  return false;
}

function collectDetectedApiKeyNames(source: NodeJS.ProcessEnv): string[] {
  if (process.platform === "win32") {
    const presentUpper = new Set(
      Object.entries(source)
        .filter(([, value]) => value !== undefined)
        .map(([key]) => key.toUpperCase())
    );
    return DETECT_API_KEY_NAMES.filter((name) => presentUpper.has(name));
  }
  return DETECT_API_KEY_NAMES.filter(
    (name) => Object.prototype.hasOwnProperty.call(source, name) && source[name] !== undefined
  );
}

const TRUSTED_CWD_COMMANDS = new Set(["snapshot", "stats"]);
const RELATIVE_PATH_ENV_KEYS = new Set([
  "RIGLOCK_HOME",
  "RIGLOCK_WORKTREE_ROOT",
  "RIGLOCK_TASK_STATE_ROOT",
  "PED_TASK_STATE_ROOT",
  "RIGLOCK_HMAC_KEY_FILE",
  "PED_HMAC_KEY_FILE",
]);

interface CommandFlagSpec {
  readonly pathFlags: readonly string[];
  readonly otherValueFlags: readonly string[];
  readonly allLongFlags: readonly string[];
  readonly preserveTilde: boolean;
}

const COMMAND_FLAG_SPECS: Record<string, CommandFlagSpec> = {
  snapshot: {
    pathFlags: ["--repo"],
    otherValueFlags: [],
    allLongFlags: ["--repo", "--json", "--details", "--help"],
    preserveTilde: true,
  },
  stats: {
    pathFlags: ["--repo", "--html", "--telemetry", "--log-dir"],
    otherValueFlags: ["--since", "--max-doc-bytes", "--theme"],
    allLongFlags: [
      "--repo", "--html", "--telemetry", "--log-dir",
      "--since", "--max-doc-bytes", "--theme",
      "--no-color", "--json", "--help",
    ],
    // riglock/stats.py does not call expanduser() on CLI path flags.
    preserveTilde: false,
  },
};

// Exact parity with CPython argparse._negative_number_matcher.
const NEGATIVE_NUMBER_RE = /^-\p{Nd}+$|^-\p{Nd}*\.\p{Nd}+$/u;

function isOptionLikeToken(token: string, allLongFlags: readonly string[]): boolean {
  if (!token.startsWith("-") || token === "-") return false;
  if (NEGATIVE_NUMBER_RE.test(token)) return false;
  if (token.includes(" ")) {
    // Match CPython argparse._parse_optional: dash+space tokens are operands unless
    // they match -h (or -h...) or a known long flag / prefix (including --flag=val).
    if (token.startsWith("-h")) return true;
    const eqIdx = token.indexOf("=");
    const candidate = eqIdx !== -1 ? token.slice(0, eqIdx) : token;
    return matchUnambiguousLongFlag(candidate, allLongFlags) !== null;
  }
  return true;
}

function sanitizePythonPath(raw: string | undefined): string {
  const sep = process.platform === "win32" ? ";" : ":";
  const extras = (raw ?? "")
    .split(delimiter)
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0 && isAbsolute(entry) && entry !== PACKAGE_ROOT);
  return [PACKAGE_ROOT, ...extras].join(sep);
}

function matchUnambiguousLongFlag(token: string, allLongFlags: readonly string[]): string | null {
  if (!token.startsWith("--") || token.length < 3) return null;
  if (allLongFlags.includes(token)) return token;
  const matches = allLongFlags.filter((flag) => flag.startsWith(token));
  return matches.length === 1 ? matches[0]! : null;
}

function resolveCallerPath(
  raw: string,
  callerCwd: string,
  { emptyToCwd = false, preserveTilde = true } = {},
): string {
  if (!raw) return emptyToCwd ? callerCwd : raw;
  if (isAbsolute(raw) || (preserveTilde && raw.startsWith("~"))) return raw;
  return resolve(callerCwd, raw);
}

function resolveEnvPathsForTrustedCwd(env: NodeJS.ProcessEnv, callerCwd: string): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = { ...env };
  for (const key of Object.keys(out)) {
    const val = out[key];
    if (val === undefined || !RELATIVE_PATH_ENV_KEYS.has(key.toUpperCase())) continue;
    if (!val || val.startsWith("~") || isAbsolute(val)) continue;
    out[key] = resolve(callerCwd, val);
  }
  return out;
}

function resolveArgsForTrustedCwd(args: string[], callerCwd: string): string[] {
  const spec = COMMAND_FLAG_SPECS[args[0] ?? ""] ?? COMMAND_FLAG_SPECS.snapshot!;
  const pathFlags = new Set(spec.pathFlags);
  const otherValueFlags = new Set(spec.otherValueFlags);
  const out: string[] = args.length > 0 ? [args[0]!] : [];
  let hasRepo = false;
  let hasHelp = false;
  let afterDoubleDash = false;
  for (let i = 1; i < args.length; i += 1) {
    const token = args[i]!;
    if (afterDoubleDash) {
      out.push(token);
      continue;
    }
    if (token === "--") {
      afterDoubleDash = true;
      out.push(token);
      continue;
    }
    if (token === "-h") {
      hasHelp = true;
      out.push(token);
      continue;
    }
    const eqIdx = token.indexOf("=");
    if (eqIdx !== -1) {
      const flagPart = token.slice(0, eqIdx);
      const valPart = token.slice(eqIdx + 1);
      const matched = matchUnambiguousLongFlag(flagPart, spec.allLongFlags);
      if (matched && pathFlags.has(matched)) {
        if (matched === "--repo") hasRepo = true;
        const resolved = resolveCallerPath(valPart, callerCwd, {
          emptyToCwd: matched === "--repo",
          preserveTilde: spec.preserveTilde,
        });
        out.push(`${matched}=${resolved}`);
        continue;
      }
      if (matched === "--help") hasHelp = true;
      out.push(token);
      continue;
    }
    const matched = matchUnambiguousLongFlag(token, spec.allLongFlags);
    if (matched === "--help") {
      hasHelp = true;
      out.push(token);
      continue;
    }
    if (matched && pathFlags.has(matched)) {
      if (matched === "--repo") hasRepo = true;
      const next = i + 1 < args.length ? args[i + 1] : undefined;
      if (next === undefined || isOptionLikeToken(next, spec.allLongFlags)) {
        // Leave missing-value or option-like next token intact for Python argparse to reject.
        out.push(matched);
        continue;
      }
      const resolved = resolveCallerPath(next, callerCwd, {
        emptyToCwd: matched === "--repo",
        preserveTilde: spec.preserveTilde,
      });
      out.push(matched, resolved);
      i += 1;
      continue;
    }
    if (matched && otherValueFlags.has(matched)) {
      out.push(token);
      const next = i + 1 < args.length ? args[i + 1] : undefined;
      if (next !== undefined && !isOptionLikeToken(next, spec.allLongFlags)) {
        out.push(next);
        i += 1;
      }
      continue;
    }
    out.push(token);
  }
  if (!hasRepo && !hasHelp) {
    out.push("--repo", callerCwd);
  }
  return out;
}

export function buildPythonEnv(source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(source)) {
    if (value === undefined) continue;
    const upper = key.toUpperCase();
    if (isSecretEnvName(upper)) continue;
    if (SAFE_ENV_KEYS.has(upper) || SAFE_ENV_PREFIXES.some((prefix) => upper.startsWith(prefix))) {
      env[key] = value;
    }
  }
  delete env.RIGLOCK_DETECTED_API_KEYS;
  delete env.RIGLOCK_NODE_HANDOFF;
  return {
    ...env,
    PYTHONUTF8: "1",
    PYTHONIOENCODING: "utf-8",
    PYTHONDONTWRITEBYTECODE: "1",
    PYTHONSAFEPATH: "1",
    PYTHONPATH: sanitizePythonPath(source.PYTHONPATH),
  };
}

function buildDetectPythonEnv(source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env = buildPythonEnv(source);
  env.RIGLOCK_NODE_HANDOFF = "1";
  const detectedKeys = collectDetectedApiKeyNames(source);
  if (detectedKeys.length > 0) {
    env.RIGLOCK_DETECTED_API_KEYS = detectedKeys.join(",");
  }
  return env;
}

export function findPython(): PythonCandidate {
  if (cachedPython) {
    return cachedPython;
  }
  const probeEnv = Object.fromEntries(
    ["PATH", "PATHEXT", "SystemRoot", "WINDIR", "HOME", "USERPROFILE", "LOCALAPPDATA"]
      .map((name) => [name, process.env[name]])
  );
  for (const cand of CANDIDATES) {
    const res = spawnSync(
      cand.cmd,
      [...cand.prefixArgs, "-B", "-c", "import sys; sys.exit(0 if sys.version_info >= (3, 10) else 1)"],
      { encoding: "utf-8", env: probeEnv, stdio: "ignore" }
    );
    if (res.status === 0) {
      cachedPython = cand;
      return cand;
    }
  }
  throw new Error("Python 3.10+ is required for RigLock core execution but was not found on PATH.");
}

export function runRiglock(args: string[]): { status: number; stdout: string; stderr: string } {
  const py = findPython();
  const cmd = args[0] ?? "";
  const useTrustedCwd = TRUSTED_CWD_COMMANDS.has(cmd);
  const callerCwd = process.cwd();
  const env =
    cmd === "detect"
      ? buildDetectPythonEnv()
      : useTrustedCwd
        ? { ...resolveEnvPathsForTrustedCwd(buildPythonEnv(process.env), callerCwd), PYTHONPATH: PACKAGE_ROOT }
        : buildPythonEnv(process.env);
  const finalArgs = useTrustedCwd ? resolveArgsForTrustedCwd(args, callerCwd) : args;
  const res = spawnSync(py.cmd, [...py.prefixArgs, "-B", "-m", "riglock", ...finalArgs], {
    cwd: useTrustedCwd ? PACKAGE_ROOT : undefined,
    encoding: "utf-8",
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (res.error) throw res.error;
  return { status: res.status ?? 1, stdout: res.stdout ?? "", stderr: res.stderr ?? "" };
}

export function runRiglockInTerminal(args: string[]): number {
  const py = findPython();
  const res = spawnSync(py.cmd, [...py.prefixArgs, "-B", "-m", "riglock", ...args], {
    env: buildPythonEnv(),
    stdio: "inherit",
  });
  if (res.error) throw res.error;
  return res.status ?? 1;
}

export class PythonProcessError extends Error {
  constructor(readonly status: number, readonly stderr: string, message: string) {
    super(message);
  }
}

export function runRiglockJson<T = unknown>(args: string[], allowNonZero = false): { status: number; data: T } {
  const { status: exitCode, stdout, stderr } = runRiglock(args);

  if (exitCode !== 0 && !allowNonZero) {
    throw new PythonProcessError(exitCode, stderr, stdout || `riglock ${args.join(" ")} exited with code ${exitCode}`);
  }
  if (!stdout.trim()) {
    throw new PythonProcessError(exitCode || 1, stderr, `No JSON output from riglock ${args.join(" ")}`);
  }
  return { status: exitCode, data: JSON.parse(stdout) as T };
}
