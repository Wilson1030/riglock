export const SNAPSHOT_SCHEMA = "riglock-snapshot-v1" as const;
export const RELEASE_VERSION = "0.6.0" as const;
export const GITHUB_REPO_URL = "https://github.com/Wilson1030/riglock" as const;
export const INSTALL_RELEASE_URL = `https://github.com/Wilson1030/riglock/releases/tag/v${RELEASE_VERSION}` as const;

export const MAX_REPORT_BRIDGE_BYTES = 1024 * 1024;
export const MAX_VIOLATIONS = 10;

export type SnapshotStatus = "idle" | "pass" | "fail" | "stale" | "unavailable";
export type SourceStatus = "ok" | "empty" | "missing" | "unverified" | "error";

export interface SnapshotViolation {
  readonly rule: string;
  readonly path?: string;
  readonly line?: number;
  readonly message: string;
  readonly fix_hint: string;
}

export interface CoordinationDetails {
  readonly observed_at: string;
  readonly source_status: SourceStatus;
  readonly active_claims: number | null;
  readonly queued_land: number | null;
  readonly error: string | null;
}

export interface LedgerDetails {
  readonly observed_at: string;
  readonly source_status: SourceStatus;
  readonly ledger_verified: boolean | null;
  readonly event_count: number | null;
  readonly error: string | null;
}

export interface RigLockSnapshot {
  readonly schema: typeof SNAPSHOT_SCHEMA;
  readonly repo_root: string;
  readonly observed_at: string;
  readonly head: string | null;
  readonly unborn_head: boolean;
  readonly staged_fingerprint: string | null;
  readonly policy_fingerprint: string | null;
  readonly scope: "staged";
  readonly staged_files: number;
  readonly checked_files: number;
  readonly status: SnapshotStatus;
  readonly violation_count: number;
  readonly violations: readonly SnapshotViolation[];
  readonly remaining_violations: number;
  readonly unavailable_reason: string | null;
  readonly coordination?: CoordinationDetails;
  readonly ledger?: LedgerDetails;
}

export interface WorkerViewState {
  readonly generation: number;
  readonly workspaceId: string | null;
  readonly workspaceName: string | null;
  readonly repoRoot: string | null;
  readonly hasRun: boolean;
  readonly cliMissing: boolean;
  readonly fromCache: boolean;
  readonly detailsStale: boolean;
  readonly recheckEnabled: boolean;
  readonly recheckEligible: boolean;
  readonly statusLabel: string;
  readonly tooltip: string;
  readonly snapshot: RigLockSnapshot | null;
  readonly error: string | null;
}

export interface ReportResult {
  readonly status: "ok" | "unverified" | "unavailable" | "too_large";
  readonly html?: string;
  readonly filename?: string;
  readonly error?: string;
}

export interface OpenViolationResult {
  readonly opened: boolean;
  readonly error?: string;
}

export interface SetRecheckResult {
  readonly enabled: boolean;
  readonly error?: string;
}

const VALID_STATUSES = new Set<string>(["idle", "pass", "fail", "stale", "unavailable"]);
const VALID_SOURCE_STATUSES = new Set<string>(["ok", "empty", "missing", "unverified", "error"]);

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function sanitizeText(raw: string, maxLen = 400): string {
  const cleaned = raw.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, " ").trim();
  return cleaned.length > maxLen ? `${cleaned.slice(0, maxLen - 3)}...` : cleaned;
}

export function isSafeRepoRelativePath(rel: string): boolean {
  if (!rel || rel === "." || rel.includes("\0")) return false;
  if (rel.startsWith("/") || rel.startsWith("\\") || /^[a-zA-Z]:/.test(rel)) return false;
  const parts = rel.split(/[\\/]+/);
  return parts.every((p) => p.length > 0 && p !== "." && p !== "..");
}

export function expectedExitCode(status: SnapshotStatus): number {
  if (status === "idle" || status === "pass") return 0;
  if (status === "fail") return 1;
  return 2;
}

export function makeUnavailableSnapshot(repoRoot: string, reason: string): RigLockSnapshot {
  return {
    schema: SNAPSHOT_SCHEMA,
    repo_root: repoRoot,
    observed_at: new Date().toISOString(),
    head: null,
    unborn_head: false,
    staged_fingerprint: null,
    policy_fingerprint: null,
    scope: "staged",
    staged_files: 0,
    checked_files: 0,
    status: "unavailable",
    violation_count: 0,
    violations: [],
    remaining_violations: 0,
    unavailable_reason: sanitizeText(reason),
  };
}

function parseViolation(raw: unknown): SnapshotViolation | null {
  if (!isRecord(raw)) return null;
  if (typeof raw.rule !== "string" || !raw.rule.trim()) return null;
  if (typeof raw.message !== "string") return null;
  const fixHint = typeof raw.fix_hint === "string" ? raw.fix_hint : "";
  const path =
    typeof raw.path === "string" && raw.path.trim().length > 0 ? raw.path.replace(/\\/g, "/") : undefined;
  const line =
    typeof raw.line === "number" && Number.isInteger(raw.line) && raw.line > 0 ? raw.line : undefined;
  return {
    rule: sanitizeText(raw.rule, 120),
    ...(path ? { path } : {}),
    ...(line !== undefined ? { line } : {}),
    message: sanitizeText(raw.message, 400),
    fix_hint: sanitizeText(fixHint, 400),
  };
}

function parseCoordination(raw: unknown): CoordinationDetails | undefined {
  if (!isRecord(raw)) return undefined;
  if (typeof raw.observed_at !== "string" || !VALID_SOURCE_STATUSES.has(String(raw.source_status))) {
    return undefined;
  }
  return {
    observed_at: raw.observed_at,
    source_status: raw.source_status as SourceStatus,
    active_claims: typeof raw.active_claims === "number" ? raw.active_claims : null,
    queued_land: typeof raw.queued_land === "number" ? raw.queued_land : null,
    error: typeof raw.error === "string" ? sanitizeText(raw.error) : null,
  };
}

function parseLedger(raw: unknown): LedgerDetails | undefined {
  if (!isRecord(raw)) return undefined;
  if (typeof raw.observed_at !== "string" || !VALID_SOURCE_STATUSES.has(String(raw.source_status))) {
    return undefined;
  }
  return {
    observed_at: raw.observed_at,
    source_status: raw.source_status as SourceStatus,
    ledger_verified: typeof raw.ledger_verified === "boolean" ? raw.ledger_verified : null,
    event_count: typeof raw.event_count === "number" ? raw.event_count : null,
    error: typeof raw.error === "string" ? sanitizeText(raw.error) : null,
  };
}

export function parseSnapshotJson(
  stdout: string,
  exitCode: number | null,
  fallbackRepo: string,
): { snapshot: RigLockSnapshot; error: string | null } {
  const trimmed = stdout.trim();
  if (!trimmed) {
    const err = "riglock snapshot returned empty output.";
    return { snapshot: makeUnavailableSnapshot(fallbackRepo, err), error: err };
  }
  let raw: unknown;
  try {
    raw = JSON.parse(trimmed);
  } catch (exc) {
    const err = `Malformed snapshot JSON: ${exc instanceof Error ? exc.message : String(exc)}`;
    return { snapshot: makeUnavailableSnapshot(fallbackRepo, err), error: err };
  }
  if (!isRecord(raw)) {
    const err = "Snapshot payload must be a JSON object.";
    return { snapshot: makeUnavailableSnapshot(fallbackRepo, err), error: err };
  }
  if (raw.schema !== SNAPSHOT_SCHEMA) {
    const err = `Unsupported snapshot schema '${String(raw.schema)}' (expected '${SNAPSHOT_SCHEMA}').`;
    return { snapshot: makeUnavailableSnapshot(fallbackRepo, err), error: err };
  }
  if (typeof raw.status !== "string" || !VALID_STATUSES.has(raw.status)) {
    const err = `Invalid snapshot status '${String(raw.status)}'.`;
    return { snapshot: makeUnavailableSnapshot(fallbackRepo, err), error: err };
  }
  const status = raw.status as SnapshotStatus;
  if (exitCode !== expectedExitCode(status)) {
    const err = `Snapshot exit code mismatch: status='${status}', exit=${String(exitCode)}.`;
    return { snapshot: makeUnavailableSnapshot(fallbackRepo, err), error: err };
  }
  if (
    typeof raw.repo_root !== "string" ||
    typeof raw.observed_at !== "string" ||
    typeof raw.unborn_head !== "boolean" ||
    raw.scope !== "staged" ||
    typeof raw.staged_files !== "number" ||
    typeof raw.checked_files !== "number" ||
    typeof raw.violation_count !== "number" ||
    typeof raw.remaining_violations !== "number" ||
    !Array.isArray(raw.violations)
  ) {
    const err = "Snapshot JSON is missing required riglock-snapshot-v1 fields.";
    return { snapshot: makeUnavailableSnapshot(fallbackRepo, err), error: err };
  }
  const violations: SnapshotViolation[] = [];
  for (const item of raw.violations) {
    const parsed = parseViolation(item);
    if (!parsed) {
      const err = "Snapshot JSON contained an invalid violation entry.";
      return { snapshot: makeUnavailableSnapshot(fallbackRepo, err), error: err };
    }
    violations.push(parsed);
  }
  const coordination = parseCoordination(raw.coordination);
  const ledger = parseLedger(raw.ledger);
  return {
    snapshot: {
      schema: SNAPSHOT_SCHEMA,
      repo_root: raw.repo_root,
      observed_at: raw.observed_at,
      head: typeof raw.head === "string" ? raw.head : null,
      unborn_head: raw.unborn_head,
      staged_fingerprint: typeof raw.staged_fingerprint === "string" ? raw.staged_fingerprint : null,
      policy_fingerprint: typeof raw.policy_fingerprint === "string" ? raw.policy_fingerprint : null,
      scope: "staged",
      staged_files: raw.staged_files,
      checked_files: raw.checked_files,
      status,
      violation_count: raw.violation_count,
      violations,
      remaining_violations: raw.remaining_violations,
      unavailable_reason:
        typeof raw.unavailable_reason === "string" ? sanitizeText(raw.unavailable_reason) : null,
      ...(coordination ? { coordination } : {}),
      ...(ledger ? { ledger } : {}),
    },
    error: null,
  };
}
