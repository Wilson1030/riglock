export const SNAPSHOT_SCHEMA = "riglock-snapshot-v1" as const;
export const RELEASE_VERSION = "0.6.0" as const;
export const GITHUB_REPO_URL = "https://github.com/Wilson1030/riglock" as const;
export const INSTALL_RELEASE_URL = `https://github.com/Wilson1030/riglock/releases/tag/v${RELEASE_VERSION}` as const;
export const PYTHON_DOWNLOAD_URL = "https://www.python.org/downloads/" as const;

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

export type BootstrapErrorCode =
  | "offline"
  | "proxy_error"
  | "tls_error"
  | "http_error"
  | "checksum_mismatch"
  | "archive_invalid"
  | "health_check_failed"
  | "io_error";

export type BootstrapPhase =
  | "idle"
  | "checking"
  | "installing"
  | "ready"
  | "python_missing"
  | "error"
  | "disabled";

export type AutoUpdateMode = "patch" | "all" | "off";

export interface CoreUpgradeOffer {
  readonly currentVersion: string;
  readonly targetVersion: string;
}

export interface BootstrapState {
  readonly phase: BootstrapPhase;
  readonly version: string | null;
  readonly message: string | null;
  readonly errorCode: BootstrapErrorCode | null;
  readonly errorDetail: string | null;
  readonly pythonCommandHint: string | null;
  readonly installSource: "env" | "managed" | "path" | "none";
  readonly upgradeOffer: CoreUpgradeOffer | null;
}

export type PluginSyncStatus =
  | "idle"
  | "checking"
  | "scheduled"
  | "up_to_date"
  | "updated"
  | "approval_required"
  | "circuit_open"
  | "error"
  | "skipped";

export interface PluginSyncState {
  readonly status: PluginSyncStatus;
  readonly pluginKey: string | null;
  readonly currentVersion: string | null;
  readonly targetVersion: string | null;
  readonly approvalRequired: boolean;
  readonly approvalVersion?: string | null;
  readonly approvalCommand: string | null;
  readonly approvalGrants: readonly string[];
  readonly consecutiveFailures: number;
  readonly lastFailedTargetVersion: string | null;
  readonly lastCheckedAt: number | null;
  readonly lastUpdatedAt: number | null;
  readonly lastAttemptAt: number | null;
  readonly backoffUntil: number | null;
  readonly lastError: string | null;
  readonly manualHint?: string | null;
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
  readonly bootstrap?: BootstrapState;
  readonly pluginSync?: PluginSyncState;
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

function isNonNegativeSafeInt(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isAbsoluteRootString(p: string): boolean {
  if (!p) return false;
  if (process.platform === "win32") {
    return /^[a-zA-Z]:[\\/]/.test(p) || /^\\\\[^\\]+[\\][^\\]+/.test(p);
  }
  return p.startsWith("/");
}

function normalizeRootForCompare(p: string): string | null {
  if (!isAbsoluteRootString(p)) return null;
  if (process.platform === "win32") {
    const slash = p.replace(/\\/g, "/");
    if (/^[a-zA-Z]:\/+$/.test(slash)) {
      return `${slash[0]!.toLowerCase()}:/`;
    }
    return slash.replace(/\/+$/, "").toLowerCase();
  }
  const stripped = p.replace(/\/+$/, "");
  return stripped.length === 0 ? "/" : stripped;
}

function parseCoordination(raw: unknown): { value: CoordinationDetails | undefined; error: string | null } {
  if (raw === undefined) return { value: undefined, error: null };
  if (!isRecord(raw)) return { value: undefined, error: "Invalid coordination details object." };
  const statusStr = String(raw.source_status);
  if (typeof raw.observed_at !== "string" || !VALID_SOURCE_STATUSES.has(statusStr)) {
    return { value: undefined, error: "Invalid coordination details status or timestamp." };
  }
  const sourceStatus = statusStr as SourceStatus;
  const activeClaims = raw.active_claims;
  const queuedLand = raw.queued_land;
  if (activeClaims !== null && !isNonNegativeSafeInt(activeClaims)) {
    return { value: undefined, error: "Invalid coordination active_claims count." };
  }
  if (queuedLand !== null && !isNonNegativeSafeInt(queuedLand)) {
    return { value: undefined, error: "Invalid coordination queued_land count." };
  }
  if (sourceStatus === "ok" && (activeClaims === null || queuedLand === null || (activeClaims === 0 && queuedLand === 0))) {
    return { value: undefined, error: "Contradictory coordination details for source_status='ok'." };
  }
  if (sourceStatus === "empty" && ((activeClaims ?? 0) !== 0 || (queuedLand ?? 0) !== 0)) {
    return { value: undefined, error: "Contradictory coordination details for source_status='empty'." };
  }
  if ((sourceStatus === "error" || sourceStatus === "missing") && (activeClaims !== null || queuedLand !== null)) {
    return { value: undefined, error: `Contradictory coordination counts for source_status='${sourceStatus}'.` };
  }
  return {
    value: {
      observed_at: raw.observed_at,
      source_status: sourceStatus,
      active_claims: activeClaims,
      queued_land: queuedLand,
      error: typeof raw.error === "string" ? sanitizeText(raw.error) : null,
    },
    error: null,
  };
}

function parseLedger(raw: unknown): { value: LedgerDetails | undefined; error: string | null } {
  if (raw === undefined) return { value: undefined, error: null };
  if (!isRecord(raw)) return { value: undefined, error: "Invalid ledger details object." };
  const statusStr = String(raw.source_status);
  if (typeof raw.observed_at !== "string" || !VALID_SOURCE_STATUSES.has(statusStr)) {
    return { value: undefined, error: "Invalid ledger details status or timestamp." };
  }
  const sourceStatus = statusStr as SourceStatus;
  const ledgerVerified = raw.ledger_verified;
  if (ledgerVerified !== null && typeof ledgerVerified !== "boolean") {
    return { value: undefined, error: "Invalid ledger_verified flag." };
  }
  const eventCount = raw.event_count;
  if (eventCount !== null && !isNonNegativeSafeInt(eventCount)) {
    return { value: undefined, error: "Invalid ledger event_count." };
  }
  if (sourceStatus === "ok" && (ledgerVerified !== true || eventCount === null || eventCount < 1)) {
    return { value: undefined, error: "Contradictory ledger details for source_status='ok'." };
  }
  if (sourceStatus === "empty" && (ledgerVerified !== true || (eventCount ?? 0) !== 0)) {
    return { value: undefined, error: "Contradictory ledger details for source_status='empty'." };
  }
  if (sourceStatus === "unverified" && ledgerVerified !== false) {
    return { value: undefined, error: "Contradictory ledger details for source_status='unverified'." };
  }
  if (sourceStatus === "error" && ledgerVerified === true) {
    return { value: undefined, error: "Contradictory ledger details for source_status='error'." };
  }
  if (sourceStatus === "missing" && ledgerVerified !== null) {
    return { value: undefined, error: "Contradictory ledger details for source_status='missing'." };
  }
  return {
    value: {
      observed_at: raw.observed_at,
      source_status: sourceStatus,
      ledger_verified: ledgerVerified,
      event_count: eventCount,
      error: typeof raw.error === "string" ? sanitizeText(raw.error) : null,
    },
    error: null,
  };
}

export function parseSnapshotJson(
  stdout: string,
  exitCode: number | null,
  fallbackRepo: string,
  expectedRoot?: string,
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
    !isNonNegativeSafeInt(raw.staged_files) ||
    !isNonNegativeSafeInt(raw.checked_files) ||
    !isNonNegativeSafeInt(raw.violation_count) ||
    !isNonNegativeSafeInt(raw.remaining_violations) ||
    !Array.isArray(raw.violations)
  ) {
    const err = "Snapshot JSON is missing required or valid riglock-snapshot-v1 fields.";
    return { snapshot: makeUnavailableSnapshot(fallbackRepo, err), error: err };
  }
  const actualNorm = normalizeRootForCompare(raw.repo_root);
  if (!actualNorm) {
    const err = `Snapshot repo_root must be a non-empty absolute path, got '${raw.repo_root}'.`;
    return { snapshot: makeUnavailableSnapshot(fallbackRepo, err), error: err };
  }
  if (expectedRoot !== undefined) {
    const expectedNorm = normalizeRootForCompare(expectedRoot);
    if (!expectedNorm || actualNorm !== expectedNorm) {
      const err = `Snapshot repo_root mismatch: expected '${expectedRoot}', got '${raw.repo_root}'.`;
      return { snapshot: makeUnavailableSnapshot(fallbackRepo, err), error: err };
    }
  }
  const stagedFiles = raw.staged_files;
  const checkedFiles = raw.checked_files;
  const violationCount = raw.violation_count;
  const remainingViolations = raw.remaining_violations;
  if (checkedFiles > stagedFiles) {
    const err = `Contradictory snapshot counts: checked_files (${checkedFiles}) > staged_files (${stagedFiles}).`;
    return { snapshot: makeUnavailableSnapshot(fallbackRepo, err), error: err };
  }
  if (raw.violations.length > MAX_VIOLATIONS) {
    const err = `Snapshot contains ${raw.violations.length} violations (max ${MAX_VIOLATIONS}).`;
    return { snapshot: makeUnavailableSnapshot(fallbackRepo, err), error: err };
  }
  if (raw.violations.length + remainingViolations !== violationCount) {
    const err = "Contradictory violation counts: violations.length + remaining_violations != violation_count.";
    return { snapshot: makeUnavailableSnapshot(fallbackRepo, err), error: err };
  }
  if (status === "pass" && (checkedFiles < 1 || violationCount !== 0)) {
    const err = "Contradictory PASS snapshot: requires checked_files >= 1 and violation_count === 0.";
    return { snapshot: makeUnavailableSnapshot(fallbackRepo, err), error: err };
  }
  if (status === "idle" && (stagedFiles !== 0 || checkedFiles !== 0 || violationCount !== 0)) {
    const err = "Contradictory IDLE snapshot: requires staged_files === 0, checked_files === 0, violation_count === 0.";
    return { snapshot: makeUnavailableSnapshot(fallbackRepo, err), error: err };
  }
  if (status === "fail" && violationCount < 1) {
    const err = "Contradictory FAIL snapshot: requires violation_count >= 1.";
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
  const coordParsed = parseCoordination(raw.coordination);
  if (coordParsed.error) {
    return { snapshot: makeUnavailableSnapshot(fallbackRepo, coordParsed.error), error: coordParsed.error };
  }
  const ledgerParsed = parseLedger(raw.ledger);
  if (ledgerParsed.error) {
    return { snapshot: makeUnavailableSnapshot(fallbackRepo, ledgerParsed.error), error: ledgerParsed.error };
  }
  const coordination = coordParsed.value;
  const ledger = ledgerParsed.value;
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
      staged_files: stagedFiles,
      checked_files: checkedFiles,
      status,
      violation_count: violationCount,
      violations,
      remaining_violations: remainingViolations,
      unavailable_reason:
        typeof raw.unavailable_reason === "string" ? sanitizeText(raw.unavailable_reason) : null,
      ...(coordination ? { coordination } : {}),
      ...(ledger ? { ledger } : {}),
    },
    error: null,
  };
}
