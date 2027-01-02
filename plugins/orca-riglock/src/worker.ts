import { lstatSync, realpathSync } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";
import {
  CACHE_TTL_MS,
  clearPythonProbeCache,
  compareSemver,
  ensureRigLockReady,
  getManagedAppDir,
  getRigLockHome,
  installCoreArchive,
  isManagedInstall,
  isValidRigLockAppDir,
  makeBootstrapState,
  parseStableSemver,
  readInstalledVersion,
  runCoreAutoSync,
  type BootstrapOptions,
} from "./bootstrap.js";
import {
  resolveCliInvocation,
  runSnapshotCli,
  runStatsHtmlReportCli,
  type RunnerOptions,
} from "./cliRunner.js";
import {
  PLUGIN_SYNC_COOLDOWN_MS,
  makeDefaultPluginSyncState,
  readPluginSyncState,
  runPluginAutoSync,
  type PluginSyncOptions,
} from "./pluginSync.js";
import {
  isSafeRepoRelativePath,
  type AutoUpdateMode,
  type BootstrapState,
  type OpenViolationResult,
  type PluginSyncState,
  type ReportResult,
  type RigLockSnapshot,
  type SetRecheckResult,
  type SnapshotStatus,
  type WorkerViewState,
} from "./protocol.js";
import { renderStatusChip, type StatusChipUpdate } from "./statusChip.js";

export interface OrcaWorkerLike {
  readonly host: {
    call(method: string, params?: unknown): Promise<unknown>;
    has(method: string): boolean;
  };
  readonly panels: {
    handle(
      name: string,
      handler: (input: unknown, ctx?: { readonly signal?: AbortSignal }) => unknown,
    ): { dispose(): void };
    post(event: string, payload?: unknown): void;
  };
  readonly commands: {
    register(commandId: string, handler: () => unknown): { dispose(): void };
  };
  readonly events: {
    on(event: string, handler: (payload: unknown) => unknown): { dispose(): void };
  };
  log(message: string): void;
}

interface WorkspaceRow {
  readonly id: string;
  readonly name?: string;
  readonly path: string;
  readonly hostId?: string | null;
}

interface CacheEntry {
  readonly snapshot: RigLockSnapshot;
  readonly detailsStale: boolean;
  readonly cliMissing: boolean;
}

export interface WorkerRuntimeOptions extends RunnerOptions {
  readonly canonicalize?: (path: string) => string | null;
  readonly bootstrap?: BootstrapOptions;
  readonly pluginSync?: PluginSyncOptions;
  readonly coreSyncDelayMs?: number;
  readonly coreSyncIntervalMs?: number;
  readonly pluginSyncDelayMs?: number;
  readonly pluginSyncIntervalMs?: number;
  readonly pluginSyncPollIntervalMs?: number;
  readonly pluginSyncPollSlowIntervalMs?: number;
  readonly pluginSyncPollFastPhaseMs?: number;
  readonly pluginSyncPollTimeoutMs?: number;
  readonly disableAutoBootstrap?: boolean;
}

const CORE_SYNC_DELAY_MS = 5_000;
const PLUGIN_SYNC_DELAY_MS = 10_000;
const PLUGIN_SYNC_WAKE_BUFFER_MS = 2_000;
const PLUGIN_SYNC_POLL_FAST_INTERVAL_MS = 200;
const PLUGIN_SYNC_POLL_FAST_PHASE_MS = 5_000;
const PLUGIN_SYNC_POLL_SLOW_INTERVAL_MS = 1_000;
const PLUGIN_SYNC_POLL_TIMEOUT_MS = 135_000;

export function computeNextPluginSyncDelayMs(
  state: PluginSyncState,
  nowMs: number = Date.now(),
  overrideIntervalMs?: number,
): number {
  if (overrideIntervalMs !== undefined) {
    return Math.max(10, overrideIntervalMs);
  }
  if (state.backoffUntil !== null && state.backoffUntil > nowMs) {
    return Math.min(
      PLUGIN_SYNC_COOLDOWN_MS + PLUGIN_SYNC_WAKE_BUFFER_MS,
      Math.max(1_000, state.backoffUntil - nowMs + PLUGIN_SYNC_WAKE_BUFFER_MS),
    );
  }
  if (state.lastCheckedAt !== null) {
    const dueAt = state.lastCheckedAt + PLUGIN_SYNC_COOLDOWN_MS + PLUGIN_SYNC_WAKE_BUFFER_MS;
    if (dueAt > nowMs) {
      return Math.min(
        PLUGIN_SYNC_COOLDOWN_MS + PLUGIN_SYNC_WAKE_BUFFER_MS,
        Math.max(1_000, dueAt - nowMs),
      );
    }
  }
  return PLUGIN_SYNC_COOLDOWN_MS;
}

let runtimeOpts: WorkerRuntimeOptions = {};

export function configureWorkerForTests(opts: WorkerRuntimeOptions): void {
  runtimeOpts = opts;
}

let sessionToken = 0;
let coreSyncTimer: ReturnType<typeof setTimeout> | null = null;
let pluginSyncTimer: ReturnType<typeof setTimeout> | null = null;
let pluginSyncPollTimer: ReturnType<typeof setTimeout> | null = null;
let pluginSyncRequestSeq = 0;
let bootstrapInFlight: Promise<BootstrapState> | null = null;
let upgradeInFlight: Promise<BootstrapState> | null = null;
let activeManagedOwned = false;
let activeManagedAppDir: string | null = null;
let activeBootstrap: BootstrapState = makeBootstrapState({ phase: "idle" });
let activePluginSync: PluginSyncState = makeDefaultPluginSyncState();
let generation = 0;
let focusGeneration = 0;
let lookupSeq = 0;
let focusExplicitlySet = false;
let focusTransitionPending = false;
let requestedWorkspaceId: string | null = null;
let activeWorkspaceId: string | null = null;
let activeWorkspaceListId: string | null = null;
let activeWorkspaceName: string | null = null;
let activeCanonicalRoot: string | null = null;
let activeSnapshot: RigLockSnapshot | null = null;
let activeHasRun = false;
let activeFromCache = false;
let activeCliMissing = false;
let activeDetailsStale = false;
let activeError: string | null = null;
let recheckEnabled = false;
let recheckEnabledAt = 0;
let recheckSessionId = 0;
let lastKnownGateStatus: SnapshotStatus | null = null;
let inFlightController: AbortController | null = null;
let inFlightPromise: Promise<WorkerViewState> | null = null;
let inFlightHasDetails = false;
let pendingDetailsPromise: Promise<WorkerViewState> | null = null;
let resolvePendingDetails: ((v: WorkerViewState) => void) | null = null;
let detailsPending = false;
let recheckPending = false;
let recheckPendingSessionId: number | null = null;
const seenDoneEvents = new Set<string>();
const snapshotCache = new Map<string, CacheEntry>();

function canonicalizeLocal(path: string): string | null {
  if (runtimeOpts.canonicalize) return runtimeOpts.canonicalize(path);
  try {
    return realpathSync.native(path);
  } catch {
    return null;
  }
}

function isCliAvailable(): boolean {
  const resolved = resolveCliInvocation(
    runtimeOpts.cliCommand ?? "riglock",
    runtimeOpts.cliPrefixArgs ?? [],
    runtimeOpts.env ?? process.env,
  );
  return resolved.command !== null && isAbsolute(resolved.command);
}

function buildViewStateWithChip(): { view: WorkerViewState; chip: StatusChipUpdate } {
  const chip = renderStatusChip(activeSnapshot, activeHasRun, {
    fromCache: activeFromCache,
    cliMissing: activeCliMissing,
    bootstrap: activeBootstrap,
  });
  const recheckEligible = Boolean(
    activeWorkspaceId && activeCanonicalRoot && !activeCliMissing && isCliAvailable(),
  );
  const view: WorkerViewState = {
    generation,
    workspaceId: activeWorkspaceId,
    workspaceName: activeWorkspaceName,
    repoRoot: activeCanonicalRoot,
    hasRun: activeHasRun,
    cliMissing: activeCliMissing,
    fromCache: activeFromCache,
    detailsStale: activeDetailsStale,
    recheckEnabled,
    recheckEligible,
    statusLabel: chip.text,
    tooltip: chip.tooltip,
    snapshot: activeSnapshot,
    error: activeError,
    bootstrap: activeBootstrap,
    pluginSync: activePluginSync,
  };
  return { view, chip };
}

function buildViewState(): WorkerViewState {
  return buildViewStateWithChip().view;
}

function syncUi(orca: OrcaWorkerLike): WorkerViewState {
  const { view, chip } = buildViewStateWithChip();
  if (orca.host.has("statusBar.update")) {
    void orca.host
      .call("statusBar.update", {
        id: "status",
        text: chip.text,
        icon: chip.icon,
        tone: chip.tone,
        tooltip: chip.tooltip,
        visible: true,
      })
      .catch((err: unknown) => {
        orca.log(`statusBar.update failed: ${err instanceof Error ? err.message : String(err)}`);
      });
  }
  orca.panels.post("riglock.stateChanged", view);
  return view;
}

function settlePendingDetails(fallback: WorkerViewState): void {
  if (resolvePendingDetails) {
    const fn = resolvePendingDetails;
    resolvePendingDetails = null;
    pendingDetailsPromise = null;
    fn(fallback);
  }
}

function cancelInFlight(): void {
  if (inFlightController) {
    inFlightController.abort();
    inFlightController = null;
  }
  inFlightPromise = null;
  inFlightHasDetails = false;
  detailsPending = false;
  recheckPending = false;
  recheckPendingSessionId = null;
  settlePendingDetails(buildViewState());
}

function resetToWorkspace(
  orca: OrcaWorkerLike,
  id: string | null,
  name: string | null,
  canonicalRoot: string | null,
): void {
  cancelInFlight();
  focusGeneration += 1;
  generation += 1;
  activeWorkspaceId = id;
  activeWorkspaceListId = canonicalRoot ? id : null;
  activeWorkspaceName = name;
  activeCanonicalRoot = canonicalRoot;
  focusTransitionPending = false;
  recheckEnabled = false;
  recheckEnabledAt = 0;
  recheckSessionId += 1;
  recheckPendingSessionId = null;
  lastKnownGateStatus = null;
  activeDetailsStale = false;
  activeError = null;
  activeCliMissing = false;
  seenDoneEvents.clear();

  const cached = canonicalRoot ? snapshotCache.get(canonicalRoot) : undefined;
  if (cached) {
    activeSnapshot = cached.snapshot;
    activeHasRun = true;
    activeFromCache = true;
    activeDetailsStale = cached.detailsStale;
    activeCliMissing = cached.cliMissing;
  } else {
    activeSnapshot = null;
    activeHasRun = false;
    activeFromCache = false;
  }
  syncUi(orca);
}

async function lookupWorkspace(orca: OrcaWorkerLike, id: string): Promise<WorkspaceRow | null> {
  if (!orca.host.has("workspace.list")) return null;
  try {
    const res = (await orca.host.call("workspace.list")) as {
      workspaces?: WorkspaceRow[];
      truncated?: boolean;
    } | null;
    if (res?.truncated) return null;
    const matches = (res?.workspaces ?? []).filter((w) => w.id === id);
    if (matches.length !== 1) return null;
    const row = matches[0]!;
    if (row.hostId && row.hostId !== "local") return null;
    return row;
  } catch {
    return null;
  }
}

async function ensureActiveWorkspace(orca: OrcaWorkerLike): Promise<void> {
  if (activeWorkspaceId && activeCanonicalRoot) {
    const checkFocusGen = focusGeneration;
    const checkId = activeWorkspaceId;
    const checkRoot = activeCanonicalRoot;
    const checkName = activeWorkspaceName;
    const row = await lookupWorkspace(orca, checkId);
    if (checkFocusGen !== focusGeneration || activeWorkspaceId !== checkId || activeCanonicalRoot !== checkRoot) {
      return;
    }
    const canonical = row ? canonicalizeLocal(row.path) : null;
    if (row && canonical && row.id === checkId && canonical === checkRoot && (row.name ?? null) === checkName) {
      return;
    }
    resetToWorkspace(orca, row ? row.id : null, row?.name ?? null, canonical);
    return;
  }
  if (requestedWorkspaceId) {
    if (focusTransitionPending) return;
    const retryId = requestedWorkspaceId;
    const seq = ++lookupSeq;
    const row = await lookupWorkspace(orca, retryId);
    if (seq !== lookupSeq || requestedWorkspaceId !== retryId) return;
    if (!row) return;
    const canonical = canonicalizeLocal(row.path);
    if (!canonical) return;
    resetToWorkspace(orca, row.id, row.name ?? null, canonical);
    return;
  }
  if (focusExplicitlySet) return;
  if (!orca.host.has("workspace.readContext")) return;
  const seq = ++lookupSeq;
  try {
    const ctx = (await orca.host.call("workspace.readContext")) as { workspaceId?: string } | null;
    if (seq !== lookupSeq) return;
    const nextId = ctx?.workspaceId ?? null;
    if (!nextId) return;
    requestedWorkspaceId = nextId;
    const row = await lookupWorkspace(orca, nextId);
    if (seq !== lookupSeq) return;
    const canonical = row ? canonicalizeLocal(row.path) : null;
    if (nextId === activeWorkspaceId && canonical === activeCanonicalRoot) return;
    resetToWorkspace(orca, row ? row.id : null, row?.name ?? null, canonical);
  } catch {
    // keep current state
  }
}

async function runRefresh(
  orca: OrcaWorkerLike,
  opts: {
    details: boolean;
    fromRecheck: boolean;
    notifyOnTransition?: boolean;
    recheckSessionId?: number;
  },
): Promise<WorkerViewState> {
  const notifyOnTransition = opts.notifyOnTransition ?? opts.fromRecheck;
  const capturedRecheckSessionId = notifyOnTransition
    ? (opts.recheckSessionId ?? recheckSessionId)
    : null;
  if (!inFlightPromise && !opts.fromRecheck) {
    await ensureActiveWorkspace(orca);
  }
  if (!activeWorkspaceId || !activeCanonicalRoot) {
    activeError = "No focused local workspace.";
    return syncUi(orca);
  }
  if (inFlightPromise) {
    if (opts.details && !inFlightHasDetails) {
      detailsPending = true;
      if (!pendingDetailsPromise) {
        pendingDetailsPromise = new Promise<WorkerViewState>((r) => {
          resolvePendingDetails = r;
        });
      }
      return pendingDetailsPromise;
    }
    if (opts.fromRecheck) {
      recheckPending = true;
      recheckPendingSessionId = capturedRecheckSessionId;
    }
    return inFlightPromise;
  }

  const runGen = generation;
  const runFocusGen = focusGeneration;
  const runRoot = activeCanonicalRoot;
  const runWsName = activeWorkspaceName;
  const prevStatus = lastKnownGateStatus;
  const controller = new AbortController();
  inFlightController = controller;
  inFlightHasDetails = opts.details;

  const task = (async (): Promise<WorkerViewState> => {
    try {
      const result = await runSnapshotCli(runRoot, {
        ...runtimeOpts,
        details: opts.details,
        signal: controller.signal,
      });
      if (runGen !== generation || runRoot !== activeCanonicalRoot) {
        return buildViewState();
      }
      const hadDetails = Boolean(activeSnapshot?.coordination || activeSnapshot?.ledger);
      const retainPriorDetails = !opts.details && opts.fromRecheck && hadDetails && !result.snapshot.coordination;
      const nextSnapshot = retainPriorDetails
        ? {
            ...result.snapshot,
            ...(activeSnapshot?.coordination ? { coordination: activeSnapshot.coordination } : {}),
            ...(activeSnapshot?.ledger ? { ledger: activeSnapshot.ledger } : {}),
          }
        : result.snapshot;

      // Advance generation on every snapshot replacement so stale openViolation calls fail closed.
      generation += 1;
      activeSnapshot = nextSnapshot;
      activeHasRun = true;
      activeFromCache = false;
      activeCliMissing = result.cliMissing;
      activeError = result.error;
      activeDetailsStale = retainPriorDetails;
      snapshotCache.set(runRoot, {
        snapshot: nextSnapshot,
        detailsStale: activeDetailsStale,
        cliMissing: activeCliMissing,
      });

      if (result.cliMissing && recheckEnabled) {
        recheckEnabled = false;
        recheckEnabledAt = 0;
      }

      const nextStatus = nextSnapshot.status;
      if (nextStatus === "idle" || nextStatus === "pass" || nextStatus === "fail") {
        lastKnownGateStatus = nextStatus;
      } else {
        // Reset baseline on indeterminate results (stale/unavailable) so recovery stays quiet.
        lastKnownGateStatus = null;
      }

      if (
        notifyOnTransition &&
        recheckEnabled &&
        capturedRecheckSessionId !== null &&
        capturedRecheckSessionId === recheckSessionId &&
        (prevStatus === "idle" || prevStatus === "pass") &&
        nextStatus === "fail" &&
        orca.host.has("notifications.show")
      ) {
        const label = runWsName || "Workspace";
        void orca.host
          .call("notifications.show", {
            title: "RigLock Check Failed",
            body: `${label}: ${nextSnapshot.violation_count} staged violation(s).`,
          })
          .catch(() => undefined);
      }

      return syncUi(orca);
    } finally {
      if (inFlightController === controller) {
        const wantDetailsFollowUp =
          detailsPending &&
          !opts.details &&
          runFocusGen === focusGeneration &&
          runRoot === activeCanonicalRoot &&
          !focusTransitionPending;
        const carryRecheck =
          recheckPending &&
          recheckEnabled &&
          recheckPendingSessionId !== null &&
          recheckPendingSessionId === recheckSessionId;
        const carryRecheckSessionId = carryRecheck ? recheckPendingSessionId : null;
        const wantRecheckFollowUp =
          !wantDetailsFollowUp &&
          carryRecheck &&
          runFocusGen === focusGeneration &&
          runRoot === activeCanonicalRoot &&
          !focusTransitionPending;
        inFlightController = null;
        inFlightPromise = null;
        inFlightHasDetails = false;
        if (wantDetailsFollowUp) {
          detailsPending = false;
          recheckPending = false;
          recheckPendingSessionId = null;
          const resolveWaiter = resolvePendingDetails;
          resolvePendingDetails = null;
          pendingDetailsPromise = null;
          const followUp = runRefresh(orca, {
            details: true,
            fromRecheck: false,
            notifyOnTransition: carryRecheck,
            ...(carryRecheckSessionId !== null ? { recheckSessionId: carryRecheckSessionId } : {}),
          });
          if (resolveWaiter) {
            void followUp.then(resolveWaiter);
          }
        } else if (wantRecheckFollowUp) {
          recheckPending = false;
          recheckPendingSessionId = null;
          void runRefresh(orca, {
            details: false,
            fromRecheck: true,
            ...(carryRecheckSessionId !== null ? { recheckSessionId: carryRecheckSessionId } : {}),
          });
        } else if (detailsPending) {
          detailsPending = false;
          settlePendingDetails(buildViewState());
        }
      }
    }
  })();

  inFlightPromise = task;
  return task;
}

function validateSafeOpenPath(canonicalRoot: string, relPath: string): string | null {
  if (!isSafeRepoRelativePath(relPath)) return null;
  const candidate = resolve(canonicalRoot, relPath);
  try {
    const lst = lstatSync(candidate);
    if (lst.isSymbolicLink() || !lst.isFile()) return null;
    const realTarget = realpathSync(candidate);
    const rel = relative(canonicalRoot, realTarget);
    if (!rel || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return null;
    return relPath.replace(/\\/g, "/");
  } catch {
    return null;
  }
}

async function handleOpenViolation(
  orca: OrcaWorkerLike,
  input: unknown,
): Promise<OpenViolationResult> {
  const req = (input && typeof input === "object" ? input : {}) as {
    generation?: unknown;
    violationIndex?: unknown;
  };
  if (typeof req.generation !== "number" || req.generation !== generation) {
    return { opened: false, error: "Stale view generation; refresh before opening files." };
  }
  if (!activeWorkspaceId || !activeCanonicalRoot || !activeSnapshot) {
    return { opened: false, error: "No active verified snapshot." };
  }
  const idx = req.violationIndex;
  if (typeof idx !== "number" || !Number.isInteger(idx) || idx < 0 || idx >= activeSnapshot.violations.length) {
    return { opened: false, error: "Invalid violation index." };
  }
  const violation = activeSnapshot.violations[idx];
  if (!violation?.path) {
    return { opened: false, error: "Violation has no repo-relative file path." };
  }
  const safePath = validateSafeOpenPath(activeCanonicalRoot, violation.path);
  if (!safePath) {
    return { opened: false, error: "Refusing to open unsafe, missing, directory, or symlink-escaped path." };
  }
  if (req.generation !== generation || !activeWorkspaceId) {
    return { opened: false, error: "Workspace focus changed before opening file." };
  }
  if (!orca.host.has("editor.open")) {
    return { opened: false, error: "editor.open host API unavailable." };
  }
  await orca.host.call("editor.open", { workspaceId: activeWorkspaceId, path: safePath });
  return { opened: true };
}

async function handleGenerateReport(
  input: unknown,
  requestSignal?: AbortSignal,
): Promise<ReportResult> {
  const req = (input && typeof input === "object" ? input : {}) as { generation?: unknown };
  if (typeof req.generation !== "number" || req.generation !== generation) {
    return { status: "unavailable", error: "Stale view generation; refresh first." };
  }
  if (!activeWorkspaceId || !activeCanonicalRoot) {
    return { status: "unavailable", error: "No focused local workspace." };
  }
  if (requestSignal?.aborted) {
    return { status: "unavailable", error: "Report cancelled." };
  }
  const runFocusGen = focusGeneration;
  const runRoot = activeCanonicalRoot;
  const res = await runStatsHtmlReportCli(runRoot, { ...runtimeOpts, signal: requestSignal });
  if (runFocusGen !== focusGeneration || runRoot !== activeCanonicalRoot) {
    return { status: "unavailable", error: "Workspace changed while generating report." };
  }
  return res;
}

async function handleSetRecheck(
  orca: OrcaWorkerLike,
  input: unknown,
): Promise<SetRecheckResult> {
  const req = (input && typeof input === "object" ? input : {}) as {
    enabled?: unknown;
    generation?: unknown;
  };
  if (typeof req.generation !== "number" || req.generation !== generation) {
    return { enabled: recheckEnabled, error: "Stale view generation." };
  }
  const wantEnabled = Boolean(req.enabled);
  if (!wantEnabled) {
    recheckSessionId += 1;
    recheckEnabled = false;
    recheckEnabledAt = 0;
    recheckPending = false;
    recheckPendingSessionId = null;
    syncUi(orca);
    return { enabled: false };
  }
  if (!activeWorkspaceId || !activeCanonicalRoot || !activeWorkspaceListId) {
    return { enabled: false, error: "No focused local workspace." };
  }
  if (activeCliMissing || !isCliAvailable()) {
    return { enabled: false, error: "Compatible RigLock CLI is unavailable." };
  }
  recheckSessionId += 1;
  recheckEnabled = true;
  recheckEnabledAt = Date.now();
  recheckPending = false;
  recheckPendingSessionId = null;
  seenDoneEvents.clear();
  syncUi(orca);
  await runRefresh(orca, { details: false, fromRecheck: false });
  return { enabled: recheckEnabled };
}

function recordDoneEvent(key: string): boolean {
  if (seenDoneEvents.has(key)) return false;
  if (seenDoneEvents.size >= 100) {
    const first = seenDoneEvents.values().next().value;
    if (first !== undefined) seenDoneEvents.delete(first);
  }
  seenDoneEvents.add(key);
  return true;
}

async function readAutoUpdateMode(orca: OrcaWorkerLike): Promise<AutoUpdateMode> {
  if (!orca.host.has("settings.get")) return "patch";
  try {
    const res = (await orca.host.call("settings.get")) as { settings?: Record<string, unknown> } | null;
    const raw = res?.settings?.autoUpdateMode;
    if (raw === "patch" || raw === "all" || raw === "off") {
      return raw;
    }
  } catch {
    // default to patch
  }
  return "patch";
}

async function readAutoSyncPlugin(orca: OrcaWorkerLike): Promise<boolean> {
  if (!orca.host.has("settings.get")) return true;
  try {
    const res = (await orca.host.call("settings.get")) as { settings?: Record<string, unknown> } | null;
    if (res?.settings?.autoSyncPlugin === false) return false;
  } catch {
    // default to true
  }
  return true;
}

function shouldRunLifecyclePluginSync(): boolean {
  if (runtimeOpts.disableAutoBootstrap) return false;
  if (runtimeOpts.pluginSync) return true;
  if (runtimeOpts.cliCommand && runtimeOpts.cliCommand !== "riglock") return false;
  return true;
}

function getRigLockHomeForPluginSync(): string {
  const env = runtimeOpts.pluginSync?.env ?? runtimeOpts.env ?? process.env;
  return runtimeOpts.pluginSync?.riglockHome ?? runtimeOpts.bootstrap?.riglockHome ?? getRigLockHome(env);
}

function stopPluginSyncWatch(): void {
  if (pluginSyncPollTimer) {
    clearTimeout(pluginSyncPollTimer);
    pluginSyncPollTimer = null;
  }
}

function pluginSyncStateEquals(a: PluginSyncState, b: PluginSyncState): boolean {
  return (
    a.status === b.status &&
    a.pluginKey === b.pluginKey &&
    a.currentVersion === b.currentVersion &&
    a.targetVersion === b.targetVersion &&
    a.approvalRequired === b.approvalRequired &&
    (a.approvalVersion ?? null) === (b.approvalVersion ?? null) &&
    a.approvalCommand === b.approvalCommand &&
    a.consecutiveFailures === b.consecutiveFailures &&
    a.lastFailedTargetVersion === b.lastFailedTargetVersion &&
    a.lastCheckedAt === b.lastCheckedAt &&
    a.lastUpdatedAt === b.lastUpdatedAt &&
    a.lastAttemptAt === b.lastAttemptAt &&
    a.backoffUntil === b.backoffUntil &&
    a.lastError === b.lastError &&
    (a.manualHint ?? null) === (b.manualHint ?? null) &&
    a.approvalGrants.length === b.approvalGrants.length &&
    a.approvalGrants.every((g, i) => g === b.approvalGrants[i])
  );
}

function startPluginSyncWatch(orca: OrcaWorkerLike, capturedSession: number): void {
  stopPluginSyncWatch();
  const fastIntervalMs = runtimeOpts.pluginSyncPollIntervalMs ?? PLUGIN_SYNC_POLL_FAST_INTERVAL_MS;
  const slowIntervalMs = runtimeOpts.pluginSyncPollSlowIntervalMs ?? PLUGIN_SYNC_POLL_SLOW_INTERVAL_MS;
  const fastPhaseMs = runtimeOpts.pluginSyncPollFastPhaseMs ?? PLUGIN_SYNC_POLL_FAST_PHASE_MS;
  const timeoutMs = runtimeOpts.pluginSyncPollTimeoutMs ?? PLUGIN_SYNC_POLL_TIMEOUT_MS;
  const startedAt = Date.now();
  const deadline = startedAt + timeoutMs;

  const tick = (): void => {
    pluginSyncPollTimer = null;
    if (capturedSession !== sessionToken) return;
    const diskState = readPluginSyncState(getRigLockHomeForPluginSync());
    if (!pluginSyncStateEquals(activePluginSync, diskState)) {
      pluginSyncRequestSeq += 1;
      activePluginSync = diskState;
      syncUi(orca);
    }
    const now = Date.now();
    if (diskState.status !== "scheduled" || now >= deadline) {
      if (diskState.status !== "scheduled" || !pluginSyncTimer) {
        schedulePluginSync(
          orca,
          computeNextPluginSyncDelayMs(diskState, now, runtimeOpts.pluginSyncIntervalMs),
        );
      }
      return;
    }
    const nextInterval = now - startedAt < fastPhaseMs ? fastIntervalMs : slowIntervalMs;
    pluginSyncPollTimer = setTimeout(tick, nextInterval);
    pluginSyncPollTimer.unref();
  };

  pluginSyncPollTimer = setTimeout(tick, fastIntervalMs);
  pluginSyncPollTimer.unref();
}

function reconcileSupersededScheduled(
  orca: OrcaWorkerLike,
  capturedSession: number,
): void {
  if (capturedSession !== sessionToken) return;
  const diskState = readPluginSyncState(getRigLockHomeForPluginSync());
  if (!pluginSyncStateEquals(activePluginSync, diskState)) {
    activePluginSync = diskState;
    syncUi(orca);
  }
  if (diskState.status === "scheduled") {
    startPluginSyncWatch(orca, capturedSession);
  } else if (!pluginSyncTimer && !pluginSyncPollTimer) {
    const nextDelay = computeNextPluginSyncDelayMs(
      activePluginSync,
      Date.now(),
      runtimeOpts.pluginSyncIntervalMs,
    );
    schedulePluginSync(orca, nextDelay);
  }
}

function schedulePluginSync(
  orca: OrcaWorkerLike,
  delayMs: number = runtimeOpts.pluginSyncDelayMs ?? PLUGIN_SYNC_DELAY_MS,
): void {
  if (pluginSyncTimer) {
    clearTimeout(pluginSyncTimer);
    pluginSyncTimer = null;
  }
  const capturedSession = sessionToken;
  pluginSyncTimer = setTimeout(() => {
    pluginSyncTimer = null;
    if (capturedSession !== sessionToken) return;
    const reqSeq = ++pluginSyncRequestSeq;
    void (async () => {
      try {
        const autoSyncPlugin = await readAutoSyncPlugin(orca);
        if (capturedSession !== sessionToken) return;
        const env = runtimeOpts.pluginSync?.env ?? runtimeOpts.env ?? process.env;
        const res = await runPluginAutoSync({
          env,
          riglockHome: getRigLockHomeForPluginSync(),
          autoSyncPlugin,
          ...runtimeOpts.pluginSync,
          isCancelled: () => capturedSession !== sessionToken,
        });
        if (capturedSession !== sessionToken) return;
        if (reqSeq === pluginSyncRequestSeq) {
          activePluginSync = res.state;
          syncUi(orca);
          if (res.action === "scheduled" || res.state.status === "scheduled") {
            startPluginSyncWatch(orca, capturedSession);
          }
        } else if (res.action === "scheduled" || res.state.status === "scheduled") {
          reconcileSupersededScheduled(orca, capturedSession);
        }
      } catch (err: unknown) {
        orca.log(`plugin sync failed: ${err instanceof Error ? err.message : String(err)}`);
      } finally {
        if (
          capturedSession === sessionToken &&
          (reqSeq === pluginSyncRequestSeq || (!pluginSyncTimer && !pluginSyncPollTimer))
        ) {
          const nextDelay = computeNextPluginSyncDelayMs(
            activePluginSync,
            Date.now(),
            runtimeOpts.pluginSyncIntervalMs,
          );
          schedulePluginSync(orca, nextDelay);
        }
      }
    })();
  }, delayMs);
  pluginSyncTimer.unref();
}

async function handleRetryPluginSync(orca: OrcaWorkerLike): Promise<PluginSyncState> {
  const capturedSession = sessionToken;
  const reqSeq = ++pluginSyncRequestSeq;
  const autoSyncPlugin = await readAutoSyncPlugin(orca);
  if (capturedSession !== sessionToken) {
    return makeDefaultPluginSyncState({ status: "skipped" });
  }
  const env = runtimeOpts.pluginSync?.env ?? runtimeOpts.env ?? process.env;
  const res = await runPluginAutoSync({
    env,
    riglockHome: getRigLockHomeForPluginSync(),
    autoSyncPlugin,
    ...runtimeOpts.pluginSync,
    manualRetry: true,
    isCancelled: () => capturedSession !== sessionToken,
  });
  if (capturedSession === sessionToken) {
    if (reqSeq === pluginSyncRequestSeq) {
      activePluginSync = res.state;
      syncUi(orca);
      if (res.action === "scheduled" || res.state.status === "scheduled") {
        startPluginSyncWatch(orca, capturedSession);
      } else {
        const nextDelay = computeNextPluginSyncDelayMs(
          res.state,
          Date.now(),
          runtimeOpts.pluginSyncIntervalMs,
        );
        schedulePluginSync(orca, nextDelay);
      }
    } else if (res.action === "scheduled" || res.state.status === "scheduled") {
      reconcileSupersededScheduled(orca, capturedSession);
    } else if (!pluginSyncTimer && !pluginSyncPollTimer) {
      const nextDelay = computeNextPluginSyncDelayMs(
        activePluginSync,
        Date.now(),
        runtimeOpts.pluginSyncIntervalMs,
      );
      schedulePluginSync(orca, nextDelay);
    }
    return activePluginSync;
  }
  return res.state;
}

function shouldRunLifecycleBootstrap(): boolean {
  if (runtimeOpts.disableAutoBootstrap) return false;
  if (runtimeOpts.bootstrap) return true;
  if (runtimeOpts.cliCommand && runtimeOpts.cliCommand !== "riglock") return false;
  return true;
}

function runBootstrapSequence(orca: OrcaWorkerLike, force = false): Promise<BootstrapState> {
  if (upgradeInFlight) return upgradeInFlight;
  if (bootstrapInFlight) return bootstrapInFlight;
  const capturedSession = sessionToken;
  if (force) {
    clearPythonProbeCache();
  }
  const applyBootstrapState = (nextState: BootstrapState, preserveOffer: boolean): BootstrapState => {
    // CR #2 (R5): Never let retryBootstrap progress or completion clobber an active upgradeInFlight.
    if (upgradeInFlight) {
      return activeBootstrap;
    }
    const candidateOffer = preserveOffer
      ? activeBootstrap.upgradeOffer
      : (nextState.upgradeOffer ?? activeBootstrap.upgradeOffer);
    let nextOffer = candidateOffer;
    if (nextState.phase === "ready") {
      if (nextState.installSource === "managed") {
        const managedDir = getManagedAppDirForWorker();
        const samePath = activeManagedAppDir === managedDir;
        const marked = isManagedInstall(managedDir);
        if (samePath && activeManagedOwned && !marked) {
          activeManagedOwned = true;
          return markManagedInvalidError(
            orca,
            nextState.version ?? readInstalledVersion(managedDir),
            null,
          );
        }
        activeManagedAppDir = managedDir;
        activeManagedOwned = (samePath && activeManagedOwned) || marked;
        // CR #1 (R5): Revalidate/rebase candidate offer against ready version and marker status.
        const curParsed = nextState.version ? parseStableSemver(nextState.version) : null;
        const tgtParsed = candidateOffer ? parseStableSemver(candidateOffer.targetVersion) : null;
        nextOffer =
          marked && nextState.version && curParsed && tgtParsed && compareSemver(tgtParsed, curParsed) > 0
            ? { currentVersion: nextState.version, targetVersion: candidateOffer!.targetVersion }
            : null;
      } else {
        activeManagedAppDir = null;
        activeManagedOwned = false;
        nextOffer = null;
      }
      activeCliMissing = false;
    }
    activeBootstrap = {
      ...nextState,
      upgradeOffer: nextOffer,
    };
    syncUi(orca);
    return activeBootstrap;
  };
  const baseOpts: BootstrapOptions = {
    env: runtimeOpts.env ?? process.env,
    ...runtimeOpts.bootstrap,
    force,
    onProgress: (nextState) => {
      if (capturedSession !== sessionToken) return;
      applyBootstrapState(nextState, false);
    },
  };
  const task = ensureRigLockReady(baseOpts)
    .then((finalState) => {
      if (capturedSession !== sessionToken) return finalState;
      return applyBootstrapState(finalState, true);
    })
    .catch((err: unknown) => {
      if (capturedSession === sessionToken && upgradeInFlight) {
        return activeBootstrap;
      }
      const errState = makeBootstrapState({
        phase: "error",
        errorCode: "io_error",
        errorDetail: err instanceof Error ? err.message : String(err),
        message: "Bootstrap failed unexpectedly.",
      });
      if (capturedSession === sessionToken) {
        activeBootstrap = errState;
        syncUi(orca);
      }
      return errState;
    })
    .finally(() => {
      if (bootstrapInFlight === task) {
        bootstrapInFlight = null;
      }
    });
  bootstrapInFlight = task;
  return task;
}

function getManagedAppDirForWorker(): string {
  const env = runtimeOpts.env ?? process.env;
  const riglockHome = runtimeOpts.bootstrap?.riglockHome ?? getRigLockHome(env);
  return getManagedAppDir(riglockHome);
}

function syncManagedOwnershipPath(): string {
  const dir = getManagedAppDirForWorker();
  if (activeManagedAppDir !== dir) {
    activeManagedAppDir = dir;
    activeManagedOwned = false;
  }
  return dir;
}

interface ManagedDiskStatus {
  readonly version: string | null;
  readonly valid: boolean;
  readonly managed: boolean;
  readonly runnable: boolean;
  readonly healthy: boolean;
}

function inspectManagedAppOnDisk(): ManagedDiskStatus {
  const dir = syncManagedOwnershipPath();
  const version = readInstalledVersion(dir);
  const valid = isValidRigLockAppDir(dir);
  const managed = isManagedInstall(dir);
  const runnable = version !== null && valid;
  return { version, valid, managed, runnable, healthy: runnable && managed };
}

function markManagedInvalidError(
  orca: OrcaWorkerLike,
  version: string | null,
  upgradeOffer: BootstrapState["upgradeOffer"],
  errorCode: BootstrapState["errorCode"] = "io_error",
  errorDetail = "Managed RigLock installation is missing, invalid, or unmarked.",
  message = "RigLock installation needs repair.",
): BootstrapState {
  activeCliMissing = true;
  activeBootstrap = {
    ...activeBootstrap,
    phase: "error",
    installSource: "managed",
    version,
    upgradeOffer,
    errorCode,
    errorDetail,
    message,
  };
  syncUi(orca);
  return activeBootstrap;
}

function scheduleCoreSync(
  orca: OrcaWorkerLike,
  delayMs: number = runtimeOpts.coreSyncDelayMs ?? CORE_SYNC_DELAY_MS,
): void {
  if (coreSyncTimer) {
    clearTimeout(coreSyncTimer);
    coreSyncTimer = null;
  }
  const capturedSession = sessionToken;
  coreSyncTimer = setTimeout(() => {
    coreSyncTimer = null;
    if (capturedSession !== sessionToken) return;
    void (async () => {
      try {
        if (bootstrapInFlight) {
          await bootstrapInFlight;
        }
        if (capturedSession !== sessionToken) return;
        // CR #5 + CR #8 + Astra #2: Only sync when bootstrap settled in ready + managed state.
        if (activeBootstrap.phase !== "ready" || activeBootstrap.installSource !== "managed") return;
        const mode = await readAutoUpdateMode(orca);
        if (capturedSession !== sessionToken) return;
        if (activeBootstrap.phase !== "ready" || activeBootstrap.installSource !== "managed") return;
        const syncRes = await runCoreAutoSync({
          env: runtimeOpts.env ?? process.env,
          ...runtimeOpts.bootstrap,
          autoUpdateMode: mode,
        });
        if (capturedSession !== sessionToken) return;
        // CR #8: Do not overwrite active version / upgradeOffer when running a non-managed source (e.g. RIGLOCK_APP_DIR / PATH).
        if (activeBootstrap.installSource !== "managed") return;
        if (syncRes.action === "upgraded" && syncRes.targetVersion) {
          activeManagedAppDir = getManagedAppDirForWorker();
          activeManagedOwned = true;
          activeBootstrap = {
            ...activeBootstrap,
            phase: "ready",
            version: syncRes.targetVersion,
            upgradeOffer: syncRes.upgradeOffer,
            message: "Ready",
          };
          syncUi(orca);
        } else if (activeBootstrap.phase === "ready") {
          const disk = inspectManagedAppOnDisk();
          if (disk.managed) {
            activeManagedOwned = true;
          }
          if (!disk.runnable || (!disk.managed && activeManagedOwned)) {
            markManagedInvalidError(orca, disk.version, null);
          } else if (syncRes.action === "skipped") {
            // CR #1 (R4) + CR #3 (R3): Keep initially unmarked runnable installs ready while catching marker loss on managed installs.
            if (!disk.managed) {
              if (
                disk.version !== activeBootstrap.version ||
                activeBootstrap.upgradeOffer !== null ||
                activeCliMissing
              ) {
                activeCliMissing = false;
                activeBootstrap = {
                  ...activeBootstrap,
                  phase: "ready",
                  version: disk.version,
                  upgradeOffer: null,
                  message: "Ready",
                };
                syncUi(orca);
              }
            } else if (disk.version && disk.version !== activeBootstrap.version) {
              const curOffer = activeBootstrap.upgradeOffer;
              const diskParsed = parseStableSemver(disk.version);
              const tgtParsed = curOffer ? parseStableSemver(curOffer.targetVersion) : null;
              const nextOffer =
                curOffer && diskParsed && tgtParsed && compareSemver(tgtParsed, diskParsed) > 0
                  ? { currentVersion: disk.version, targetVersion: curOffer.targetVersion }
                  : null;
              activeBootstrap = {
                ...activeBootstrap,
                version: disk.version,
                upgradeOffer: nextOffer,
                message: "Ready",
              };
              syncUi(orca);
            }
          } else if (syncRes.action === "up_to_date") {
            // CR #2 (R4): Always reconcile disk version and clear obsolete offers on up_to_date.
            if (disk.version !== activeBootstrap.version || activeBootstrap.upgradeOffer !== null) {
              activeBootstrap = {
                ...activeBootstrap,
                version: disk.version,
                upgradeOffer: null,
                message: "Ready",
              };
              syncUi(orca);
            }
          } else if ((syncRes.action === "offer" || syncRes.action === "error") && syncRes.upgradeOffer) {
            // CR #2 (R4): Reconcile disk version and only keep strictly newer offers against disk version.
            const diskParsed = disk.version ? parseStableSemver(disk.version) : null;
            const tgtParsed = parseStableSemver(syncRes.upgradeOffer.targetVersion);
            const nextOffer =
              disk.managed &&
              disk.version &&
              diskParsed &&
              tgtParsed &&
              compareSemver(tgtParsed, diskParsed) > 0
                ? { currentVersion: disk.version, targetVersion: syncRes.upgradeOffer.targetVersion }
                : null;
            const offerChanged =
              activeBootstrap.upgradeOffer?.currentVersion !== nextOffer?.currentVersion ||
              activeBootstrap.upgradeOffer?.targetVersion !== nextOffer?.targetVersion;
            if (disk.version !== activeBootstrap.version || offerChanged) {
              activeBootstrap = {
                ...activeBootstrap,
                version: disk.version,
                upgradeOffer: nextOffer,
                message: "Ready",
              };
              syncUi(orca);
            }
          }
        }
      } catch (err: unknown) {
        orca.log(`core sync failed: ${err instanceof Error ? err.message : String(err)}`);
      } finally {
        // CR #2: Reschedule next periodic check (default 24h) only for the still-active session.
        if (capturedSession === sessionToken) {
          scheduleCoreSync(orca, runtimeOpts.coreSyncIntervalMs ?? CACHE_TTL_MS);
        }
      }
    })();
  }, delayMs);
  coreSyncTimer.unref();
}

async function handleUpgradeCore(orca: OrcaWorkerLike, input: unknown): Promise<BootstrapState> {
  if (upgradeInFlight) {
    return upgradeInFlight;
  }
  // CR #8: Never force installSource="managed" or upgrade when active source is not managed.
  if (activeBootstrap.installSource !== "managed") {
    return activeBootstrap;
  }
  const previousVersion = activeBootstrap.version;
  const previousOffer = activeBootstrap.upgradeOffer;
  const req = (input && typeof input === "object" ? input : {}) as { targetVersion?: unknown };
  const rawTarget =
    typeof req.targetVersion === "string" && req.targetVersion.trim()
      ? req.targetVersion.trim()
      : previousOffer?.targetVersion ?? "";
  if (!rawTarget) {
    return activeBootstrap;
  }

  // CR #6: Validate target matches current offer (when present) and is strictly newer than installed version.
  const isOfferNewer = (ver: string | null, offer: typeof previousOffer): boolean => {
    if (!ver || !offer) return false;
    const curP = parseStableSemver(ver);
    const tgtP = parseStableSemver(offer.targetVersion);
    return Boolean(curP && tgtP && compareSemver(tgtP, curP) > 0);
  };
  if (previousOffer && rawTarget !== previousOffer.targetVersion) {
    const disk = inspectManagedAppOnDisk();
    if (!disk.healthy) {
      return markManagedInvalidError(orca, disk.version, previousOffer);
    }
    activeBootstrap = {
      ...activeBootstrap,
      version: disk.version,
      upgradeOffer: isOfferNewer(disk.version, previousOffer)
        ? { currentVersion: disk.version!, targetVersion: previousOffer.targetVersion }
        : null,
    };
    syncUi(orca);
    return activeBootstrap;
  }

  const target = rawTarget;
  const disk = inspectManagedAppOnDisk();
  const effectiveInstalled = disk.version ?? previousOffer?.currentVersion ?? previousVersion;
  const targetParsed = parseStableSemver(target);
  const installedParsed = effectiveInstalled ? parseStableSemver(effectiveInstalled) : null;
  if (!targetParsed || !installedParsed || compareSemver(targetParsed, installedParsed) <= 0) {
    if (!disk.healthy) {
      const nextOffer =
        disk.version && isOfferNewer(disk.version, previousOffer) && previousOffer
          ? { currentVersion: disk.version, targetVersion: previousOffer.targetVersion }
          : null;
      return markManagedInvalidError(orca, disk.version, nextOffer);
    }
    activeBootstrap = {
      ...activeBootstrap,
      phase: "ready",
      version: disk.version,
      upgradeOffer:
        isOfferNewer(disk.version, previousOffer) && previousOffer
          ? { currentVersion: disk.version!, targetVersion: previousOffer.targetVersion }
          : null,
      errorCode: null,
      errorDetail: null,
      message: "Ready",
    };
    activeCliMissing = false;
    syncUi(orca);
    return activeBootstrap;
  }

  const capturedSession = sessionToken;
  activeBootstrap = {
    ...activeBootstrap,
    phase: "installing",
    version: previousVersion,
    errorCode: null,
    errorDetail: null,
    message: `Upgrading to v${target}...`,
  };
  syncUi(orca);

  let task!: Promise<BootstrapState>;
  task = (async (): Promise<BootstrapState> => {
    try {
      const res = await installCoreArchive(target, {
        env: runtimeOpts.env ?? process.env,
        ...runtimeOpts.bootstrap,
        expectedInstalledVersion: previousOffer?.currentVersion ?? previousVersion ?? undefined,
      });
      if (capturedSession !== sessionToken) return activeBootstrap;
      if (!res.ok) {
        const disk = inspectManagedAppOnDisk();
        // CR #4: Never publish ready when app is missing, invalid, or unmarked on disk.
        if (res.skipped && disk.healthy) {
          activeBootstrap = makeBootstrapState({
            phase: "ready",
            version: disk.version,
            installSource: "managed",
            message: "Ready",
            upgradeOffer: null,
          });
          activeCliMissing = false;
          syncUi(orca);
          return activeBootstrap;
        }
        const actualParsed = disk.version ? parseStableSemver(disk.version) : null;
        const alreadyInstalledOrNewer = Boolean(
          actualParsed && compareSemver(actualParsed, targetParsed) >= 0,
        );
        if (!disk.healthy) {
          return markManagedInvalidError(
            orca,
            disk.version,
            null,
            res.errorCode,
            res.errorDetail,
            `Upgrade to v${target} failed (${res.errorCode}).`,
          );
        }
        activeBootstrap = {
          ...activeBootstrap,
          phase: "error",
          installSource: "managed",
          version: disk.version,
          upgradeOffer: alreadyInstalledOrNewer ? null : previousOffer,
          errorCode: res.errorCode,
          errorDetail: res.errorDetail,
          message: `Upgrade to v${target} failed (${res.errorCode}).`,
        };
        syncUi(orca);
        return activeBootstrap;
      }
      activeManagedAppDir = getManagedAppDirForWorker();
      activeManagedOwned = true;
      activeBootstrap = makeBootstrapState({
        phase: "ready",
        version: res.version,
        installSource: "managed",
        message: "Ready",
        upgradeOffer: null,
      });
      activeCliMissing = false;
      syncUi(orca);
      return activeBootstrap;
    } catch (err: unknown) {
      if (capturedSession !== sessionToken) return activeBootstrap;
      const disk = inspectManagedAppOnDisk();
      const actualParsed = disk.version ? parseStableSemver(disk.version) : null;
      const alreadyInstalledOrNewer = Boolean(
        actualParsed && compareSemver(actualParsed, targetParsed) >= 0,
      );
      if (!disk.healthy) {
        return markManagedInvalidError(
          orca,
          disk.version,
          null,
          "io_error",
          err instanceof Error ? err.message : String(err),
          `Upgrade to v${target} failed (io_error).`,
        );
      }
      activeBootstrap = {
        ...activeBootstrap,
        phase: "error",
        installSource: "managed",
        version: disk.version,
        upgradeOffer: alreadyInstalledOrNewer ? null : previousOffer,
        errorCode: "io_error",
        errorDetail: err instanceof Error ? err.message : String(err),
        message: `Upgrade to v${target} failed (io_error).`,
      };
      syncUi(orca);
      return activeBootstrap;
    } finally {
      if (upgradeInFlight === task) {
        upgradeInFlight = null;
      }
    }
  })();

  upgradeInFlight = task;
  return task;
}

export default function activate(orca: OrcaWorkerLike): void {
  // Zero CLI on activate/idle/focus switch/panel open.
  sessionToken += 1;
  orca.panels.handle("riglock.getState", () => buildViewState());
  orca.panels.handle("riglock.refresh", (input: unknown) => {
    const details = Boolean(
      input && typeof input === "object" && (input as { details?: unknown }).details,
    );
    return runRefresh(orca, { details, fromRecheck: false });
  });
  orca.panels.handle("riglock.openViolation", (input: unknown) => handleOpenViolation(orca, input));
  orca.panels.handle("riglock.generateReport", (input: unknown, ctx) =>
    handleGenerateReport(input, ctx?.signal),
  );
  orca.panels.handle("riglock.setRecheck", (input: unknown) => handleSetRecheck(orca, input));
  orca.panels.handle("riglock.retryBootstrap", () => runBootstrapSequence(orca, true));
  orca.panels.handle("riglock.upgradeCore", (input: unknown) => handleUpgradeCore(orca, input));
  orca.panels.handle("riglock.retryPluginSync", () => handleRetryPluginSync(orca));

  // Fire-and-forget bootstrap + delayed 24h core auto-sync (never blocks activate or getState).
  if (shouldRunLifecycleBootstrap()) {
    void runBootstrapSequence(orca, false);
    scheduleCoreSync(orca);
  }
  if (shouldRunLifecyclePluginSync()) {
    activePluginSync = readPluginSyncState(getRigLockHomeForPluginSync());
    if (activePluginSync.status === "scheduled") {
      startPluginSyncWatch(orca, sessionToken);
    }
    schedulePluginSync(orca);
  }

  orca.commands.register("refresh", async () => {
    const view = await runRefresh(orca, { details: false, fromRecheck: false });
    return view.statusLabel;
  });

  orca.events.on("workspace.changed", (event: unknown) => {
    focusExplicitlySet = true;
    const ctx = (event as { context?: { workspaceId?: string | null } } | null)?.context;
    const nextId = ctx?.workspaceId ?? null;
    if (!nextId) {
      lookupSeq += 1;
      requestedWorkspaceId = null;
      focusTransitionPending = false;
      if (activeWorkspaceId === null && activeCanonicalRoot === null) return;
      resetToWorkspace(orca, null, null, null);
      return;
    }
    requestedWorkspaceId = nextId;
    if (nextId === activeWorkspaceId && !focusTransitionPending && activeCanonicalRoot !== null) {
      // Re-verify uniqueness on same-ID events without resetting state when identity is unchanged.
      const checkId = nextId;
      const checkRoot = activeCanonicalRoot;
      const checkName = activeWorkspaceName;
      const seq = ++lookupSeq;
      void lookupWorkspace(orca, checkId).then((row) => {
        if (seq !== lookupSeq) return;
        const nextCanonical = row ? canonicalizeLocal(row.path) : null;
        if (
          row &&
          nextCanonical &&
          row.id === checkId &&
          nextCanonical === checkRoot &&
          (row.name ?? null) === checkName
        ) {
          return;
        }
        resetToWorkspace(orca, row ? row.id : null, row?.name ?? null, nextCanonical);
      });
      return;
    }
    // Synchronously invalidate previous workspace state before awaiting workspace.list.
    const seq = ++lookupSeq;
    resetToWorkspace(orca, null, null, null);
    focusTransitionPending = true;
    void lookupWorkspace(orca, nextId).then((row) => {
      if (seq !== lookupSeq) return;
      focusTransitionPending = false;
      if (!row) {
        resetToWorkspace(orca, null, null, null);
        return;
      }
      const nextCanonical = canonicalizeLocal(row.path);
      resetToWorkspace(orca, row.id, row.name ?? null, nextCanonical);
    });
  });

  orca.events.on("agent.status.changed", (event: unknown) => {
    if (!recheckEnabled || !activeWorkspaceListId || !activeCanonicalRoot) return;
    const payload = (event && typeof event === "object" ? event : {}) as {
      state?: unknown;
      workspaceListId?: unknown;
      paneKey?: unknown;
      receivedAt?: unknown;
    };
    if (payload.state !== "done") return;
    if (typeof payload.workspaceListId !== "string" || payload.workspaceListId !== activeWorkspaceListId) {
      return;
    }
    if (
      typeof payload.receivedAt !== "number" ||
      !Number.isFinite(payload.receivedAt) ||
      payload.receivedAt < recheckEnabledAt
    ) {
      return;
    }
    const dedupKey = `${String(payload.paneKey ?? "")}:${String(payload.receivedAt)}`;
    if (!recordDoneEvent(dedupKey)) return;
    void runRefresh(orca, { details: false, fromRecheck: true });
  });
}

export function deactivate(): void {
  sessionToken += 1;
  if (coreSyncTimer) {
    clearTimeout(coreSyncTimer);
    coreSyncTimer = null;
  }
  if (pluginSyncTimer) {
    clearTimeout(pluginSyncTimer);
    pluginSyncTimer = null;
  }
  stopPluginSyncWatch();
  pluginSyncRequestSeq += 1;
  bootstrapInFlight = null;
  upgradeInFlight = null;
  activeManagedOwned = false;
  activeManagedAppDir = null;
  activeBootstrap = makeBootstrapState({ phase: "idle" });
  activePluginSync = makeDefaultPluginSyncState();
  cancelInFlight();
  focusGeneration += 1;
  generation += 1;
  lookupSeq += 1;
  focusExplicitlySet = false;
  focusTransitionPending = false;
  requestedWorkspaceId = null;
  activeWorkspaceId = null;
  activeWorkspaceListId = null;
  activeWorkspaceName = null;
  activeCanonicalRoot = null;
  activeSnapshot = null;
  activeHasRun = false;
  activeFromCache = false;
  activeCliMissing = false;
  activeDetailsStale = false;
  activeError = null;
  recheckEnabled = false;
  recheckEnabledAt = 0;
  recheckSessionId += 1;
  recheckPendingSessionId = null;
  lastKnownGateStatus = null;
  seenDoneEvents.clear();
  snapshotCache.clear();
}
