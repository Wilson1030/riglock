import { spawn } from "node:child_process";
import {
  isRecord,
  parseEnvelopeJson,
  sanitizeText,
  unmeasuredEnvelopeResult,
} from "./envelope.js";
import { buildScrubbedEnv } from "./stateReader.js";
import {
  HOTSPOTS_SCHEMA,
  type ClaimsSnapshot,
  type CommandExecOptions,
  type CommandExecResult,
  type CommandExecutor,
  type FailurePackItem,
  type HotspotItem,
  type HotspotsSnapshot,
  type LandQueueEntry,
  type LandQueueSnapshot,
  type PacksSnapshot,
  type ParsedEnvelopeResult,
  type RigLockStatsSnapshot,
  type ScopeClaimItem,
} from "./types.js";

export const DEFAULT_TIMEOUT_MS = 5000;
export const DEFAULT_MAX_OUTPUT_BYTES = 2 * 1024 * 1024;

export interface CliClientOptions {
  readonly cliCommand?: string;
  readonly cliPrefixArgs?: readonly string[];
  readonly timeoutMs?: number;
  readonly maxOutputBytes?: number;
  readonly env?: NodeJS.ProcessEnv;
  readonly exec?: CommandExecutor;
}

export const defaultCommandExecutor: CommandExecutor = (
  command: string,
  args: readonly string[],
  options: CommandExecOptions,
): Promise<CommandExecResult> =>
  new Promise((resolvePromise) => {
    let stdout = "";
    let stderr = "";
    let outBytes = 0;
    let errBytes = 0;
    let settled = false;
    let timedOut = false;

    const finish = (result: CommandExecResult): void => {
      if (settled) {
        return;
      }
      settled = true;
      if (timer !== undefined) {
        clearTimeout(timer);
      }
      if (options.signal) {
        options.signal.removeEventListener("abort", onAbort);
      }
      resolvePromise(result);
    };

    const child = spawn(command, [...args], {
      cwd: options.cwd,
      env: options.env ?? buildScrubbedEnv(),
      stdio: ["ignore", "pipe", "pipe"],
      shell: false,
      windowsHide: true,
    });

    const killChild = (): void => {
      if (!child.killed) {
        try {
          child.kill("SIGKILL");
        } catch {
          // Process may have exited concurrently.
        }
      }
    };

    const onAbort = (): void => {
      timedOut = true;
      killChild();
    };

    const timer =
      options.timeoutMs > 0
        ? setTimeout(() => {
            timedOut = true;
            killChild();
          }, options.timeoutMs)
        : undefined;

    if (options.signal) {
      if (options.signal.aborted) {
        onAbort();
      } else {
        options.signal.addEventListener("abort", onAbort, { once: true });
      }
    }

    child.stdout?.on("data", (chunk: Buffer) => {
      if (outBytes >= options.maxOutputBytes) {
        return;
      }
      const remaining = options.maxOutputBytes - outBytes;
      const slice = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
      outBytes += slice.length;
      stdout += slice.toString("utf8");
    });

    child.stderr?.on("data", (chunk: Buffer) => {
      if (errBytes >= options.maxOutputBytes) {
        return;
      }
      const remaining = options.maxOutputBytes - errBytes;
      const slice = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
      errBytes += slice.length;
      stderr += slice.toString("utf8");
    });

    child.on("error", (err: Error) => {
      finish({
        stdout,
        stderr,
        exitCode: null,
        timedOut,
        spawnError: err.message,
      });
    });

    child.on("close", (code: number | null) => {
      finish({
        stdout,
        stderr,
        exitCode: code,
        timedOut,
        spawnError: null,
      });
    });
  });

function finiteOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function parseJsonObject(
  result: CommandExecResult,
  label: string,
): { data: Record<string, unknown> | null; error: string | null } {
  if (result.timedOut) {
    return { data: null, error: `${label} timed out.` };
  }
  if (result.spawnError) {
    return { data: null, error: `${label} failed to spawn: ${sanitizeText(result.spawnError)}` };
  }
  const trimmed = result.stdout.trim();
  if (trimmed.length === 0) {
    const stderrNote = result.stderr.trim() ? `: ${sanitizeText(result.stderr)}` : "";
    return { data: null, error: `${label} produced empty output${stderrNote}` };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { data: null, error: `${label} returned malformed JSON: ${msg}` };
  }
  if (!isRecord(parsed)) {
    return { data: null, error: `${label} returned non-object JSON.` };
  }
  return { data: parsed, error: null };
}

export class RigLockCliClient {
  private readonly command: string;
  private readonly prefixArgs: readonly string[];
  private readonly timeoutMs: number;
  private readonly maxOutputBytes: number;
  private readonly env: NodeJS.ProcessEnv;
  private readonly exec: CommandExecutor;

  constructor(options: CliClientOptions = {}) {
    this.command = options.cliCommand ?? "riglock";
    this.prefixArgs = options.cliPrefixArgs ?? [];
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.maxOutputBytes = options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
    this.env = options.env ?? buildScrubbedEnv();
    this.exec = options.exec ?? defaultCommandExecutor;
  }

  private run(
    repoPath: string,
    subArgs: readonly string[],
    signal?: AbortSignal,
  ): Promise<CommandExecResult> {
    return this.exec(this.command, [...this.prefixArgs, ...subArgs], {
      cwd: repoPath,
      timeoutMs: this.timeoutMs,
      maxOutputBytes: this.maxOutputBytes,
      env: this.env,
      signal,
    });
  }

  async check(repoPath: string, signal?: AbortSignal): Promise<ParsedEnvelopeResult> {
    const res = await this.run(repoPath, ["check", "--repo", repoPath, "--format", "json"], signal);
    if (res.timedOut) {
      return unmeasuredEnvelopeResult(`riglock check timed out after ${this.timeoutMs}ms.`);
    }
    if (res.spawnError) {
      return unmeasuredEnvelopeResult(`riglock check failed to spawn: ${res.spawnError}`);
    }
    return parseEnvelopeJson(res.stdout);
  }

  async stats(repoPath: string, signal?: AbortSignal): Promise<RigLockStatsSnapshot> {
    const res = await this.run(repoPath, ["stats", "--repo", repoPath, "--json"], signal);
    const { data, error } = parseJsonObject(res, "riglock stats");
    if (!data) {
      return {
        ok: false,
        window: null,
        generatedAt: null,
        ledgerVerified: null,
        firstPassRate: null,
        recurrenceRate: null,
        gateCatchRate: null,
        medianCheckMs: null,
        error,
      };
    }
    return {
      ok: true,
      window: typeof data.window === "string" ? data.window : null,
      generatedAt: typeof data.generated_at === "string" ? data.generated_at : null,
      ledgerVerified: typeof data.ledger_verified === "boolean" ? data.ledger_verified : null,
      firstPassRate: finiteOrNull(data.first_pass_rate),
      recurrenceRate: finiteOrNull(data.recurrence_rate),
      gateCatchRate: finiteOrNull(data.gate_catch_rate),
      medianCheckMs: finiteOrNull(data.median_check_ms),
      error: null,
    };
  }

  async hotspots(
    repoPath: string,
    limit = 5,
    signal?: AbortSignal,
  ): Promise<HotspotsSnapshot> {
    const capped = Math.max(1, Math.min(5, Math.floor(limit)));
    const res = await this.run(
      repoPath,
      ["hotspots", "--repo", repoPath, "--limit", String(capped), "--json"],
      signal,
    );
    const { data, error } = parseJsonObject(res, "riglock hotspots");
    if (!data) {
      return { ok: false, commitsAnalyzed: 0, hotspots: [], error };
    }
    if (data.schema !== undefined && data.schema !== HOTSPOTS_SCHEMA) {
      return {
        ok: false,
        commitsAnalyzed: 0,
        hotspots: [],
        error: `Unexpected hotspots schema '${sanitizeText(data.schema)}'.`,
      };
    }
    const rawList = Array.isArray(data.hotspots) ? data.hotspots : [];
    const items: HotspotItem[] = [];
    for (const entry of rawList) {
      if (!isRecord(entry) || typeof entry.path !== "string") {
        continue;
      }
      items.push({
        path: sanitizeText(entry.path, 200),
        commits: finiteOrNull(entry.commits) ?? 0,
        addedLines: finiteOrNull(entry.added_lines) ?? 0,
        deletedLines: finiteOrNull(entry.deleted_lines) ?? 0,
        churnLines: finiteOrNull(entry.churn_lines) ?? 0,
        fixCommits: finiteOrNull(entry.fix_commits) ?? 0,
        riskScore: finiteOrNull(entry.risk_score) ?? 0,
      });
      if (items.length >= capped) {
        break;
      }
    }
    return {
      ok: true,
      commitsAnalyzed: finiteOrNull(data.commits_analyzed) ?? 0,
      hotspots: items,
      error: null,
    };
  }

  async packs(repoPath: string, signal?: AbortSignal): Promise<PacksSnapshot> {
    const res = await this.run(repoPath, ["pack", "list", "--repo", repoPath, "--json"], signal);
    const { data, error } = parseJsonObject(res, "riglock pack list");
    if (!data) {
      return { ok: false, packs: [], error };
    }
    const rawPacks = Array.isArray(data.packs) ? data.packs : [];
    const packs: FailurePackItem[] = [];
    for (const entry of rawPacks) {
      if (!isRecord(entry) || typeof entry.pack_id !== "string") {
        continue;
      }
      const rawMode = entry.mode;
      const mode: FailurePackItem["mode"] =
        rawMode === "shadow" || rawMode === "enforce" ? rawMode : "unknown";
      packs.push({
        packId: sanitizeText(entry.pack_id, 64),
        title: sanitizeText(entry.title ?? entry.pack_id, 120),
        description: sanitizeText(entry.description ?? "", 240),
        mode,
        defaultMode: typeof entry.default_mode === "string" ? entry.default_mode : "shadow",
        ruleCount: Array.isArray(entry.rules) ? entry.rules.length : 0,
      });
    }
    return { ok: true, packs, error: null };
  }

  async claims(repoPath: string, signal?: AbortSignal): Promise<ClaimsSnapshot> {
    const res = await this.run(repoPath, ["claim", "list", "--repo", repoPath, "--json"], signal);
    const { data, error } = parseJsonObject(res, "riglock claim list");
    if (!data) {
      return { ok: false, claims: [], error };
    }
    const rawClaims = Array.isArray(data.claims) ? data.claims : [];
    const claims: ScopeClaimItem[] = [];
    for (const entry of rawClaims) {
      if (!isRecord(entry) || typeof entry.claim_id !== "string") {
        continue;
      }
      const paths = Array.isArray(entry.paths)
        ? entry.paths.filter((p): p is string => typeof p === "string")
        : [];
      claims.push({
        claimId: sanitizeText(entry.claim_id, 64),
        owner: sanitizeText(entry.owner ?? "", 64),
        issueOrPr: sanitizeText(entry.issue_or_pr ?? "", 64),
        paths,
        acquiredAt: finiteOrNull(entry.acquired_at) ?? 0,
        expiresAt: finiteOrNull(entry.expires_at) ?? 0,
        status: typeof entry.status === "string" ? entry.status : "unknown",
      });
    }
    return { ok: true, claims, error: null };
  }

  async landQueue(repoPath: string, signal?: AbortSignal): Promise<LandQueueSnapshot> {
    const res = await this.run(repoPath, ["land", "list", "--repo", repoPath, "--json"], signal);
    const { data, error } = parseJsonObject(res, "riglock land list");
    if (!data) {
      return { ok: false, entries: [], error };
    }
    const rawEntries = Array.isArray(data.entries) ? data.entries : [];
    const entries: LandQueueEntry[] = [];
    for (const entry of rawEntries) {
      if (!isRecord(entry) || typeof entry.entry_id !== "string") {
        continue;
      }
      entries.push({
        seq: finiteOrNull(entry.seq) ?? 0,
        entryId: sanitizeText(entry.entry_id, 64),
        candidateRef: sanitizeText(entry.candidate_ref ?? "", 120),
        targetBranch: sanitizeText(entry.target_branch ?? "", 80),
        owner: sanitizeText(entry.owner ?? "", 64),
        issueOrPr: sanitizeText(entry.issue_or_pr ?? "", 64),
        status: typeof entry.status === "string" ? entry.status : "unknown",
        updatedAt: finiteOrNull(entry.updated_at) ?? 0,
      });
    }
    return { ok: true, entries, error: null };
  }
}
