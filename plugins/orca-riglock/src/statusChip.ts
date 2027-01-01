import type { RigLockSnapshot } from "./protocol.js";

export type ChipTone = "neutral" | "success" | "warning" | "danger";
export type ChipIcon = "gauge" | "check" | "warning" | "error";

export interface StatusChipUpdate {
  readonly text: string;
  readonly icon: ChipIcon;
  readonly tone: ChipTone;
  readonly tooltip: string;
}

export interface StatusChipOptions {
  readonly fromCache?: boolean;
  readonly cliMissing?: boolean;
}

export function renderStatusChip(
  snapshot: RigLockSnapshot | null,
  hasRun: boolean,
  options?: StatusChipOptions,
): StatusChipUpdate {
  const baseTooltip = "RigLock last staged check. Click to refresh.";
  if (options?.cliMissing) {
    return {
      text: "RigLock: UNAVAILABLE",
      icon: "warning",
      tone: "warning",
      tooltip: "RigLock CLI unavailable. Click to refresh.",
    };
  }
  if (!snapshot || !hasRun) {
    return {
      text: "RigLock: IDLE",
      icon: "gauge",
      tone: "neutral",
      tooltip: baseTooltip,
    };
  }
  const fromCache = Boolean(options?.fromCache);
  const tooltip = fromCache ? "Cached RigLock staged check. Click to refresh." : baseTooltip;
  const ledgerUnverified = snapshot.ledger?.source_status === "unverified";
  const warnSuffix = ledgerUnverified ? " [UNVERIFIED]" : "";
  const cacheSuffix = fromCache ? " [CACHED]" : "";
  switch (snapshot.status) {
    case "idle":
      return {
        text: truncate64(`RigLock: IDLE${warnSuffix}${cacheSuffix}`),
        icon: ledgerUnverified ? "warning" : "gauge",
        tone: ledgerUnverified ? "warning" : "neutral",
        tooltip,
      };
    case "pass":
      return {
        text: truncate64(`RigLock: PASS${warnSuffix}${cacheSuffix}`),
        icon: ledgerUnverified || fromCache ? "warning" : "check",
        tone: ledgerUnverified ? "warning" : fromCache ? "neutral" : "success",
        tooltip,
      };
    case "fail":
      return {
        text: truncate64(`RigLock: FAIL (${snapshot.violation_count})${warnSuffix}${cacheSuffix}`),
        icon: "error",
        tone: "danger",
        tooltip,
      };
    case "stale":
      return {
        text: truncate64(`RigLock: STALE${warnSuffix}${cacheSuffix}`),
        icon: "warning",
        tone: "warning",
        tooltip,
      };
    case "unavailable":
      return {
        text: truncate64(`RigLock: UNAVAILABLE${warnSuffix}${cacheSuffix}`),
        icon: "warning",
        tone: "warning",
        tooltip,
      };
  }
}

function truncate64(s: string): string {
  return s.length > 64 ? `${s.slice(0, 61)}...` : s;
}
