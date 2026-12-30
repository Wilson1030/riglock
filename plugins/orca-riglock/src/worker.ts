import { SilentRefreshHook, type RefreshOutcome } from "./hooks.js";
import type {
  RightPanelCards,
  StatusBarChipModel,
  UiTone,
} from "./types.js";

type OrcaTone = "neutral" | "accent" | "success" | "warning" | "danger";
type OrcaIcon = "check" | "error" | "warning" | "gauge" | "info";

interface OrcaWorkerLike {
  readonly host: {
    call(method: string, params?: unknown): Promise<unknown>;
    has(method: string): boolean;
  };
  readonly panels: {
    handle(name: string, handler: (input: unknown) => unknown): { dispose(): void };
    post(event: string, payload?: unknown): void;
  };
  readonly commands: {
    register(commandId: string, handler: () => unknown): { dispose(): void };
  };
  readonly events: {
    on(event: string, handler: (payload: unknown) => unknown): { dispose(): void };
  };
  readonly storage: {
    get(key: string): Promise<unknown>;
    set(key: string, value: unknown): Promise<void>;
  };
  log(message: string): void;
}

export interface WorkerViewPayload {
  readonly chip: StatusBarChipModel;
  readonly cards: RightPanelCards;
  readonly refreshedAt: string;
}

const STATE_KEY = "lastOutcome";
let activeHook: SilentRefreshHook | null = null;
let activeWorkspacePath: string | null = null;
let lastPayload: WorkerViewPayload | null = null;

function mapTone(tone: UiTone): OrcaTone {
  switch (tone) {
    case "success":
      return "success";
    case "danger":
      return "danger";
    case "warning":
      return "warning";
    case "info":
      return "accent";
    case "muted":
      return "neutral";
  }
}

function mapIcon(status: StatusBarChipModel["status"]): OrcaIcon {
  switch (status) {
    case "PASS":
      return "check";
    case "FAIL":
    case "BLOCKED":
      return "error";
    case "AUDIT_REQUIRED":
      return "warning";
    case "UNMEASURED":
      return "gauge";
  }
}

function toPayload(outcome: RefreshOutcome): WorkerViewPayload {
  return {
    chip: outcome.chip,
    cards: outcome.cards,
    refreshedAt: outcome.snapshot.refreshedAt,
  };
}

function syncStatusBar(orca: OrcaWorkerLike, chip: StatusBarChipModel): void {
  if (!orca.host.has("statusBar.update")) {
    return;
  }
  const text = chip.text.length > 64 ? `${chip.text.slice(0, 61)}...` : chip.text;
  const tooltip = chip.tooltip.length > 256 ? `${chip.tooltip.slice(0, 253)}...` : chip.tooltip;
  void orca.host
    .call("statusBar.update", {
      id: "status",
      text,
      icon: mapIcon(chip.status),
      tone: mapTone(chip.tone),
      tooltip,
      visible: true,
    })
    .catch((err: unknown) => {
      orca.log(`statusBar.update failed: ${err instanceof Error ? err.message : String(err)}`);
    });
}

function ensureHook(orca: OrcaWorkerLike, repoPath: string): SilentRefreshHook {
  if (activeHook && activeWorkspacePath === repoPath) {
    return activeHook;
  }
  activeHook?.dispose();
  activeWorkspacePath = repoPath;
  const hook = new SilentRefreshHook({
    repoPath,
    onUpdate: (chip, cards, snapshot) => {
      const payload: WorkerViewPayload = {
        chip,
        cards,
        refreshedAt: snapshot.refreshedAt,
      };
      lastPayload = payload;
      syncStatusBar(orca, chip);
      orca.panels.post("riglock.stateChanged", payload);
      void orca.storage.set(STATE_KEY, payload).catch(() => undefined);
    },
    onError: (message) => {
      orca.log(message);
    },
  });
  activeHook = hook;
  return hook;
}

async function resolveWorkspacePath(orca: OrcaWorkerLike): Promise<string> {
  if (activeWorkspacePath) {
    return activeWorkspacePath;
  }
  if (orca.host.has("workspace.list")) {
    try {
      const res = (await orca.host.call("workspace.list")) as {
        workspaces?: Array<{ path?: string }>;
      };
      const firstPath = res?.workspaces?.find((w) => typeof w.path === "string")?.path;
      if (firstPath) {
        return firstPath;
      }
    } catch {
      // Fall through to cwd.
    }
  }
  return process.cwd();
}

export default function activate(orca: OrcaWorkerLike): void {
  const triggerRefresh = async (): Promise<WorkerViewPayload> => {
    const repoPath = await resolveWorkspacePath(orca);
    const outcome = await ensureHook(orca, repoPath).refresh();
    return toPayload(outcome);
  };

  orca.panels.handle("riglock.getState", async () => {
    if (lastPayload) {
      return lastPayload;
    }
    const stored = (await orca.storage.get(STATE_KEY)) as WorkerViewPayload | null;
    if (stored && stored.chip && Array.isArray(stored.cards) && stored.cards.length === 4) {
      lastPayload = stored;
      syncStatusBar(orca, stored.chip);
      return stored;
    }
    return triggerRefresh();
  });

  orca.panels.handle("riglock.refresh", async () => triggerRefresh());

  orca.commands.register("refresh", async () => {
    const payload = await triggerRefresh();
    return payload.chip.text;
  });

  orca.events.on("workspace.created", (event) => {
    const path = (event as { path?: unknown } | null)?.path;
    if (typeof path === "string" && path.length > 0) {
      ensureHook(orca, path).triggerSilent();
    }
  });

  orca.events.on("workspace.changed", () => {
    void triggerRefresh().catch((err: unknown) => {
      orca.log(`refresh failed: ${err instanceof Error ? err.message : String(err)}`);
    });
  });

  orca.events.on("agent.status.changed", (event) => {
    const state = (event as { state?: unknown } | null)?.state;
    if (state === "done" && activeHook) {
      activeHook.triggerSilent();
    }
  });
}

export function deactivate(): void {
  activeHook?.dispose();
  activeHook = null;
  activeWorkspacePath = null;
  lastPayload = null;
}
