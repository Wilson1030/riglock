import { lstatSync, realpathSync } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";
import {
  resolveCliInvocation,
  runSnapshotCli,
  runStatsHtmlReportCli,
  type RunnerOptions,
} from "./cliRunner.js";
import {
  isSafeRepoRelativePath,
  type OpenViolationResult,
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
}

let runtimeOpts: WorkerRuntimeOptions = {};

export function configureWorkerForTests(opts: WorkerRuntimeOptions): void {
  runtimeOpts = opts;
}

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

export default function activate(orca: OrcaWorkerLike): void {
  // Zero CLI on activate/idle/focus switch/panel open.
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
