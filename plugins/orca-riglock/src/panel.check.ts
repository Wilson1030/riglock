import { defineCheck } from "orca/testing";

const BASE_IDLE = {
  generation: 1,
  workspaceId: "ws-local",
  workspaceName: "demo-repo",
  repoRoot: "/repo/demo",
  hasRun: true,
  cliMissing: false,
  fromCache: false,
  detailsStale: false,
  recheckEnabled: false,
  recheckEligible: true,
  statusLabel: "RigLock: IDLE",
  tooltip: "RigLock last staged check. Click to refresh.",
  snapshot: {
    schema: "riglock-snapshot-v1",
    repo_root: "/repo/demo",
    observed_at: "2026-12-31T15:00:00Z",
    head: "a".repeat(40),
    unborn_head: false,
    staged_fingerprint: "b".repeat(64),
    policy_fingerprint: "c".repeat(64),
    scope: "staged",
    staged_files: 0,
    checked_files: 0,
    status: "idle",
    violation_count: 0,
    violations: [],
    remaining_violations: 0,
    unavailable_reason: null,
  },
  error: null,
};

const FAIL_WITH_UNVERIFIED = {
  ...BASE_IDLE,
  generation: 2,
  statusLabel: "RigLock: FAIL (1) [UNVERIFIED]",
  snapshot: {
    ...BASE_IDLE.snapshot,
    staged_files: 1,
    checked_files: 1,
    status: "fail",
    violation_count: 1,
    violations: [
      {
        rule: "SYNTAX_ERROR",
        path: "src/app.py",
        line: 12,
        message: "Python syntax error: invalid syntax",
        fix_hint: "Fix syntax error in 'src/app.py' at line 12.",
      },
    ],
    coordination: {
      observed_at: "2026-12-31T15:00:01Z",
      source_status: "ok",
      active_claims: 1,
      queued_land: 2,
      error: null,
    },
    ledger: {
      observed_at: "2026-12-31T15:00:01Z",
      source_status: "unverified",
      ledger_verified: false,
      event_count: null,
      error: "invalid event signature",
    },
  },
};

const CLI_MISSING = {
  ...BASE_IDLE,
  generation: 3,
  hasRun: true,
  cliMissing: true,
  recheckEligible: false,
  statusLabel: "RigLock: UNAVAILABLE",
  snapshot: {
    ...BASE_IDLE.snapshot,
    status: "unavailable",
    unavailable_reason: "RigLock CLI not found on PATH.",
  },
  error: "RigLock CLI not found on PATH.",
};

export default defineCheck({
  idle: {
    requests: {
      "riglock.getState": BASE_IDLE,
      "riglock.refresh": BASE_IDLE,
    },
  },
  failWithUnverifiedLedger: {
    requests: {
      "riglock.getState": FAIL_WITH_UNVERIFIED,
      "riglock.refresh": FAIL_WITH_UNVERIFIED,
      "riglock.openViolation": { opened: true },
    },
  },
  cliUnavailable: {
    requests: {
      "riglock.getState": CLI_MISSING,
      "riglock.refresh": CLI_MISSING,
    },
  },
});
