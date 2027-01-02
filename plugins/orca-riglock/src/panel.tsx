import {
  atom,
  Badge,
  Button,
  Callout,
  Card,
  Code,
  Collapsible,
  EmptyState,
  Heading,
  host,
  plugin,
  read,
  RelativeTime,
  Row,
  Separator,
  set,
  Spinner,
  Stack,
  Switch,
  Text,
  type PanelContext,
  type Tone,
} from "orca";
import {
  GITHUB_REPO_URL,
  INSTALL_RELEASE_URL,
  PYTHON_DOWNLOAD_URL,
  type BootstrapState,
  type OpenViolationResult,
  type PluginSyncState,
  type ReportResult,
  type SetRecheckResult,
  type SnapshotStatus,
  type SourceStatus,
  type WorkerViewState,
} from "./protocol";

const viewAtom = atom<WorkerViewState | null>(null);
const loadingAtom = atom<boolean>(false);
const detailsOpenAtom = atom<boolean>(false);
const detailsLoadedGenAtom = atom<number>(-1);
const actionErrorAtom = atom<string | null>(null);
const reportLoadingAtom = atom<boolean>(false);
const reportAtom = atom<ReportResult | null>(null);
let panelFocusSeq = 0;

function statusTone(status: SnapshotStatus): Tone {
  switch (status) {
    case "pass":
      return "success";
    case "fail":
      return "danger";
    case "stale":
    case "unavailable":
      return "warning";
    case "idle":
      return "neutral";
  }
}

function sourceTone(status: SourceStatus): Tone {
  switch (status) {
    case "ok":
      return "success";
    case "empty":
    case "missing":
      return "neutral";
    case "unverified":
    case "error":
      return "danger";
  }
}

function parseIsoMs(iso: string | null | undefined): number | null {
  if (!iso) return null;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : null;
}

function applyView(next: WorkerViewState | null): void {
  if (!next) return;
  const prev = read(viewAtom);
  if (prev) {
    if (next.generation < prev.generation) {
      return;
    }
    const wsChanged = prev.workspaceId !== next.workspaceId || prev.repoRoot !== next.repoRoot;
    const resultChanged =
      prev.generation !== next.generation ||
      prev.statusLabel !== next.statusLabel ||
      prev.snapshot?.observed_at !== next.snapshot?.observed_at ||
      prev.snapshot?.status !== next.snapshot?.status ||
      prev.snapshot?.violation_count !== next.snapshot?.violation_count;
    if (wsChanged) {
      panelFocusSeq += 1;
      set(reportAtom, null);
      set(reportLoadingAtom, false);
      set(detailsOpenAtom, false);
      set(detailsLoadedGenAtom, -1);
      set(actionErrorAtom, null);
    } else if (resultChanged) {
      set(reportAtom, null);
      set(actionErrorAtom, null);
    }
  }
  set(viewAtom, next);
}

async function refresh(withDetails?: boolean): Promise<void> {
  const details = withDetails ?? read(detailsOpenAtom);
  set(loadingAtom, true);
  set(actionErrorAtom, null);
  try {
    const next = (await plugin.request("riglock.refresh", { details })) as WorkerViewState;
    applyView(next);
    const active = read(viewAtom);
    const hasDetails = Boolean(next?.snapshot?.coordination || next?.snapshot?.ledger);
    if (details && next && hasDetails && active && next.generation === active.generation) {
      set(detailsLoadedGenAtom, next.generation);
    }
  } catch (err) {
    set(actionErrorAtom, err instanceof Error ? err.message : String(err));
  } finally {
    set(loadingAtom, false);
  }
}

async function toggleDetails(open: boolean): Promise<void> {
  set(detailsOpenAtom, open);
  const current = read(viewAtom);
  if (open && current && read(detailsLoadedGenAtom) !== current.generation) {
    await refresh(true);
  }
}

async function openViolation(violationIndex: number): Promise<void> {
  const current = read(viewAtom);
  if (!current) return;
  set(actionErrorAtom, null);
  try {
    const res = (await plugin.request("riglock.openViolation", {
      generation: current.generation,
      violationIndex,
    })) as OpenViolationResult;
    if (!res?.opened && res?.error) {
      set(actionErrorAtom, res.error);
    }
  } catch (err) {
    set(actionErrorAtom, err instanceof Error ? err.message : String(err));
  }
}

async function generateReport(): Promise<void> {
  const current = read(viewAtom);
  if (!current) return;
  const reqFocusSeq = panelFocusSeq;
  const reqWsId = current.workspaceId;
  const reqRoot = current.repoRoot;
  set(reportLoadingAtom, true);
  set(reportAtom, null);
  set(actionErrorAtom, null);
  try {
    const res = (await plugin.request(
      "riglock.generateReport",
      { generation: current.generation },
      { timeoutMs: 45_000 },
    )) as ReportResult;
    const latest = read(viewAtom);
    if (
      reqFocusSeq !== panelFocusSeq ||
      !latest ||
      latest.workspaceId !== reqWsId ||
      latest.repoRoot !== reqRoot
    ) {
      return;
    }
    set(reportAtom, res);
  } catch (err) {
    const latest = read(viewAtom);
    if (
      reqFocusSeq !== panelFocusSeq ||
      !latest ||
      latest.workspaceId !== reqWsId ||
      latest.repoRoot !== reqRoot
    ) {
      return;
    }
    set(reportAtom, {
      status: "unavailable",
      error: err instanceof Error ? err.message : String(err),
    });
  } finally {
    if (reqFocusSeq === panelFocusSeq) {
      set(reportLoadingAtom, false);
    }
  }
}

async function saveReport(): Promise<void> {
  const report = read(reportAtom);
  if (!report || report.status !== "ok" || !report.html) return;
  try {
    await host.call("files.saveAs", {
      suggestedName: report.filename ?? "riglock-report.html",
      mimeType: "text/html",
      data: report.html,
    });
  } catch (err) {
    set(actionErrorAtom, err instanceof Error ? err.message : String(err));
  }
}

async function setRecheck(enabled: boolean): Promise<void> {
  const current = read(viewAtom);
  if (!current) return;
  set(actionErrorAtom, null);
  try {
    const res = (await plugin.request("riglock.setRecheck", {
      enabled,
      generation: current.generation,
    })) as SetRecheckResult | undefined;
    if (res?.error) {
      set(actionErrorAtom, res.error);
    }
  } catch (err) {
    set(actionErrorAtom, err instanceof Error ? err.message : String(err));
  }
}

async function openExternal(url: string): Promise<void> {
  try {
    await host.call("shell.openExternal", { url });
  } catch (err) {
    set(actionErrorAtom, err instanceof Error ? err.message : String(err));
  }
}

async function retryBootstrap(): Promise<void> {
  set(actionErrorAtom, null);
  try {
    const nextBoot = (await plugin.request("riglock.retryBootstrap")) as BootstrapState | undefined;
    const current = read(viewAtom);
    if (current && nextBoot) {
      set(viewAtom, { ...current, bootstrap: nextBoot });
    }
  } catch (err) {
    set(actionErrorAtom, err instanceof Error ? err.message : String(err));
  }
}

async function upgradeCore(targetVersion: string): Promise<void> {
  set(actionErrorAtom, null);
  try {
    const nextBoot = (await plugin.request("riglock.upgradeCore", { targetVersion })) as BootstrapState | undefined;
    const current = read(viewAtom);
    if (current && nextBoot) {
      set(viewAtom, { ...current, bootstrap: nextBoot });
    }
  } catch (err) {
    set(actionErrorAtom, err instanceof Error ? err.message : String(err));
  }
}

async function retryPluginSync(): Promise<void> {
  set(actionErrorAtom, null);
  try {
    const nextSync = (await plugin.request("riglock.retryPluginSync")) as PluginSyncState | undefined;
    const current = read(viewAtom);
    if (current && nextSync) {
      set(viewAtom, { ...current, pluginSync: nextSync });
    }
  } catch (err) {
    set(actionErrorAtom, err instanceof Error ? err.message : String(err));
  }
}

export function setup(ctx: PanelContext): void {
  ctx.subscriptions.push(
    plugin.on("riglock.stateChanged", (payload: unknown) => {
      applyView(payload as WorkerViewState | null);
    }),
  );
  void plugin
    .request("riglock.getState")
    .then((payload: unknown) => applyView(payload as WorkerViewState | null))
    .catch(() => undefined);
}

export default function Panel() {
  const view = read(viewAtom);
  const loading = read(loadingAtom);
  const detailsOpen = read(detailsOpenAtom);
  const actionError = read(actionErrorAtom);
  const reportLoading = read(reportLoadingAtom);
  const report = read(reportAtom);

  const snap = view?.snapshot ?? null;
  const boot = view?.bootstrap ?? null;
  const pluginSync = view?.pluginSync ?? null;
  const observedMs = parseIsoMs(snap?.observed_at);
  const ledgerUnverified = snap?.ledger?.source_status === "unverified";
  const coordMs = parseIsoMs(snap?.coordination?.observed_at);
  const ledgerMs = parseIsoMs(snap?.ledger?.observed_at);

  return (
    <Stack gap="sm">
      <Row justify="between" align="center">
        <Heading level={2}>RigLock</Heading>
        <Button size="xs" variant="outline" icon="refresh" disabled={loading} onPress={() => refresh()}>
          {loading ? "Refreshing..." : "Refresh"}
        </Button>
      </Row>

      {boot?.phase === "installing" ? (
        <Callout tone="accent" title="Setting up RigLock" icon="download">
          <Row gap="xs" align="center">
            <Spinner label="Installing RigLock" labelHidden />
            <Text size="xs">
              {boot.message ?? (boot.version ? `Installing v${boot.version}...` : "Installing RigLock...")}
            </Text>
          </Row>
        </Callout>
      ) : null}

      {boot?.phase === "python_missing" ? (
        <Callout tone="warning" title="Python 3.10+ required" icon="warning">
          <Stack gap="xs">
            <Text size="xs">
              RigLock requires Python 3.10 or newer. The plugin does not install system Python automatically.
            </Text>
            {boot.pythonCommandHint ? (
              <Code block>{boot.pythonCommandHint}</Code>
            ) : null}
            <Row gap="xs" wrap>
              <Button
                size="xs"
                variant="outline"
                icon="open-external"
                onPress={() => openExternal(PYTHON_DOWNLOAD_URL)}
              >
                Download Python ↗
              </Button>
              <Button
                size="xs"
                variant="solid"
                icon="refresh"
                onPress={() => retryBootstrap()}
              >
                Re-check Python
              </Button>
            </Row>
          </Stack>
        </Callout>
      ) : null}

      {boot?.phase === "error" ? (
        <Callout tone="danger" title="RigLock install failed" icon="warning">
          <Stack gap="xs">
            <Text size="xs">
              {boot.errorCode ? `[${boot.errorCode}] ` : ""}
              {boot.errorDetail ?? boot.message ?? "Unable to download or verify RigLock core."}
            </Text>
            <Row gap="xs" wrap>
              <Button
                size="xs"
                variant="solid"
                icon="refresh"
                onPress={() => retryBootstrap()}
              >
                Retry Bootstrap
              </Button>
              <Button
                size="xs"
                variant="outline"
                icon="open-external"
                onPress={() => openExternal(INSTALL_RELEASE_URL)}
              >
                Manual Release ↗
              </Button>
            </Row>
          </Stack>
        </Callout>
      ) : null}

      {boot?.upgradeOffer ? (
        <Callout tone="accent" title={`RigLock v${boot.upgradeOffer.targetVersion} available`} icon="download">
          <Row justify="between" align="center" wrap>
            <Text size="xs">
              Current v{boot.upgradeOffer.currentVersion} → v{boot.upgradeOffer.targetVersion}
            </Text>
            <Button
              size="xs"
              variant="solid"
              icon="download"
              disabled={boot.phase === "installing"}
              onPress={() => upgradeCore(boot.upgradeOffer!.targetVersion)}
            >
              Upgrade to v{boot.upgradeOffer.targetVersion}
            </Button>
          </Row>
        </Callout>
      ) : null}

      {pluginSync?.approvalRequired ? (
        <Callout
          tone="warning"
          title={
            (pluginSync.approvalVersion ?? pluginSync.targetVersion)
              ? `Plugin update v${pluginSync.approvalVersion ?? pluginSync.targetVersion} needs approval`
              : "Plugin update needs approval"
          }
          icon="warning"
        >
          <Stack gap="xs">
            <Text size="xs">
              A newer RigLock plugin requires your approval in Orca (for example, new capabilities or contributions). The current version keeps running safely until approved.
            </Text>
            {pluginSync.approvalGrants.length > 0 ? (
              <Text muted size="xs">
                Requested access: {pluginSync.approvalGrants.join(", ")}
              </Text>
            ) : null}
            {pluginSync.approvalCommand ? (
              <Code block>{pluginSync.approvalCommand}</Code>
            ) : null}
          </Stack>
        </Callout>
      ) : null}

      {!pluginSync?.approvalRequired && pluginSync?.status === "circuit_open" ? (
        <Callout tone="warning" title="Plugin auto-sync paused" icon="warning">
          <Stack gap="xs">
            <Text size="xs">
              Automatic plugin updates paused after {String(pluginSync.consecutiveFailures)} consecutive failures.
              {pluginSync.lastError ? ` Last error: ${pluginSync.lastError}` : ""}
            </Text>
            <Row gap="xs">
              <Button size="xs" variant="outline" icon="refresh" onPress={() => retryPluginSync()}>
                Retry Plugin Sync
              </Button>
            </Row>
          </Stack>
        </Callout>
      ) : null}

      {!pluginSync?.approvalRequired && pluginSync?.manualHint ? (
        <Text muted size="xs">
          {pluginSync.manualHint}
        </Text>
      ) : null}

      {actionError ? (
        <Callout tone="warning" title="Action blocked" icon="warning">
          <Text size="xs">{actionError}</Text>
        </Callout>
      ) : null}

      {view?.cliMissing && boot?.phase !== "installing" && boot?.phase !== "python_missing" && boot?.phase !== "error" ? (
        <Callout tone="warning" title="RigLock CLI unavailable" icon="warning">
          <Stack gap="xs">
            <Text size="xs">
              Install a compatible RigLock CLI to run staged checks from Orca.
            </Text>
            <Button
              size="xs"
              variant="outline"
              icon="open-external"
              onPress={() => openExternal(INSTALL_RELEASE_URL)}
            >
              Install Full RigLock…
            </Button>
          </Stack>
        </Callout>
      ) : null}

      {ledgerUnverified ? (
        <Callout tone="danger" title="UNVERIFIED LEDGER" icon="warning">
          <Text size="xs">
            Ledger integrity verification failed. Staged gate status is shown independently below.
          </Text>
        </Callout>
      ) : null}

      {!snap || !view?.hasRun ? (
        <EmptyState
          title="No staged check run yet"
          description="Click Refresh to run a read-only staged snapshot for the focused local workspace."
          icon="gauge"
        />
      ) : (
        <Card title="Last staged check">
          <Stack gap="xs">
            <Row justify="between" align="center">
              <Badge tone={statusTone(snap.status)}>
                {snap.status === "fail" ? `FAIL (${snap.violation_count})` : snap.status.toUpperCase()}
              </Badge>
              <Text muted size="xs">
                {snap.unborn_head ? "HEAD unborn" : snap.head ? `HEAD ${snap.head.slice(0, 8)}` : "HEAD n/a"}
              </Text>
            </Row>

            <Row justify="between" align="center">
              <Text size="xs">
                Scope: {snap.scope} · {snap.checked_files} checked / {snap.staged_files} staged
              </Text>
              {observedMs !== null ? (
                <Text muted size="xs">
                  {view.fromCache ? "Cached · " : ""}
                  <RelativeTime at={observedMs} muted />
                </Text>
              ) : null}
            </Row>

            {snap.unavailable_reason ? (
              <Text tone="warning" size="xs">
                {snap.unavailable_reason}
              </Text>
            ) : null}

            {snap.violations.length > 0 ? (
              <Stack gap="xs">
                <Separator />
                <Text muted size="xs">
                  Opening a violation loads the working-tree file, which may differ from the staged blob.
                </Text>
                {snap.violations.map((v, idx) => (
                  <Card key={`${v.rule}-${v.path ?? "global"}-${String(v.line ?? idx)}`} title={v.rule}>
                    <Stack gap="xs">
                      <Text size="xs">{v.message}</Text>
                      {v.fix_hint ? (
                        <Text muted size="xs">
                          Hint: {v.fix_hint}
                        </Text>
                      ) : null}
                      {v.path ? (
                        <Row justify="between" align="center">
                          <Text muted size="xs" truncate>
                            {v.line ? `${v.path}:${String(v.line)}` : v.path}
                          </Text>
                          <Button
                            size="xs"
                            variant="outline"
                            icon="file"
                            onPress={() => openViolation(idx)}
                          >
                            Open File
                          </Button>
                        </Row>
                      ) : null}
                    </Stack>
                  </Card>
                ))}
                {snap.remaining_violations > 0 ? (
                  <Text muted size="xs">
                    +{String(snap.remaining_violations)} more violation(s) omitted.
                  </Text>
                ) : null}
              </Stack>
            ) : null}
          </Stack>
        </Card>
      )}

      <Collapsible
        title="Collaboration & Ledger"
        description={
          view?.detailsStale
            ? "Details are stale after background recheck. Refresh to update."
            : "Read-only counts and ledger verification (loaded on expand)."
        }
        open={detailsOpen}
        onChange={toggleDetails}
      >
        <Stack gap="xs">
          {snap?.coordination ? (
            <Row justify="between" align="center">
              <Badge tone={sourceTone(snap.coordination.source_status)}>
                Coordination: {snap.coordination.source_status.toUpperCase()}
              </Badge>
              {coordMs !== null ? <RelativeTime at={coordMs} muted /> : null}
            </Row>
          ) : (
            <Text muted size="xs">
              Coordination: not queried yet.
            </Text>
          )}
          {snap?.coordination && snap.coordination.source_status === "ok" ? (
            <Text size="xs">
              Active claims: {String(snap.coordination.active_claims ?? 0)} · Queued land:{" "}
              {String(snap.coordination.queued_land ?? 0)}
            </Text>
          ) : null}
          {snap?.coordination?.error ? (
            <Text tone="danger" size="xs">
              {snap.coordination.error}
            </Text>
          ) : null}

          <Separator />

          {snap?.ledger ? (
            <Row justify="between" align="center">
              <Badge tone={sourceTone(snap.ledger.source_status)}>
                Ledger: {snap.ledger.source_status.toUpperCase()}
              </Badge>
              {ledgerMs !== null ? <RelativeTime at={ledgerMs} muted /> : null}
            </Row>
          ) : (
            <Text muted size="xs">
              Ledger: not queried yet.
            </Text>
          )}
          {snap?.ledger?.source_status === "ok" ? (
            <Text size="xs">
              Verified events: {String(snap.ledger.event_count ?? 0)}
            </Text>
          ) : null}
          {snap?.ledger?.error ? (
            <Text tone="danger" size="xs">
              {snap.ledger.error}
            </Text>
          ) : null}

          <Text muted size="xs">
            Inspect full records in the repo root with:
          </Text>
          <Code block>riglock claim list --json</Code>
          <Code block>riglock land list --json</Code>
        </Stack>
      </Collapsible>

      <Card title="Local HTML Report">
        <Stack gap="xs">
          <Text muted size="xs">
            Reads local session stats in a temporary file and removes it immediately after reading.
          </Text>
          <Row gap="xs" wrap>
            <Button
              size="xs"
              variant="outline"
              icon="file"
              disabled={reportLoading || !view?.repoRoot}
              onPress={generateReport}
            >
              {reportLoading ? "Generating..." : "Generate Local HTML Report"}
            </Button>
            {report?.status === "ok" && report.html ? (
              <Button size="xs" variant="solid" icon="download" onPress={saveReport}>
                Save HTML…
              </Button>
            ) : null}
          </Row>
          {report?.status === "unverified" ? (
            <Callout tone="danger" title="UNVERIFIED" icon="warning">
              <Text size="xs">{report.error ?? "Ledger verification failed; report discarded."}</Text>
            </Callout>
          ) : null}
          {report?.status === "unavailable" || report?.status === "too_large" ? (
            <Text tone="warning" size="xs">
              {report.error ?? "Report unavailable."}
            </Text>
          ) : null}
        </Stack>
      </Card>

      <Switch
        label="Recheck on agent done (this workspace)"
        checked={Boolean(view?.recheckEnabled)}
        disabled={!view?.recheckEligible}
        onChange={setRecheck}
      />

      <Separator />

      <Row justify="end">
        <Button
          size="xs"
          variant="ghost"
          icon="star"
          onPress={() => openExternal(GITHUB_REPO_URL)}
        >
          Star RigLock on GitHub ↗
        </Button>
      </Row>
    </Stack>
  );
}
