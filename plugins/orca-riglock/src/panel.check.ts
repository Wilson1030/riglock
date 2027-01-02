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

const BOOTSTRAP_INSTALLING = {
  ...BASE_IDLE,
  generation: 4,
  hasRun: false,
  snapshot: null,
  statusLabel: "RigLock: Installing v0.6.1...",
  bootstrap: {
    phase: "installing",
    version: "0.6.1",
    message: "Installing v0.6.1...",
    errorCode: null,
    errorDetail: null,
    pythonCommandHint: null,
    installSource: "none",
    upgradeOffer: null,
  },
};

const PYTHON_MISSING = {
  ...BASE_IDLE,
  generation: 5,
  hasRun: false,
  cliMissing: true,
  recheckEligible: false,
  snapshot: null,
  statusLabel: "RigLock: Needs Python 3.10+",
  bootstrap: {
    phase: "python_missing",
    version: null,
    message: "Python 3.10+ is required to run RigLock.",
    errorCode: null,
    errorDetail: null,
    pythonCommandHint: "winget install Python.Python.3.12",
    installSource: "none",
    upgradeOffer: null,
  },
};

const BOOTSTRAP_ERROR = {
  ...BASE_IDLE,
  generation: 6,
  hasRun: false,
  cliMissing: true,
  recheckEligible: false,
  snapshot: null,
  statusLabel: "RigLock: Bootstrap Failed",
  bootstrap: {
    phase: "error",
    version: "0.6.1",
    message: "Bootstrap failed (checksum_mismatch).",
    errorCode: "checksum_mismatch",
    errorDetail: "SHA-256 verification failed for riglock-v0.6.1.zip.",
    pythonCommandHint: null,
    installSource: "none",
    upgradeOffer: null,
  },
};

const UPGRADE_OFFER = {
  ...BASE_IDLE,
  generation: 7,
  bootstrap: {
    phase: "ready",
    version: "0.6.0",
    message: "Ready",
    errorCode: null,
    errorDetail: null,
    pythonCommandHint: null,
    installSource: "managed",
    upgradeOffer: {
      currentVersion: "0.6.0",
      targetVersion: "0.7.0",
    },
  },
};

const PLUGIN_APPROVAL_REQUIRED = {
  ...BASE_IDLE,
  generation: 8,
  pluginSync: {
    status: "approval_required",
    pluginKey: "wilson1030.riglock",
    currentVersion: "0.2.0",
    targetVersion: "0.3.0",
    approvalRequired: true,
    approvalCommand: "orca plugin update wilson1030.riglock --approve ap1-example",
    approvalGrants: ["storage:own"],
    consecutiveFailures: 0,
    lastFailedTargetVersion: null,
    lastCheckedAt: 1767200000000,
    lastUpdatedAt: null,
    lastAttemptAt: 1767200000000,
    backoffUntil: null,
    lastError: null,
  },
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
  bootstrapInstalling: {
    requests: {
      "riglock.getState": BOOTSTRAP_INSTALLING,
    },
  },
  pythonMissing: {
    requests: {
      "riglock.getState": PYTHON_MISSING,
      "riglock.retryBootstrap": PYTHON_MISSING.bootstrap,
    },
  },
  bootstrapError: {
    requests: {
      "riglock.getState": BOOTSTRAP_ERROR,
      "riglock.retryBootstrap": BOOTSTRAP_ERROR.bootstrap,
    },
  },
  coreUpgradeOffer: {
    requests: {
      "riglock.getState": UPGRADE_OFFER,
      "riglock.upgradeCore": {
        ...UPGRADE_OFFER.bootstrap,
        version: "0.7.0",
        upgradeOffer: null,
      },
    },
  },
  pluginApprovalRequired: {
    requests: {
      "riglock.getState": PLUGIN_APPROVAL_REQUIRED,
    },
  },
});
