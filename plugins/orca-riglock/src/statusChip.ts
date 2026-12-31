import type { RigLockSnapshot } from "./protocol.js";

export type ChipTone = "neutral" | "success" | "warning" | "danger";
export type ChipIcon = "gauge" | "check" | "warning" | "error";

export interface StatusChipUpdate {
  readonly text: string;
  readonly icon: ChipIcon;
  readonly tone: ChipTone;
  readonly tooltip: string;
}

export function renderStatusChip(snapshot: RigLockSnapshot | null, hasRun: boolean): StatusChipUpdate {
  const baseTooltip = "RigLock last staged check. Click to refresh.";
  if (!snapshot || !hasRun) {
    return {
      text: "RigLock: IDLE",
      icon: "gauge",
      tone: "neutral",
      tooltip: baseTooltip,
    };
  }
  const ledgerUnverified = snapshot.ledger?.source_status === "unverified";
  const warnSuffix = ledgerUnverified ? " [UNVERIFIED]" : "";
  switch (snapshot.status) {
    case "idle":
      return {
        text: truncate64(`RigLock: IDLE${warnSuffix}`),
        icon: ledgerUnverified ? "warning" : "gauge",
        tone: ledgerUnverified ? "warning" : "neutral",
        tooltip: baseTooltip,
      };
    case "pass":
      return {
        text: truncate64(`RigLock: PASS${warnSuffix}`),
        icon: ledgerUnverified ? "warning" : "check",
        tone: ledgerUnverified ? "warning" : "success",
        tooltip: baseTooltip,
      };
    case "fail":
      return {
        text: truncate64(`RigLock: FAIL (${snapshot.violation_count})${warnSuffix}`),
        icon: "error",
        tone: "danger",
        tooltip: baseTooltip,
      };
    case "stale":
      return {
        text: truncate64(`RigLock: STALE${warnSuffix}`),
        icon: "warning",
        tone: "warning",
        tooltip: baseTooltip,
      };
    case "unavailable":
      return {
        text: truncate64(`RigLock: UNAVAILABLE${warnSuffix}`),
        icon: "warning",
        tone: "warning",
        tooltip: baseTooltip,
      };
  }
}

function truncate64(s: string): string {
  return s.length > 64 ? `${s.slice(0, 61)}...` : s;
}
