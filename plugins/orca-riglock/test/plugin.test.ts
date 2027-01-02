import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, readdir, rename, rm, symlink, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, it } from "node:test";
import { deflateRawSync, gzipSync } from "node:zlib";
import {
  GITHUB_RELEASES_API,
  MANAGED_MARKER,
  MANAGED_MARKER_VALUE,
  RIGLOCK_MODULE_BOOTSTRAP,
  acquireUpdaterLock,
  buildRigLockCliArgs,
  clearPythonProbeCache,
  ensureRigLockReady,
  extractArchiveSafe,
  fetchRemoteReleaseSelectionDetailed,
  findEnclosingGitRoot,
  hasRigLockOnPath,
  installCoreArchive,
  isPinnedBlocking,
  pickProxyUrl,
  probePython,
  runCoreAutoSync,
  selectReleaseVersions,
  shouldBypassProxy,
} from "../src/bootstrap.js";
import {
  buildScrubbedEnv,
  defaultExecutor,
  resolveCliInvocation,
  runSnapshotCli,
  runStatsHtmlReportCli,
} from "../src/cliRunner.js";
import {
  GITHUB_REPO_URL,
  INSTALL_RELEASE_URL,
  MAX_REPORT_BRIDGE_BYTES,
  SNAPSHOT_SCHEMA,
  isSafeRepoRelativePath,
  parseSnapshotJson,
  type RigLockSnapshot,
} from "../src/protocol.js";

async function mkCanonicalTemp(prefix: string): Promise<string> {
  return realpathSync.native(await mkdtemp(join(tmpdir(), prefix)));
}
import {
  PLUGIN_BACKOFF_SCHEDULE_MS,
  PLUGIN_ID,
  PLUGIN_KEY_DEFAULT,
  PLUGIN_MANUAL_UPDATE_HINT,
  PLUGIN_MANIFEST_API,
  PLUGIN_MAX_CONSECUTIVE_FAILURES,
  PLUGIN_PREFLIGHT_COOLDOWN_MS,
  PLUGIN_RESTART_COOLDOWN_MS,
  PLUGIN_RUNNER_REL,
  PLUGIN_SYNC_COOLDOWN_MS,
  PLUGIN_SYNC_STATE_FILE,
  PLUGIN_UPDATER_LOCK_FILE,
  acquirePluginLock,
  buildTrampolineEnv,
  buildTrampolineScript,
  getPluginSyncStatePath,
  isValidPluginKey,
  parseInstalledPluginFromList,
  readPluginSyncState,
  releasePluginLock,
  resolveOrcaExecutable,
  runPluginAutoSync,
  sanitizeSecretError,
  writeTrampolineScript,
  type TrampolineSpawnOptions,
} from "../src/pluginSync.js";
import { renderStatusChip } from "../src/statusChip.js";
import activate, {
  computeNextPluginSyncDelayMs,
  configureWorkerForTests,
  deactivate,
  type OrcaWorkerLike,
} from "../src/worker.js";

const DEMO_ROOT = process.platform === "win32" ? "C:\\repo\\demo" : "/repo/demo";
const DEMO_OTHER_ROOT = process.platform === "win32" ? "C:\\repo\\other" : "/repo/other";
const CLI_TEST_ROOT = process.platform === "win32" ? "C:\\repo" : "/repo";

function makeSnapshot(overrides: Partial<RigLockSnapshot> = {}): RigLockSnapshot {
  return {
    schema: SNAPSHOT_SCHEMA,
    repo_root: DEMO_ROOT,
    observed_at: "2026-12-31T15:00:00Z",
    head: "a".repeat(40),
    unborn_head: false,
    staged_fingerprint: "b".repeat(64),
    policy_fingerprint: "c".repeat(64),
    scope: "staged",
    staged_files: 1,
    checked_files: 1,
    status: "pass",
    violation_count: 0,
    violations: [],
    remaining_violations: 0,
    unavailable_reason: null,
    ...overrides,
  };
}

function createFakeOrca(
  workspaces: Array<{ id: string; name?: string; path: string; hostId?: string | null }>,
  initialFocusId: string | null = null,
) {
  const panelHandlers = new Map<string, (input: unknown, ctx?: { readonly signal?: AbortSignal }) => unknown>();
  const commandHandlers = new Map<string, () => unknown>();
  const eventHandlers = new Map<string, Array<(payload: unknown) => unknown>>();
  const posted: Array<{ event: string; payload: unknown }> = [];
  const calls: Array<{ method: string; params: unknown }> = [];
  const logs: string[] = [];

  const orca: OrcaWorkerLike = {
    host: {
      has: (m) =>
        [
          "workspace.readContext",
          "workspace.list",
          "statusBar.update",
          "editor.open",
          "notifications.show",
        ].includes(m),
      call: async (method, params) => {
        calls.push({ method, params });
        if (method === "workspace.readContext") return { workspaceId: initialFocusId };
        if (method === "workspace.list") return { workspaces };
        if (method === "editor.open") return { opened: true };
        if (method === "notifications.show") return { delivered: true };
        return { ok: true };
      },
    },
    panels: {
      handle: (name, handler) => {
        panelHandlers.set(name, handler);
        return { dispose: () => { panelHandlers.delete(name); } };
      },
      post: (event, payload) => { posted.push({ event, payload }); },
    },
    commands: {
      register: (id, handler) => {
        commandHandlers.set(id, handler);
        return { dispose: () => { commandHandlers.delete(id); } };
      },
    },
    events: {
      on: (event, handler) => {
        const list = eventHandlers.get(event) ?? [];
        list.push(handler);
        eventHandlers.set(event, list);
        return { dispose: () => undefined };
      },
    },
    log: (msg) => { logs.push(msg); },
  };

  return {
    orca,
    panelHandlers,
    commandHandlers,
    posted,
    calls,
    logs,
    emit: (event: string, payload: unknown) => {
      for (const h of eventHandlers.get(event) ?? []) h(payload);
    },
    request: async (name: string, input?: unknown, ctx?: { readonly signal?: AbortSignal }) => {
      const h = panelHandlers.get(name);
      assert.ok(h, `Missing handler for ${name}`);
      return await h(input, ctx);
    },
    flush: () => new Promise((r) => setTimeout(r, 20)),
  };
}

describe("protocol parser & safety helpers", () => {
  it("parses all valid statuses matching exit codes and rejects mismatches", () => {
    const valid: Array<[Partial<RigLockSnapshot>, number]> = [
      [{ status: "idle", staged_files: 0, checked_files: 0 }, 0],
      [{ status: "pass", staged_files: 1, checked_files: 1 }, 0],
      [
        {
          status: "fail",
          staged_files: 1,
          checked_files: 1,
          violation_count: 1,
          violations: [{ rule: "R1", path: "a.py", line: 1, message: "m", fix_hint: "" }],
        },
        1,
      ],
      [{ status: "stale", staged_files: 1, checked_files: 1 }, 2],
      [{ status: "unavailable", staged_files: 0, checked_files: 0 }, 2],
    ];
    for (const [overrides, exitCode] of valid) {
      const parsed = parseSnapshotJson(JSON.stringify(makeSnapshot(overrides)), exitCode, "/fb");
      assert.equal(parsed.error, null);
      assert.equal(parsed.snapshot.status, overrides.status);
    }

    const mismatch = parseSnapshotJson(JSON.stringify(makeSnapshot({ status: "pass" })), 1, "/fb");
    assert.ok(mismatch.error);
    assert.equal(mismatch.snapshot.status, "unavailable");

    const badSchema = parseSnapshotJson(JSON.stringify({ schema: "riglock-old-v0" }), 0, "/fb");
    assert.ok(badSchema.error);
    assert.equal(badSchema.snapshot.status, "unavailable");

    const empty = parseSnapshotJson("   ", 0, "/fb");
    assert.ok(empty.error);
    assert.equal(empty.snapshot.status, "unavailable");
  });

  it("validates safe repo-relative paths and fixed HTTPS constants", () => {
    assert.equal(isSafeRepoRelativePath("src/app.py"), true);
    assert.equal(isSafeRepoRelativePath("../escape.py"), false);
    assert.equal(isSafeRepoRelativePath("/etc/passwd"), false);
    assert.equal(isSafeRepoRelativePath("C:\\Windows\\win.ini"), false);
    assert.equal(isSafeRepoRelativePath("a/../../b.py"), false);
    assert.equal(isSafeRepoRelativePath("."), false);
    assert.equal(isSafeRepoRelativePath(""), false);
    assert.equal(GITHUB_REPO_URL, "https://github.com/Wilson1030/riglock");
    assert.equal(INSTALL_RELEASE_URL, "https://github.com/Wilson1030/riglock/releases/tag/v0.6.0");
  });

  it("scrubs secrets, retains key-file paths, and enforces no-auto-update env vars", () => {
    const env = buildScrubbedEnv({
      PATH: "/usr/bin",
      OPENAI_API_KEY: "sk-secret",
      GITHUB_TOKEN: "ghp_secret",
      MY_CUSTOM_SECRET: "nope",
      RIGLOCK_HMAC_SECRET: "nope",
      RIGLOCK_HMAC_KEY_FILE: "/etc/riglock/hmac.key",
      PED_HMAC_KEY_FILE: "/etc/ped/hmac.key",
      LANG: "en_US.UTF-8",
    });
    assert.equal(env.PATH, "/usr/bin");
    assert.equal(env.LANG, "en_US.UTF-8");
    assert.equal(env.OPENAI_API_KEY, undefined);
    assert.equal(env.GITHUB_TOKEN, undefined);
    assert.equal(env.MY_CUSTOM_SECRET, undefined);
    assert.equal(env.RIGLOCK_HMAC_SECRET, undefined);
    assert.equal(env.RIGLOCK_HMAC_KEY_FILE, "/etc/riglock/hmac.key");
    assert.equal(env.PED_HMAC_KEY_FILE, "/etc/ped/hmac.key");
    assert.equal(env.RIGLOCK_NO_UPDATE_CHECK, "1");
    assert.equal(env.RIGLOCK_NO_AUTO_UPDATE, "1");
    assert.equal(env.PYTHONDONTWRITEBYTECODE, "1");
  });

  it("rejects contradictory PASS payloads, repo_root mismatches, and contradictory details", () => {
    const wrongRoot = parseSnapshotJson(
      JSON.stringify(makeSnapshot({ repo_root: DEMO_OTHER_ROOT })),
      0,
      DEMO_ROOT,
      DEMO_ROOT,
    );
    assert.equal(wrongRoot.snapshot.status, "unavailable");
    assert.match(wrongRoot.error ?? "", /repo_root mismatch/);

    const zeroCheckedPass = parseSnapshotJson(
      JSON.stringify(makeSnapshot({ status: "pass", staged_files: 0, checked_files: 0 })),
      0,
      DEMO_ROOT,
      DEMO_ROOT,
    );
    assert.equal(zeroCheckedPass.snapshot.status, "unavailable");

    const checkedGtStaged = parseSnapshotJson(
      JSON.stringify(makeSnapshot({ status: "pass", staged_files: 1, checked_files: 2 })),
      0,
      DEMO_ROOT,
      DEMO_ROOT,
    );
    assert.equal(checkedGtStaged.snapshot.status, "unavailable");

    const idleNonZero = parseSnapshotJson(
      JSON.stringify(makeSnapshot({ status: "idle", staged_files: 1, checked_files: 0 })),
      0,
      DEMO_ROOT,
      DEMO_ROOT,
    );
    assert.equal(idleNonZero.snapshot.status, "unavailable");

    const failZeroViol = parseSnapshotJson(
      JSON.stringify(makeSnapshot({ status: "fail", violation_count: 0 })),
      1,
      DEMO_ROOT,
      DEMO_ROOT,
    );
    assert.equal(failZeroViol.snapshot.status, "unavailable");

    const badLedger = parseSnapshotJson(
      JSON.stringify(
        makeSnapshot({
          status: "pass",
          ledger: {
            observed_at: "2026-12-31T15:00:00Z",
            source_status: "ok",
            ledger_verified: false,
            event_count: 1,
            error: null,
          },
        }),
      ),
      0,
      DEMO_ROOT,
      DEMO_ROOT,
    );
    assert.equal(badLedger.snapshot.status, "unavailable");
    assert.match(badLedger.error ?? "", /Contradictory ledger/);

    const badRemaining = parseSnapshotJson(
      JSON.stringify(makeSnapshot({ status: "fail", violation_count: 2, remaining_violations: 0 })),
      1,
      DEMO_ROOT,
      DEMO_ROOT,
    );
    assert.equal(badRemaining.snapshot.status, "unavailable");

    if (process.platform !== "win32") {
      const backslashDiff = parseSnapshotJson(
        JSON.stringify(makeSnapshot({ repo_root: "/a\\b" })),
        0,
        "/a/b",
        "/a/b",
      );
      assert.equal(backslashDiff.snapshot.status, "unavailable");
      assert.match(backslashDiff.error ?? "", /repo_root mismatch/);

      const rootVsOther = parseSnapshotJson(
        JSON.stringify(makeSnapshot({ repo_root: "/other" })),
        0,
        "/",
        "/",
      );
      assert.equal(rootVsOther.snapshot.status, "unavailable");

      const rootExact = parseSnapshotJson(
        JSON.stringify(makeSnapshot({ repo_root: "/" })),
        0,
        "/",
        "/",
      );
      assert.equal(rootExact.snapshot.status, "pass");
    }

    const emptyExpected = parseSnapshotJson(
      JSON.stringify(makeSnapshot({ repo_root: "" })),
      0,
      "/repo/demo",
      "",
    );
    assert.equal(emptyExpected.snapshot.status, "unavailable");

    const relRoot = parseSnapshotJson(
      JSON.stringify(makeSnapshot({ repo_root: "relative/repo" })),
      0,
      "relative/repo",
      "relative/repo",
    );
    assert.equal(relRoot.snapshot.status, "unavailable");

    // Audit 96c2246 #3: reject empty and relative repo_root even when expectedRoot is omitted.
    for (const badRoot of ["", "relative"]) {
      const noExpected = parseSnapshotJson(
        JSON.stringify(makeSnapshot({ repo_root: badRoot })),
        0,
        DEMO_ROOT,
      );
      assert.equal(noExpected.snapshot.status, "unavailable", `badRoot=${JSON.stringify(badRoot)}`);
      assert.match(noExpected.error ?? "", /non-empty absolute/);
    }
  });

  it("resolves Windows .cmd shim without shell and fails closed without backing script", async () => {
    const root = await mkCanonicalTemp("riglock-shim-");
    try {
      const binDir = join(root, "node_modules", ".bin");
      const jsPath = join(root, "node_modules", "@wilson1030", "riglock", "bin", "riglock.js");
      await mkdir(binDir, { recursive: true });
      await mkdir(join(root, "node_modules", "@wilson1030", "riglock", "bin"), { recursive: true });
      await writeFile(jsPath, "// stub\n", "utf8");
      const cmdPath = join(binDir, "riglock.cmd");
      await writeFile(cmdPath, `@"%dp0%\\..\\@wilson1030\\riglock\\bin\\riglock.js" %*\r\n`, "utf8");

      const ok = resolveCliInvocation(cmdPath, [], {}, "win32");
      assert.equal(ok.command, process.execPath);
      assert.deepEqual(ok.prefixArgs, [jsPath]);
      assert.equal(ok.missing, false);

      const brokenShim = join(root, "broken.cmd");
      await writeFile(brokenShim, "@echo off\r\n", "utf8");
      const bad = resolveCliInvocation(brokenShim, [], {}, "win32");
      assert.equal(bad.command, null);
      assert.equal(bad.missing, true);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("statusChip", () => {
  it("keeps honest tooltip and flags unverified ledger independently", () => {
    const idleChip = renderStatusChip(null, false);
    assert.equal(idleChip.text, "RigLock: IDLE");
    assert.equal(idleChip.tooltip, "RigLock last staged check. Click to refresh.");

    const failUnv = renderStatusChip(
      makeSnapshot({
        status: "fail",
        violation_count: 3,
        ledger: {
          observed_at: "2026-12-31T15:00:00Z",
          source_status: "unverified",
          ledger_verified: false,
          event_count: null,
          error: "bad mac",
        },
      }),
      true,
    );
    assert.equal(failUnv.text, "RigLock: FAIL (3) [UNVERIFIED]");
    assert.equal(failUnv.tone, "danger");
    assert.equal(failUnv.tooltip, "RigLock last staged check. Click to refresh.");
  });
});

describe("cliRunner snapshot and HTML report", () => {
  it("passes --details only when requested and handles truncation/timeout", async () => {
    const seenArgs: Array<readonly string[]> = [];
    const snap = await runSnapshotCli(CLI_TEST_ROOT, {
      cliCommand: process.execPath,
      exec: async (_cmd, args) => {
        seenArgs.push(args);
        return {
          stdout: JSON.stringify(makeSnapshot({ repo_root: CLI_TEST_ROOT, status: "idle", staged_files: 0, checked_files: 0 })),
          stderr: "",
          exitCode: 0,
          timedOut: false,
          truncated: false,
          spawnError: null,
        };
      },
    });
    assert.equal(snap.snapshot.status, "idle");
    assert.equal(seenArgs[0]?.includes("--details"), false);

    await runSnapshotCli(CLI_TEST_ROOT, {
      cliCommand: process.execPath,
      details: true,
      exec: async (_cmd, args) => {
        seenArgs.push(args);
        return {
          stdout: JSON.stringify(makeSnapshot({ repo_root: CLI_TEST_ROOT, status: "pass" })),
          stderr: "",
          exitCode: 0,
          timedOut: false,
          truncated: false,
          spawnError: null,
        };
      },
    });
    assert.equal(seenArgs[1]?.includes("--details"), true);

    const truncated = await runSnapshotCli("/repo", {
      cliCommand: process.execPath,
      exec: async () => ({
        stdout: "",
        stderr: "",
        exitCode: null,
        timedOut: false,
        truncated: true,
        spawnError: null,
      }),
    });
    assert.equal(truncated.snapshot.status, "unavailable");
    assert.match(truncated.error ?? "", /2 MiB/);
  });

  it("HTML report requires exit 0 + ledger_verified=true, deletes temp files, and enforces < 1 MiB cap", async () => {
    let seenPath = "";
    const okRes = await runStatsHtmlReportCli("/repo", {
      cliCommand: process.execPath,
      exec: async (_cmd, args) => {
        seenPath = args[args.indexOf("--html") + 1] ?? "";
        await writeFile(seenPath, "<html><body>ok</body></html>", "utf8");
        return {
          stdout: JSON.stringify({ ledger_verified: true }),
          stderr: "",
          exitCode: 0,
          timedOut: false,
          truncated: false,
          spawnError: null,
        };
      },
    });
    assert.equal(okRes.status, "ok");
    assert.equal(okRes.html, "<html><body>ok</body></html>");
    assert.equal(existsSync(seenPath), false, "temp HTML file must be deleted after read");

    let unvPath = "";
    const unvRes = await runStatsHtmlReportCli("/repo", {
      cliCommand: process.execPath,
      exec: async (_cmd, args) => {
        unvPath = args[args.indexOf("--html") + 1] ?? "";
        await writeFile(unvPath, "<html>bad</html>", "utf8");
        return {
          stdout: JSON.stringify({ ledger_verified: false }),
          stderr: "",
          exitCode: 1,
          timedOut: false,
          truncated: false,
          spawnError: null,
        };
      },
    });
    assert.equal(unvRes.status, "unverified");
    assert.equal(unvRes.html, undefined);
    assert.equal(existsSync(unvPath), false, "unverified temp HTML file must be deleted");

    const bigRes = await runStatsHtmlReportCli("/repo", {
      cliCommand: process.execPath,
      exec: async (_cmd, args) => {
        const p = args[args.indexOf("--html") + 1] ?? "";
        await writeFile(p, "x".repeat(MAX_REPORT_BRIDGE_BYTES + 16), "utf8");
        return {
          stdout: JSON.stringify({ ledger_verified: true }),
          stderr: "",
          exitCode: 0,
          timedOut: false,
          truncated: false,
          spawnError: null,
        };
      },
    });
    assert.equal(bigRes.status, "too_large");
  });
});

describe("worker lifecycle, dedup, safe editor.open, and opt-in recheck", () => {
  afterEach(() => {
    deactivate();
  });

  it("runs zero CLI on activate, focus switch, panel getState, and same-workspace terminal change", async () => {
    const wsDir = await mkCanonicalTemp("riglock-ws-");
    try {
      let cliCalls = 0;
      configureWorkerForTests({
        cliCommand: process.execPath,
        exec: async () => {
          cliCalls += 1;
          return {
            stdout: JSON.stringify(makeSnapshot({ status: "idle", staged_files: 0, checked_files: 0 })),
            stderr: "",
            exitCode: 0,
            timedOut: false,
            truncated: false,
            spawnError: null,
          };
        },
      });
      const fake = createFakeOrca([{ id: "ws-1", name: "alpha", path: wsDir, hostId: "local" }], "ws-1");
      activate(fake.orca);
      await fake.request("riglock.getState");
      fake.emit("workspace.changed", { context: { workspaceId: "ws-1" } });
      await fake.flush();
      const postedAfterFirst = fake.posted.length;
      // Same-workspace terminal open/close/rename re-emits same (workspaceId, canonicalRoot)
      fake.emit("workspace.changed", { context: { workspaceId: "ws-1" } });
      await fake.flush();
      assert.equal(cliCalls, 0);
      assert.equal(fake.posted.length, postedAfterFirst);
      deactivate();
    } finally {
      await rm(wsDir, { recursive: true, force: true });
    }
  });

  it("drops late A->B->A responses and refuses remote workspaces", async () => {
    const dirA = await mkCanonicalTemp("riglock-a-");
    const dirB = await mkCanonicalTemp("riglock-b-");
    try {
      let releaseFirst!: () => void;
      const firstGate = new Promise<void>((r) => { releaseFirst = r; });
      let callCount = 0;
      configureWorkerForTests({
        cliCommand: process.execPath,
        exec: async () => {
          callCount += 1;
          if (callCount === 1) await firstGate;
          return {
            stdout: JSON.stringify(
              makeSnapshot({
                repo_root: dirA,
                status: callCount === 1 ? "fail" : "pass",
                violation_count: callCount === 1 ? 2 : 0,
              }),
            ),
            stderr: "",
            exitCode: callCount === 1 ? 1 : 0,
            timedOut: false,
            truncated: false,
            spawnError: null,
          };
        },
      });
      const fake = createFakeOrca(
        [
          { id: "ws-a", name: "A", path: dirA, hostId: "local" },
          { id: "ws-b", name: "B", path: dirB, hostId: "local" },
          { id: "ws-r", name: "R", path: dirB, hostId: "ssh:box" },
        ],
        "ws-a",
      );
      activate(fake.orca);
      const pendingA1 = fake.request("riglock.refresh", { details: false });
      await fake.flush();
      fake.emit("workspace.changed", { context: { workspaceId: "ws-b" } });
      await fake.flush();
      fake.emit("workspace.changed", { context: { workspaceId: "ws-a" } });
      await fake.flush();
      releaseFirst();
      await pendingA1;
      const stateAfterStale = (await fake.request("riglock.getState")) as { snapshot: RigLockSnapshot | null };
      assert.equal(stateAfterStale.snapshot, null, "stale response from old generation must be dropped");

      // Remote workspace refused
      fake.emit("workspace.changed", { context: { workspaceId: "ws-r" } });
      await fake.flush();
      const remoteView = (await fake.request("riglock.refresh", { details: false })) as { error: string | null };
      assert.match(remoteView.error ?? "", /No focused local workspace/);
      deactivate();
    } finally {
      await rm(dirA, { recursive: true, force: true });
      await rm(dirB, { recursive: true, force: true });
    }
  });

  it("enforces safe editor.open checks including symlink escapes, traversal, directories, and stale generation", async () => {
    const repoDir = await mkCanonicalTemp("riglock-open-");
    const outsideDir = await mkCanonicalTemp("riglock-outside-");
    try {
      await mkdir(join(repoDir, "src"), { recursive: true });
      await writeFile(join(repoDir, "src", "ok.py"), "x = 1\n", "utf8");
      await writeFile(join(outsideDir, "secret.txt"), "nope\n", "utf8");
      const linkPath = join(repoDir, "src", "escape.py");
      let symlinkCreated = false;
      try {
        await symlink(join(outsideDir, "secret.txt"), linkPath);
        symlinkCreated = true;
      } catch {
        // Windows without developer mode may disallow file symlinks
      }

      const violations = [
        { rule: "R1", path: "src/ok.py", line: 1, message: "ok", fix_hint: "" },
        { rule: "R2", path: "../outside/secret.txt", line: 1, message: "trav", fix_hint: "" },
        { rule: "R3", path: "src", line: 1, message: "dir", fix_hint: "" },
        { rule: "R4", path: "src/missing.py", line: 1, message: "miss", fix_hint: "" },
        ...(symlinkCreated ? [{ rule: "R5", path: "src/escape.py", line: 1, message: "sym", fix_hint: "" }] : []),
      ];

      configureWorkerForTests({
        cliCommand: process.execPath,
        exec: async () => ({
          stdout: JSON.stringify(
            makeSnapshot({
              repo_root: repoDir,
              status: "fail",
              violation_count: violations.length,
              violations,
            }),
          ),
          stderr: "",
          exitCode: 1,
          timedOut: false,
          truncated: false,
          spawnError: null,
        }),
      });

      const fake = createFakeOrca([{ id: "ws-o", name: "open", path: repoDir, hostId: "local" }], "ws-o");
      activate(fake.orca);
      const view = (await fake.request("riglock.refresh", { details: false })) as { generation: number };

      const stale = (await fake.request("riglock.openViolation", { generation: view.generation - 1, violationIndex: 0 })) as { opened: boolean };
      assert.equal(stale.opened, false);

      const ok = (await fake.request("riglock.openViolation", { generation: view.generation, violationIndex: 0 })) as { opened: boolean };
      assert.equal(ok.opened, true);
      const openCalls = fake.calls.filter((c) => c.method === "editor.open");
      assert.equal(openCalls.length, 1);
      assert.deepEqual(openCalls[0]?.params, { workspaceId: "ws-o", path: "src/ok.py" });

      for (let i = 1; i < violations.length; i += 1) {
        const res = (await fake.request("riglock.openViolation", { generation: view.generation, violationIndex: i })) as { opened: boolean };
        assert.equal(res.opened, false, `violation ${i} (${violations[i]?.path}) must be refused`);
      }
      assert.equal(fake.calls.filter((c) => c.method === "editor.open").length, 1);
      deactivate();
    } finally {
      await rm(repoDir, { recursive: true, force: true });
      await rm(outsideDir, { recursive: true, force: true });
    }
  });

  it("notifies ONCE on opt-in exact-workspace idle/pass -> fail transition and resets on switch", async () => {
    const repoDir = await mkCanonicalTemp("riglock-recheck-");
    try {
      const sequence: Array<{ status: RigLockSnapshot["status"]; count: number; exit: number }> = [
        { status: "pass", count: 0, exit: 0 }, // baseline on enable (no notif)
        { status: "fail", count: 2, exit: 1 }, // pass -> fail (NOTIF #1!)
        { status: "fail", count: 3, exit: 1 }, // consecutive fail (silent)
        { status: "stale", count: 0, exit: 2 }, // stale (silent)
        { status: "pass", count: 0, exit: 0 }, // recovery (silent)
        { status: "fail", count: 1, exit: 1 }, // pass -> fail again (NOTIF #2!)
      ];
      let idx = 0;
      configureWorkerForTests({
        cliCommand: process.execPath,
        exec: async () => {
          const item = sequence[Math.min(idx, sequence.length - 1)]!;
          idx += 1;
          return {
            stdout: JSON.stringify(
              makeSnapshot({
                repo_root: repoDir,
                status: item.status,
                violation_count: item.count,
                violations: item.count
                  ? [{ rule: "R1", path: "secret/path.py", line: 1, message: "m", fix_hint: "" }]
                  : [],
                remaining_violations: Math.max(0, item.count - 1),
              }),
            ),
            stderr: "",
            exitCode: item.exit,
            timedOut: false,
            truncated: false,
            spawnError: null,
          };
        },
      });
      const fake = createFakeOrca([{ id: "ws-rc", name: "proj-x", path: repoDir, hostId: "local" }], "ws-rc");
      activate(fake.orca);
      const initView = (await fake.request("riglock.refresh", { details: false })) as { generation: number };
      idx = 0; // align baseline
      const enabled = (await fake.request("riglock.setRecheck", { enabled: true, generation: initView.generation })) as { enabled: boolean };
      assert.equal(enabled.enabled, true);

      const baseTs = Date.now() + 1000;
      // Missing workspaceListId or mismatched workspaceListId must be ignored
      fake.emit("agent.status.changed", { state: "done", paneKey: "p0", receivedAt: baseTs + 1 });
      fake.emit("agent.status.changed", { state: "done", workspaceListId: "other-ws", paneKey: "p0", receivedAt: baseTs + 2 });
      await fake.flush();
      assert.equal(fake.calls.filter((c) => c.method === "notifications.show").length, 0);

      // Exact match -> pass -> fail triggers notif #1; duplicate ignored
      fake.emit("agent.status.changed", { state: "done", workspaceListId: "ws-rc", paneKey: "p1", receivedAt: baseTs + 10 });
      fake.emit("agent.status.changed", { state: "done", workspaceListId: "ws-rc", paneKey: "p1", receivedAt: baseTs + 10 });
      await fake.flush();
      // Consecutive fail -> silent
      fake.emit("agent.status.changed", { state: "done", workspaceListId: "ws-rc", paneKey: "p1", receivedAt: baseTs + 20 });
      await fake.flush();
      // Stale -> silent and resets baseline
      fake.emit("agent.status.changed", { state: "done", workspaceListId: "ws-rc", paneKey: "p1", receivedAt: baseTs + 30 });
      await fake.flush();
      // Pass -> silent and re-establishes baseline
      fake.emit("agent.status.changed", { state: "done", workspaceListId: "ws-rc", paneKey: "p1", receivedAt: baseTs + 40 });
      await fake.flush();
      // Pass -> fail -> notif #2
      fake.emit("agent.status.changed", { state: "done", workspaceListId: "ws-rc", paneKey: "p1", receivedAt: baseTs + 50 });
      await fake.flush();

      const notifs = fake.calls.filter((c) => c.method === "notifications.show");
      assert.equal(notifs.length, 2);
      const body1 = String((notifs[0]?.params as { body?: string })?.body ?? "");
      assert.match(body1, /proj-x/);
      assert.match(body1, /2 staged violation/);
      assert.doesNotMatch(body1, /secret\/path\.py/);

      // Check dir cleanup sanity
      const entries = await readdir(repoDir);
      assert.deepEqual(entries, []);
      deactivate();
    } finally {
      await rm(repoDir, { recursive: true, force: true });
    }
  });

  it("B3: advances generation on same-workspace refresh and invalidates focus synchronously while workspace.list is pending", async () => {
    const dirA = await mkCanonicalTemp("riglock-b3a-");
    const dirB = await mkCanonicalTemp("riglock-b3b-");
    try {
      await writeFile(join(dirA, "old.py"), "x\n", "utf8");
      await writeFile(join(dirA, "new.py"), "y\n", "utf8");
      let currentFile = "old.py";
      configureWorkerForTests({
        cliCommand: process.execPath,
        exec: async () => ({
          stdout: JSON.stringify(
            makeSnapshot({
              repo_root: dirA,
              status: "fail",
              violation_count: 1,
              violations: [{ rule: "R1", path: currentFile, line: 1, message: "m", fix_hint: "" }],
            }),
          ),
          stderr: "",
          exitCode: 1,
          timedOut: false,
          truncated: false,
          spawnError: null,
        }),
      });
      let pendingList: Promise<unknown> | null = null;
      const listPayload = {
        workspaces: [
          { id: "ws-a", name: "A", path: dirA, hostId: "local" },
          { id: "ws-b", name: "B", path: dirB, hostId: "local" },
        ],
      };
      const fake = createFakeOrca(listPayload.workspaces, "ws-a");
      const origCall = fake.orca.host.call;
      const wrappedOrca: OrcaWorkerLike = {
        ...fake.orca,
        host: {
          has: fake.orca.host.has,
          call: async (method, params) => {
            if (method === "workspace.list" && pendingList) return pendingList;
            return origCall(method, params);
          },
        },
      };
      activate(wrappedOrca);
      const v1 = (await fake.request("riglock.refresh", { details: false })) as { generation: number };
      currentFile = "new.py";
      const v2 = (await fake.request("riglock.refresh", { details: false })) as { generation: number };
      assert.ok(v2.generation > v1.generation, "same-workspace refresh must advance generation");

      const staleOpen = (await fake.request("riglock.openViolation", {
        generation: v1.generation,
        violationIndex: 0,
      })) as { opened: boolean };
      assert.equal(staleOpen.opened, false);
      assert.equal(fake.calls.filter((c) => c.method === "editor.open").length, 0);

      let resolveList!: (val: unknown) => void;
      pendingList = new Promise((r) => { resolveList = r; });
      fake.emit("workspace.changed", { context: { workspaceId: "ws-b" } });
      const midSwitchOpen = (await fake.request("riglock.openViolation", {
        generation: v2.generation,
        violationIndex: 0,
      })) as { opened: boolean };
      assert.equal(midSwitchOpen.opened, false);
      assert.equal(fake.calls.filter((c) => c.method === "editor.open").length, 0);
      resolveList(listPayload);
      await fake.flush();
    } finally {
      await rm(dirA, { recursive: true, force: true });
      await rm(dirB, { recursive: true, force: true });
    }
  });

  it("B4: resets baseline on STALE, rejects pre-opt-in done events, and rejects relative PATH entries", async () => {
    const repoDir = await mkCanonicalTemp("riglock-b4-");
    const relBin = await mkdtemp(join(process.cwd(), "tmp-rel-path-"));
    try {
      await writeFile(join(relBin, process.platform === "win32" ? "riglock.exe" : "riglock"), "stub", {
        encoding: "utf8",
        mode: 0o755,
      });
      const relDir = relBin.slice(process.cwd().length + 1);
      const resolved = resolveCliInvocation("riglock", [], { PATH: relDir });
      assert.equal(resolved.command, null, "relative PATH entries must be rejected");
      assert.equal(resolved.missing, true);

      const seq: Array<{ status: RigLockSnapshot["status"]; count: number; exit: number }> = [
        { status: "pass", count: 0, exit: 0 }, // baseline
        { status: "stale", count: 0, exit: 2 }, // clears baseline
        { status: "fail", count: 1, exit: 1 }, // first sample after stale -> silent!
      ];
      let idx = 0;
      let execCount = 0;
      configureWorkerForTests({
        cliCommand: process.execPath,
        exec: async () => {
          execCount += 1;
          const item = seq[Math.min(idx, seq.length - 1)]!;
          idx += 1;
          return {
            stdout: JSON.stringify(
              makeSnapshot({
                repo_root: repoDir,
                status: item.status,
                violation_count: item.count,
                violations: item.count
                  ? [{ rule: "R1", path: "a.py", line: 1, message: "m", fix_hint: "" }]
                  : [],
              }),
            ),
            stderr: "",
            exitCode: item.exit,
            timedOut: false,
            truncated: false,
            spawnError: null,
          };
        },
      });
      const fake = createFakeOrca([{ id: "ws-b4", name: "b4", path: repoDir, hostId: "local" }], "ws-b4");
      activate(fake.orca);
      const initView = (await fake.request("riglock.refresh", { details: false })) as { generation: number };
      idx = 0;
      await fake.request("riglock.setRecheck", { enabled: true, generation: initView.generation });
      const execAfterOptIn = execCount;

      // Delayed pre-opt-in event must not trigger CLI or notification.
      fake.emit("agent.status.changed", {
        state: "done",
        workspaceListId: "ws-b4",
        paneKey: "old",
        receivedAt: Date.now() - 60_000,
      });
      await fake.flush();
      assert.equal(execCount, execAfterOptIn);

      // PASS -> STALE -> FAIL must stay silent.
      const futureTs = Date.now() + 1000;
      fake.emit("agent.status.changed", { state: "done", workspaceListId: "ws-b4", paneKey: "p1", receivedAt: futureTs });
      await fake.flush();
      fake.emit("agent.status.changed", { state: "done", workspaceListId: "ws-b4", paneKey: "p1", receivedAt: futureTs + 10 });
      await fake.flush();
      assert.equal(fake.calls.filter((c) => c.method === "notifications.show").length, 0);
    } finally {
      await rm(repoDir, { recursive: true, force: true });
      await rm(relBin, { recursive: true, force: true });
    }
  });

  it("B6: forwards AbortSignal from panel request context into generateReport runner", async () => {
    const repoDir = await mkCanonicalTemp("riglock-b6-");
    try {
      let receivedSignal: AbortSignal | undefined;
      configureWorkerForTests({
        cliCommand: process.execPath,
        exec: async (_cmd, _args, opts) => {
          receivedSignal = opts.signal;
          return {
            stdout: JSON.stringify({ ledger_verified: true }),
            stderr: "",
            exitCode: 0,
            timedOut: Boolean(opts.signal?.aborted),
            truncated: false,
            spawnError: null,
          };
        },
      });
      const fake = createFakeOrca([{ id: "ws-b6", name: "b6", path: repoDir, hostId: "local" }], "ws-b6");
      activate(fake.orca);
      const view = (await fake.request("riglock.refresh", { details: false })) as { generation: number };

      const preAborted = new AbortController();
      preAborted.abort();
      const cancelled = (await fake.request(
        "riglock.generateReport",
        { generation: view.generation },
        { signal: preAborted.signal },
      )) as { status: string; error?: string };
      assert.equal(cancelled.status, "unavailable");
      assert.match(cancelled.error ?? "", /cancelled/i);

      const live = new AbortController();
      await fake.request("riglock.generateReport", { generation: view.generation }, { signal: live.signal });
      assert.equal(receivedSignal, live.signal);
    } finally {
      await rm(repoDir, { recursive: true, force: true });
    }
  });

  it("preserves multibyte UTF-8 characters split across stdout chunks and uses trusted cwd", async () => {
    const script =
      "const b = Buffer.from('src/你好.py', 'utf8');" +
      "process.stdout.write(b.subarray(0, 5));" +
      "setTimeout(() => process.stdout.write(b.subarray(5)), 10);";
    const res = await defaultExecutor(process.execPath, ["-e", script], {
      cwd: tmpdir(),
      timeoutMs: 5_000,
      maxOutputBytes: 1024,
    });
    assert.equal(res.exitCode, 0);
    assert.equal(res.stdout, "src/你好.py");

    let seenCwd = "";
    const fakeRepo = "/untrusted/workspace/path";
    await runSnapshotCli(fakeRepo, {
      cliCommand: process.execPath,
      exec: async (_cmd, _args, opts) => {
        seenCwd = opts.cwd;
        return {
          stdout: JSON.stringify(makeSnapshot({ repo_root: fakeRepo, status: "idle", staged_files: 0, checked_files: 0 })),
          stderr: "",
          exitCode: 0,
          timedOut: false,
          truncated: false,
          spawnError: null,
        };
      },
    });
    assert.notEqual(seenCwd, fakeRepo);
  });

  it("R1: coalesced recheckPending triggers exactly 1 follow-up on same workspace and 0 if focus switched mid-flight", async () => {
    const dirA = await mkCanonicalTemp("riglock-r1a-");
    const dirB = await mkCanonicalTemp("riglock-r1b-");
    try {
      let releaseRun!: () => void;
      let gate: Promise<void> | null = null;
      let execCount = 0;
      configureWorkerForTests({
        cliCommand: process.execPath,
        exec: async (_cmd, args) => {
          execCount += 1;
          if (gate) await gate;
          const repoArg = args[args.indexOf("--repo") + 1] ?? dirA;
          return {
            stdout: JSON.stringify(
              makeSnapshot({
                repo_root: repoArg,
                status: execCount === 4 ? "fail" : "pass",
                violation_count: execCount === 4 ? 1 : 0,
                violations: execCount === 4 ? [{ rule: "R1", path: "a.py", line: 1, message: "m", fix_hint: "" }] : [],
              }),
            ),
            stderr: "",
            exitCode: execCount === 4 ? 1 : 0,
            timedOut: false,
            truncated: false,
            spawnError: null,
          };
        },
      });
      const fake = createFakeOrca(
        [
          { id: "ws-a", name: "A", path: dirA, hostId: "local" },
          { id: "ws-b", name: "B", path: dirB, hostId: "local" },
        ],
        "ws-a",
      );
      activate(fake.orca);
      const init = (await fake.request("riglock.refresh", { details: false })) as { generation: number };
      await fake.request("riglock.setRecheck", { enabled: true, generation: init.generation });
      const baseExec = execCount;

      // Pause first overlapping refresh; emit two done events while it is in flight.
      gate = new Promise<void>((r) => { releaseRun = r; });
      const p1 = fake.request("riglock.refresh", { details: false });
      await fake.flush();
      const ts = Date.now() + 1000;
      fake.emit("agent.status.changed", { state: "done", workspaceListId: "ws-a", paneKey: "p1", receivedAt: ts });
      fake.emit("agent.status.changed", { state: "done", workspaceListId: "ws-a", paneKey: "p1", receivedAt: ts + 1 });
      gate = null;
      releaseRun();
      await p1;
      await fake.flush();
      assert.equal(execCount - baseExec, 2, "expected initial refresh + exactly 1 coalesced follow-up");
      assert.equal(fake.calls.filter((c) => c.method === "notifications.show").length, 1);

      // Pause second refresh, emit done event, then switch focus mid-flight -> 0 follow-ups.
      const beforeSwitch = execCount;
      let releaseSwitch!: () => void;
      gate = new Promise<void>((r) => { releaseSwitch = r; });
      const p2 = fake.request("riglock.refresh", { details: false });
      await fake.flush();
      fake.emit("agent.status.changed", { state: "done", workspaceListId: "ws-a", paneKey: "p2", receivedAt: ts + 10 });
      fake.emit("workspace.changed", { context: { workspaceId: "ws-b" } });
      await fake.flush();
      gate = null;
      releaseSwitch();
      await p2;
      await fake.flush();
      assert.equal(execCount - beforeSwitch, 1, "mid-flight focus switch must suppress coalesced follow-up");
    } finally {
      await rm(dirA, { recursive: true, force: true });
      await rm(dirB, { recursive: true, force: true });
    }
  });

  it("Step 1-4 regressions: ambiguous host IDs, details coalescing, cache markers, ..valid.py, and report focus guard", async () => {
    const dirA = await mkCanonicalTemp("riglock-reg-a-");
    const dirB = await mkCanonicalTemp("riglock-reg-b-");
    try {
      await writeFile(join(dirA, "..valid.py"), "x = 1\n", "utf8");

      // P1-2: ambiguous duplicate ID rejected in both orderings and truncated=true rejected
      for (const rows of [
        [
          { id: "dup", name: "A", path: dirA, hostId: "local" },
          { id: "dup", name: "A-remote", path: dirB, hostId: "ssh:box" },
        ],
        [
          { id: "dup", name: "A-remote", path: dirB, hostId: "ssh:box" },
          { id: "dup", name: "A", path: dirA, hostId: "local" },
        ],
      ]) {
        const dupFake = createFakeOrca(rows, "dup");
        activate(dupFake.orca);
        const view = (await dupFake.request("riglock.refresh", { details: false })) as { error: string | null };
        assert.match(view.error ?? "", /No focused local workspace/);
        deactivate();
      }
      {
        const truncFake = createFakeOrca([{ id: "ws-t", name: "T", path: dirA, hostId: "local" }], "ws-t");
        const origCall = truncFake.orca.host.call;
        const wrappedOrca: OrcaWorkerLike = {
          ...truncFake.orca,
          host: {
            has: truncFake.orca.host.has,
            call: async (method, params) => {
              if (method === "workspace.list") {
                return { workspaces: [{ id: "ws-t", name: "T", path: dirA, hostId: "local" }], truncated: true };
              }
              return origCall(method, params);
            },
          },
        };
        activate(wrappedOrca);
        const view = (await truncFake.request("riglock.refresh", { details: false })) as { error: string | null };
        assert.match(view.error ?? "", /No focused local workspace/);
        deactivate();
      }

      // CR#6: coalesced details=true queues 1 follow-up with --details
      const seenDetails: boolean[] = [];
      let releaseFirst!: () => void;
      const firstGate = new Promise<void>((r) => { releaseFirst = r; });
      configureWorkerForTests({
        cliCommand: process.execPath,
        exec: async (_cmd, args) => {
          const hasDetails = args.includes("--details");
          seenDetails.push(hasDetails);
          if (seenDetails.length === 1) await firstGate;
          return {
            stdout: JSON.stringify(
              makeSnapshot({
                repo_root: args[args.indexOf("--repo") + 1] ?? dirA,
                status: "fail",
                violation_count: 1,
                violations: [{ rule: "R1", path: "..valid.py", line: 1, message: "m", fix_hint: "" }],
                ...(hasDetails
                  ? {
                      coordination: {
                        observed_at: "2026-12-31T15:00:00Z",
                        source_status: "empty",
                        active_claims: 0,
                        queued_land: 0,
                        error: null,
                      },
                    }
                  : {}),
              }),
            ),
            stderr: "",
            exitCode: 1,
            timedOut: false,
            truncated: false,
            spawnError: null,
          };
        },
      });
      const fake = createFakeOrca(
        [
          { id: "ws-a", name: "A", path: dirA, hostId: "local" },
          { id: "ws-b", name: "B", path: dirB, hostId: "local" },
        ],
        "ws-a",
      );
      activate(fake.orca);
      const pNoDet = fake.request("riglock.refresh", { details: false });
      await fake.flush();
      const pDet = fake.request("riglock.refresh", { details: true }) as Promise<{ snapshot: RigLockSnapshot; generation: number }>;
      releaseFirst();
      await pNoDet;
      const detView = await pDet;
      assert.deepEqual(seenDetails, [false, true]);
      assert.equal(detView.snapshot.coordination?.source_status, "empty");

      // CR#8: ..valid.py inside repo root is allowed by openViolation
      const openDotDot = (await fake.request("riglock.openViolation", {
        generation: detView.generation,
        violationIndex: 0,
      })) as { opened: boolean };
      assert.equal(openDotDot.opened, true);

      // CR#7: background recheck marks detailsStale, survives A->B->A cache round trip
      await fake.request("riglock.setRecheck", { enabled: true, generation: detView.generation });
      await fake.request("riglock.refresh", { details: true });
      fake.emit("agent.status.changed", {
        state: "done",
        workspaceListId: "ws-a",
        paneKey: "p1",
        receivedAt: Date.now() + 1000,
      });
      await fake.flush();
      const beforeSwitch = (await fake.request("riglock.getState")) as { detailsStale: boolean };
      assert.equal(beforeSwitch.detailsStale, true);
      fake.emit("workspace.changed", { context: { workspaceId: "ws-b" } });
      await fake.flush();
      fake.emit("workspace.changed", { context: { workspaceId: "ws-a" } });
      await fake.flush();
      const afterSwitch = (await fake.request("riglock.getState")) as {
        detailsStale: boolean;
        fromCache: boolean;
        statusLabel: string;
      };
      assert.equal(afterSwitch.fromCache, true);
      assert.equal(afterSwitch.detailsStale, true);
      assert.match(afterSwitch.statusLabel, /\[CACHED\]/);

      // Cached PASS chip is never fresh green success
      const cachedChip = renderStatusChip(makeSnapshot({ status: "pass" }), true, { fromCache: true });
      assert.equal(cachedChip.tone, "neutral");
      assert.match(cachedChip.text, /\[CACHED\]/);
      const missingChip = renderStatusChip(makeSnapshot({ status: "pass" }), true, { cliMissing: true });
      assert.equal(missingChip.tone, "warning");
      assert.equal(missingChip.text, "RigLock: UNAVAILABLE");

      // CR#9: same-workspace refresh during report generation keeps report ok; switch discards
      let releaseReport!: () => void;
      const repGate = new Promise<void>((r) => { releaseReport = r; });
      configureWorkerForTests({
        cliCommand: process.execPath,
        exec: async (_cmd, args) => {
          if (args.includes("stats")) {
            await repGate;
            const htmlPath = args[args.indexOf("--html") + 1] ?? "";
            await writeFile(htmlPath, "<html>report</html>", "utf8");
            return { stdout: JSON.stringify({ ledger_verified: true }), stderr: "", exitCode: 0, timedOut: false, truncated: false, spawnError: null };
          }
          return {
            stdout: JSON.stringify(makeSnapshot({ repo_root: dirA, status: "pass" })),
            stderr: "",
            exitCode: 0,
            timedOut: false,
            truncated: false,
            spawnError: null,
          };
        },
      });
      const rInit = (await fake.request("riglock.refresh", { details: false })) as { generation: number };
      const repPromise = fake.request("riglock.generateReport", { generation: rInit.generation }) as Promise<{ status: string }>;
      await fake.flush();
      await fake.request("riglock.refresh", { details: false });
      releaseReport();
      const repRes = await repPromise;
      assert.equal(repRes.status, "ok");

      deactivate();
    } finally {
      await rm(dirA, { recursive: true, force: true });
      await rm(dirB, { recursive: true, force: true });
    }
  });

  it("audit eb7e643: dynamic cross-host duplicate ID invalidates active view and A late finally cannot clobber B details", async () => {
    const dirA = await mkCanonicalTemp("riglock-eb-a-");
    const dirB = await mkCanonicalTemp("riglock-eb-b-");
    try {
      const rows: Array<{ id: string; name?: string; path: string; hostId?: string | null }> = [
        { id: "x", name: "A", path: dirA, hostId: "local" },
      ];
      const fake = createFakeOrca(rows, "x");
      const calls: Array<[string, boolean]> = [];
      const waiters: Array<Promise<void>> = [];
      configureWorkerForTests({
        cliCommand: process.execPath,
        exec: async (_cmd, args) => {
          const root = args[args.indexOf("--repo") + 1] ?? dirA;
          const hasDetails = args.includes("--details");
          calls.push([root, hasDetails]);
          if (waiters.length > 0) {
            await waiters.shift();
          }
          return {
            stdout: JSON.stringify(
              makeSnapshot({
                repo_root: root,
                status: "pass",
                ...(hasDetails
                  ? {
                      coordination: {
                        observed_at: "2026-12-31T15:00:00Z",
                        source_status: "empty",
                        active_claims: 0,
                        queued_land: 0,
                        error: null,
                      },
                    }
                  : {}),
              }),
            ),
            stderr: "",
            exitCode: 0,
            timedOut: false,
            truncated: false,
            spawnError: null,
          };
        },
      });
      activate(fake.orca);

      // 1. Dynamic duplicate ID invalidates active view with zero extra CLI calls.
      const first = (await fake.request("riglock.refresh", { details: false })) as { statusLabel: string };
      assert.equal(first.statusLabel, "RigLock: PASS");
      const callsBeforeDup = calls.length;
      rows.push({ id: "x", name: "Remote", path: dirB, hostId: "ssh:remote" });
      fake.emit("workspace.changed", { context: { workspaceId: "x" } });
      await fake.flush();
      assert.equal(calls.length, callsBeforeDup, "workspace.changed must execute zero CLI calls");
      const afterDup = (await fake.request("riglock.refresh", { details: false })) as {
        statusLabel: string;
        error: string | null;
      };
      assert.equal(afterDup.statusLabel, "RigLock: IDLE");
      assert.match(afterDup.error ?? "", /No focused local workspace/);
      assert.equal(calls.length, callsBeforeDup);

      // 2. Late A finally must NOT clobber B pending details request.
      rows.pop();
      rows.push({ id: "y", name: "B", path: dirB, hostId: "local" });
      fake.emit("workspace.changed", { context: { workspaceId: "x" } });
      await fake.flush();

      let unblockA!: () => void;
      let unblockB!: () => void;
      waiters.push(
        new Promise<void>((r) => { unblockA = r; }),
        new Promise<void>((r) => { unblockB = r; }),
      );
      const beforeRace = calls.length;
      const oldA = fake.request("riglock.refresh", { details: false });
      await fake.flush();
      fake.emit("workspace.changed", { context: { workspaceId: "y" } });
      await fake.flush();
      const nextB = fake.request("riglock.refresh", { details: false });
      await fake.flush();
      const detailsB = fake.request("riglock.refresh", { details: true }) as Promise<{
        snapshot: RigLockSnapshot | null;
      }>;
      await fake.flush();
      unblockA();
      await oldA;
      await fake.flush();
      unblockB();
      await nextB;
      const detailsResult = await detailsB;
      assert.deepEqual(
        calls.slice(beforeRace),
        [
          [dirA, false],
          [dirB, false],
          [dirB, true],
        ],
      );
      assert.equal(detailsResult.snapshot?.coordination?.source_status, "empty");

      deactivate();
    } finally {
      await rm(dirA, { recursive: true, force: true });
      await rm(dirB, { recursive: true, force: true });
    }
  });

  it("Round 2: anchors relative env paths to repoRoot, retries transient workspace.list failures, and preserves coalesced recheck notify", async () => {
    const dirA = await mkCanonicalTemp("riglock-r2a-");
    try {
      // CR #1: relative env paths anchored to canonical repoRoot; ~ and absolute values preserved.
      let seenEnv: NodeJS.ProcessEnv | undefined;
      const absHome = join(dirA, "abs-home");
      await runSnapshotCli(dirA, {
        cliCommand: process.execPath,
        env: {
          PATH: process.env.PATH,
          RIGLOCK_TASK_STATE_ROOT: "rel-state",
          PED_TASK_STATE_ROOT: "ped-state",
          RIGLOCK_HOME: absHome,
          RIGLOCK_HMAC_KEY_FILE: "~/.riglock/hmac.key",
          PED_HMAC_KEY_FILE: "keys/ped.key",
        },
        exec: async (_cmd, _args, opts) => {
          seenEnv = opts.env;
          return {
            stdout: JSON.stringify(makeSnapshot({ repo_root: dirA, status: "idle", staged_files: 0, checked_files: 0 })),
            stderr: "",
            exitCode: 0,
            timedOut: false,
            truncated: false,
            spawnError: null,
          };
        },
      });
      assert.equal(seenEnv?.RIGLOCK_TASK_STATE_ROOT, join(dirA, "rel-state"));
      assert.equal(seenEnv?.PED_TASK_STATE_ROOT, join(dirA, "ped-state"));
      assert.equal(seenEnv?.RIGLOCK_HOME, absHome);
      assert.equal(seenEnv?.RIGLOCK_HMAC_KEY_FILE, "~/.riglock/hmac.key");
      assert.equal(seenEnv?.PED_HMAC_KEY_FILE, join(dirA, "keys", "ped.key"));

      // CR #2: transient workspace.list failure recovers on explicit Refresh; explicit unfocus clears ID.
      let listFails = true;
      const fake = createFakeOrca([{ id: "ws-r2", name: "R2", path: dirA, hostId: "local" }], "ws-r2");
      const origCall = fake.orca.host.call;
      const wrapped: OrcaWorkerLike = {
        ...fake.orca,
        host: {
          has: fake.orca.host.has,
          call: async (method, params) => {
            if (method === "workspace.list" && listFails) throw new Error("transient host error");
            return origCall(method, params);
          },
        },
      };
      configureWorkerForTests({
        cliCommand: process.execPath,
        exec: async (_cmd, args) => {
          const root = args[args.indexOf("--repo") + 1] ?? dirA;
          return {
            stdout: JSON.stringify(makeSnapshot({ repo_root: root, status: "pass" })),
            stderr: "",
            exitCode: 0,
            timedOut: false,
            truncated: false,
            spawnError: null,
          };
        },
      });
      activate(wrapped);
      fake.emit("workspace.changed", { context: { workspaceId: "ws-r2" } });
      await fake.flush();
      const failed = (await fake.request("riglock.refresh", { details: false })) as { error: string | null };
      assert.match(failed.error ?? "", /No focused local workspace/);
      listFails = false;
      const recovered = (await fake.request("riglock.refresh", { details: false })) as {
        workspaceId: string | null;
        statusLabel: string;
      };
      assert.equal(recovered.workspaceId, "ws-r2");
      assert.equal(recovered.statusLabel, "RigLock: PASS");

      fake.emit("workspace.changed", { context: { workspaceId: null } });
      await fake.flush();
      const unfocused = (await fake.request("riglock.refresh", { details: false })) as { error: string | null };
      assert.match(unfocused.error ?? "", /No focused local workspace/);
      deactivate();

      // CR #3: detailsPending + recheckPending coalescing fires PASS->FAIL notification once and keeps detailsStale=false.
      let releaseFirst!: () => void;
      const gate = new Promise<void>((r) => { releaseFirst = r; });
      const seq: Array<{ status: RigLockSnapshot["status"]; count: number; exit: number; hasDetails: boolean }> = [];
      let callNo = 0;
      configureWorkerForTests({
        cliCommand: process.execPath,
        exec: async (_cmd, args) => {
          callNo += 1;
          const hasDetails = args.includes("--details");
          const isFollowUp = hasDetails && callNo >= 4;
          const status: RigLockSnapshot["status"] = isFollowUp ? "fail" : "pass";
          seq.push({ status, count: isFollowUp ? 1 : 0, exit: isFollowUp ? 1 : 0, hasDetails });
          if (callNo === 3) await gate;
          return {
            stdout: JSON.stringify(
              makeSnapshot({
                repo_root: dirA,
                status,
                violation_count: isFollowUp ? 1 : 0,
                violations: isFollowUp ? [{ rule: "R1", path: "a.py", line: 1, message: "m", fix_hint: "" }] : [],
                ...(hasDetails
                  ? {
                      coordination: {
                        observed_at: "2026-12-31T15:00:00Z",
                        source_status: "empty",
                        active_claims: 0,
                        queued_land: 0,
                        error: null,
                      },
                    }
                  : {}),
              }),
            ),
            stderr: "",
            exitCode: isFollowUp ? 1 : 0,
            timedOut: false,
            truncated: false,
            spawnError: null,
          };
        },
      });
      const fake3 = createFakeOrca([{ id: "ws-r3", name: "R3", path: dirA, hostId: "local" }], "ws-r3");
      activate(fake3.orca);
      const init = (await fake3.request("riglock.refresh", { details: false })) as { generation: number };
      await fake3.request("riglock.setRecheck", { enabled: true, generation: init.generation });
      const p1 = fake3.request("riglock.refresh", { details: false });
      await fake3.flush();
      const pDet = fake3.request("riglock.refresh", { details: true }) as Promise<{
        detailsStale: boolean;
        snapshot: RigLockSnapshot | null;
      }>;
      fake3.emit("agent.status.changed", {
        state: "done",
        workspaceListId: "ws-r3",
        paneKey: "p3",
        receivedAt: Date.now() + 1000,
      });
      releaseFirst();
      await p1;
      const detRes = await pDet;
      await fake3.flush();
      assert.equal(detRes.detailsStale, false);
      assert.equal(detRes.snapshot?.coordination?.source_status, "empty");
      assert.equal(fake3.calls.filter((c) => c.method === "notifications.show").length, 1);
      deactivate();

      // Round 3 #1: OFF -> ON toggle while a done recheck is in flight suppresses stale toast
      // for both direct done recheck and coalesced details follow-up, while preserving new session notifications.
      let releaseDirect!: () => void;
      let directGate: Promise<void> | null = null;
      let nextFail = false;
      configureWorkerForTests({
        cliCommand: process.execPath,
        exec: async (_cmd, args) => {
          const failNow = nextFail;
          if (directGate) await directGate;
          const hasDetails = args.includes("--details");
          return {
            stdout: JSON.stringify(
              makeSnapshot({
                repo_root: dirA,
                status: failNow ? "fail" : "pass",
                violation_count: failNow ? 1 : 0,
                violations: failNow ? [{ rule: "R1", path: "a.py", line: 1, message: "m", fix_hint: "" }] : [],
                ...(hasDetails
                  ? {
                      coordination: {
                        observed_at: "2026-12-31T15:00:00Z",
                        source_status: "empty",
                        active_claims: 0,
                        queued_land: 0,
                        error: null,
                      },
                    }
                  : {}),
              }),
            ),
            stderr: "",
            exitCode: failNow ? 1 : 0,
            timedOut: false,
            truncated: false,
            spawnError: null,
          };
        },
      });
      const fake4 = createFakeOrca([{ id: "ws-r4", name: "R4", path: dirA, hostId: "local" }], "ws-r4");
      activate(fake4.orca);
      const init4 = (await fake4.request("riglock.refresh", { details: false })) as { generation: number };
      await fake4.request("riglock.setRecheck", { enabled: true, generation: init4.generation });

      // Direct path: start done recheck (returning FAIL), toggle OFF -> ON while in flight -> 0 stale toasts.
      nextFail = true;
      directGate = new Promise<void>((r) => { releaseDirect = r; });
      const ts4 = Date.now() + 2000;
      fake4.emit("agent.status.changed", { state: "done", workspaceListId: "ws-r4", paneKey: "d1", receivedAt: ts4 });
      await fake4.flush();
      const cur4 = (await fake4.request("riglock.getState")) as { generation: number };
      await fake4.request("riglock.setRecheck", { enabled: false, generation: cur4.generation });
      const cur4Off = (await fake4.request("riglock.getState")) as { generation: number };
      const reEnableDirect = fake4.request("riglock.setRecheck", { enabled: true, generation: cur4Off.generation });
      directGate = null;
      releaseDirect();
      await reEnableDirect;
      await fake4.flush();
      assert.equal(fake4.calls.filter((c) => c.method === "notifications.show").length, 0);

      // Coalesced details path: establish pass baseline, then queue details + done (returning FAIL), toggle OFF -> ON -> 0 stale toasts.
      nextFail = false;
      await fake4.request("riglock.refresh", { details: false });
      directGate = new Promise<void>((r) => { releaseDirect = r; });
      const pMan = fake4.request("riglock.refresh", { details: false });
      await fake4.flush();
      nextFail = true;
      const pCoalescedDet = fake4.request("riglock.refresh", { details: true });
      fake4.emit("agent.status.changed", { state: "done", workspaceListId: "ws-r4", paneKey: "d2", receivedAt: ts4 + 50 });
      const cur4b = (await fake4.request("riglock.getState")) as { generation: number };
      await fake4.request("riglock.setRecheck", { enabled: false, generation: cur4b.generation });
      const cur4bOff = (await fake4.request("riglock.getState")) as { generation: number };
      const reEnablePromise = fake4.request("riglock.setRecheck", { enabled: true, generation: cur4bOff.generation });
      directGate = null;
      releaseDirect();
      await pMan;
      await pCoalescedDet;
      await reEnablePromise;
      await fake4.flush();
      assert.equal(fake4.calls.filter((c) => c.method === "notifications.show").length, 0);

      // New session still notifies normally on a fresh PASS -> FAIL transition.
      nextFail = false;
      await fake4.request("riglock.refresh", { details: false });
      nextFail = true;
      fake4.emit("agent.status.changed", { state: "done", workspaceListId: "ws-r4", paneKey: "d3", receivedAt: ts4 + 100 });
      await fake4.flush();
      assert.equal(fake4.calls.filter((c) => c.method === "notifications.show").length, 1);
      deactivate();
    } finally {
      await rm(dirA, { recursive: true, force: true });
    }
  });
});

function buildSyntheticZip(
  entries: ReadonlyArray<{ name: string; content: string; mode?: number; method?: 0 | 8 }>,
): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, "utf8");
    const rawBuf = Buffer.from(entry.content, "utf8");
    const method = entry.method ?? 8;
    const compBuf = method === 8 ? deflateRawSync(rawBuf) : rawBuf;

    const local = Buffer.alloc(30 + nameBuf.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(0, 14);
    local.writeUInt32LE(compBuf.length, 18);
    local.writeUInt32LE(rawBuf.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    nameBuf.copy(local, 30);

    const central = Buffer.alloc(46 + nameBuf.length);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE((3 << 8) | 20, 4); // Unix made-by
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(0, 16);
    central.writeUInt32LE(compBuf.length, 20);
    central.writeUInt32LE(rawBuf.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(((entry.mode ?? 0o100644) << 16) >>> 0, 38);
    central.writeUInt32LE(offset, 42);
    nameBuf.copy(central, 46);

    localParts.push(local, compBuf);
    centralParts.push(central);
    offset += local.length + compBuf.length;
  }

  const centralBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralBuf, eocd]);
}

function buildSyntheticTarGz(
  entries: ReadonlyArray<{ name: string; content: string; typeFlag?: string }>,
): Buffer {
  const blocks: Buffer[] = [];
  for (const entry of entries) {
    const contentBuf = Buffer.from(entry.content, "utf8");
    const header = Buffer.alloc(512);
    Buffer.from(entry.name, "utf8").copy(header, 0, 0, Math.min(100, Buffer.byteLength(entry.name)));
    Buffer.from("0000644\0", "ascii").copy(header, 100);
    Buffer.from("0000000\0", "ascii").copy(header, 108);
    Buffer.from("0000000\0", "ascii").copy(header, 116);
    const sizeOct = contentBuf.length.toString(8).padStart(11, "0") + "\0";
    Buffer.from(sizeOct, "ascii").copy(header, 124);
    Buffer.from("00000000000\0", "ascii").copy(header, 136);
    Buffer.from("        ", "ascii").copy(header, 148);
    header[156] = (entry.typeFlag ?? "0").charCodeAt(0);
    Buffer.from("ustar\0", "ascii").copy(header, 257);
    Buffer.from("00", "ascii").copy(header, 263);
    blocks.push(header);
    if (contentBuf.length > 0) {
      blocks.push(contentBuf);
      const rem = contentBuf.length % 512;
      if (rem !== 0) blocks.push(Buffer.alloc(512 - rem));
    }
  }
  blocks.push(Buffer.alloc(1024));
  return gzipSync(Buffer.concat(blocks));
}

function sha256Hex(buf: Buffer): string {
  return createHash("sha256").update(buf).digest("hex");
}

function makeFakeReleaseArchive(version: string, platform: NodeJS.Platform): { name: string; bytes: Buffer; sums: Buffer } {
  const tag = `v${version}`;
  const files = [
    { name: `riglock-${tag}/init.py`, content: `# riglock ${version}\n` },
    { name: `riglock-${tag}/riglock/__init__.py`, content: `__version__ = "${version}"\n` },
    { name: `riglock-${tag}/riglock/__main__.py`, content: "import sys\nprint(f'riglock {__version__}')\n" },
  ];
  const ext = platform === "win32" ? "zip" : "tar.gz";
  const name = `riglock-${tag}.${ext}`;
  const bytes = platform === "win32" ? buildSyntheticZip(files) : buildSyntheticTarGz(files);
  const sums = Buffer.from(`${sha256Hex(bytes)}  ${name}\n`, "utf8");
  return { name, bytes, sums };
}

async function getRealPythonForTests() {
  const py = await probePython(process.env, process.platform, false);
  assert.ok(py, "Python 3.10+ is required to run unmocked lock and release tests");
  return py;
}

const REPO_ROOT_FOR_TESTS = resolve(process.cwd(), "..", "..");

describe("Phase 1 auto-bootstrap, CLI discovery priority, and 24h core auto-sync", () => {
  afterEach(() => {
    clearPythonProbeCache();
    configureWorkerForTests({});
    deactivate();
  });

  it("enforces CLI discovery priority: RIGLOCK_APP_DIR > ~/.riglock/app > PATH > missing", async () => {
    const root = await mkCanonicalTemp("riglock-prio-");
    try {
      const envDir = join(root, "env-app");
      const homeDir = join(root, "riglock-home");
      const managedDir = join(homeDir, "app");
      const pathDir = join(root, "bin");
      await mkdir(join(envDir, "riglock"), { recursive: true });
      await mkdir(join(managedDir, "riglock"), { recursive: true });
      await mkdir(pathDir, { recursive: true });
      await writeFile(join(envDir, "riglock", "__init__.py"), '__version__ = "0.6.0"\n', "utf8");
      await writeFile(join(envDir, "riglock", "__main__.py"), "# cli\n", "utf8");
      await writeFile(join(managedDir, "riglock", "__init__.py"), '__version__ = "0.6.0"\n', "utf8");
      await writeFile(join(managedDir, "riglock", "__main__.py"), "# cli\n", "utf8");
      const fakePy = join(pathDir, process.platform === "win32" ? "python3.exe" : "python3");
      const fakeRiglock = join(pathDir, process.platform === "win32" ? "riglock.exe" : "riglock");
      await writeFile(fakePy, "#!/bin/sh\n", { mode: 0o755 });
      await writeFile(fakeRiglock, "#!/bin/sh\n", { mode: 0o755 });

      // 1. RIGLOCK_APP_DIR wins and uses isolated riglock module entrypoint (NOT init.py)
      const r1 = resolveCliInvocation(
        "riglock",
        [],
        { RIGLOCK_APP_DIR: envDir, RIGLOCK_HOME: homeDir, PATH: pathDir },
        process.platform,
        { command: fakePy, prefixArgs: [] },
      );
      assert.equal(r1.source, "env");
      assert.equal(r1.command, fakePy);
      assert.equal(r1.appRoot, envDir);
      assert.deepEqual(r1.prefixArgs, ["-X", "utf8", "-I", "-B", "-c", RIGLOCK_MODULE_BOOTSTRAP, envDir]);

      // 2. Managed ~/.riglock/app wins over PATH
      const r2 = resolveCliInvocation(
        "riglock",
        [],
        { RIGLOCK_HOME: homeDir, PATH: pathDir },
        process.platform,
        { command: fakePy, prefixArgs: [] },
      );
      assert.equal(r2.source, "managed");
      assert.equal(r2.command, fakePy);
      assert.equal(r2.appRoot, managedDir);
      assert.deepEqual(r2.prefixArgs, ["-X", "utf8", "-I", "-B", "-c", RIGLOCK_MODULE_BOOTSTRAP, managedDir]);

      // 3. PATH wins when env + managed absent
      const emptyHome = join(root, "empty-home");
      await mkdir(emptyHome, { recursive: true });
      const r3 = resolveCliInvocation("riglock", [], { RIGLOCK_HOME: emptyHome, PATH: pathDir });
      assert.equal(r3.source, "path");
      assert.equal(r3.command, fakeRiglock);

      // 4. Missing when none found
      const r4 = resolveCliInvocation("riglock", [], { RIGLOCK_HOME: emptyHome, PATH: "" });
      assert.equal(r4.command, null);
      assert.equal(r4.missing, true);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("reports python_missing with OS command hint and never installs Python", async () => {
    const home = await mkCanonicalTemp("riglock-nopy-");
    try {
      let fetchCalled = false;
      const state = await ensureRigLockReady({
        env: { RIGLOCK_HOME: home, PATH: "" },
        platform: "win32",
        riglockHome: home,
        pythonProbe: async () => null,
        fetcher: async () => {
          fetchCalled = true;
          throw new Error("must not download when Python missing");
        },
      });
      assert.equal(state.phase, "python_missing");
      assert.equal(state.pythonCommandHint, "winget install Python.Python.3.12");
      assert.equal(fetchCalled, false);
      assert.equal(existsSync(join(home, "app")), false);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  it("bootstraps both .zip (win32) and .tar.gz (POSIX) with SHA-256 verification and marker", async () => {
    const realPy = await getRealPythonForTests();
    for (const plat of ["win32", "linux"] as const) {
      const home = await mkCanonicalTemp(`riglock-boot-${plat}-`);
      try {
        const archive = makeFakeReleaseArchive("0.6.1", plat);
        const statuses: string[] = [];
        const state = await ensureRigLockReady({
          env: { RIGLOCK_HOME: home, PATH: "" },
          platform: plat,
          riglockHome: home,
          pythonProbe: async () => realPy,
          healthCheck: async (_py, _app, expected) => ({ ok: true, output: `riglock ${expected}` }),
          onProgress: (s) => statuses.push(s.phase),
          fetcher: async (url) => {
            if (url === GITHUB_RELEASES_API) {
              return Buffer.from(
                JSON.stringify([
                  { tag_name: "v0.6.2-rc.1", draft: false, prerelease: true },
                  { tag_name: "v0.6.1", draft: false, prerelease: false },
                ]),
                "utf8",
              );
            }
            if (url.endsWith(archive.name)) return archive.bytes;
            if (url.endsWith("SHA256SUMS.txt")) return archive.sums;
            throw new Error(`unexpected URL: ${url}`);
          },
        });
        assert.equal(state.phase, "ready");
        assert.equal(state.version, "0.6.1");
        assert.equal(state.installSource, "managed");
        assert.ok(statuses.includes("installing"));
        const marker = readFileSync(join(home, "app", MANAGED_MARKER), "utf8").trim();
        assert.equal(marker, MANAGED_MARKER_VALUE);
        assert.match(readFileSync(join(home, "app", "init.py"), "utf8"), /0\.6\.1/);
        const leftovers = (await readdir(home)).filter((n) => n.startsWith(".stage-"));
        assert.deepEqual(leftovers, []);
      } finally {
        await rm(home, { recursive: true, force: true });
      }
    }
  });

  it("fails closed on tampered SHA-256 and cleans up staging directory", async () => {
    const realPy = await getRealPythonForTests();
    const home = await mkCanonicalTemp("riglock-badsha-");
    try {
      const archive = makeFakeReleaseArchive("0.6.1", process.platform);
      const badSums = Buffer.from(`${"0".repeat(64)}  ${archive.name}\n`, "utf8");
      const res = await installCoreArchive("0.6.1", {
        env: { RIGLOCK_HOME: home },
        riglockHome: home,
        pythonProbe: async () => realPy,
        healthCheck: async () => ({ ok: true, output: "riglock 0.6.1" }),
        fetcher: async (url) => (url.endsWith("SHA256SUMS.txt") ? badSums : archive.bytes),
      });
      assert.equal(res.ok, false);
      if (!res.ok) assert.equal(res.errorCode, "checksum_mismatch");
      assert.equal(existsSync(join(home, "app")), false);
      const leftovers = (await readdir(home)).filter((n) => n.startsWith(".stage-"));
      assert.deepEqual(leftovers, []);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  it("rejects zip-slip traversal, symlinks, hardlinks, and duplicate entries in ZIP and TAR.GZ", async () => {
    const root = await mkCanonicalTemp("riglock-slip-");
    try {
      const slipZip = buildSyntheticZip([{ name: "../evil.py", content: "boom" }]);
      assert.throws(() => extractArchiveSafe(slipZip, "bad.zip", join(root, "z1")), /Unsafe ZIP/);

      const symZip = buildSyntheticZip([{ name: "riglock/link", content: "/etc/passwd", mode: 0o120777 }]);
      assert.throws(() => extractArchiveSafe(symZip, "sym.zip", join(root, "z2")), /symlink/);

      const driveZip = buildSyntheticZip([{ name: "C:/Windows/evil.py", content: "boom" }]);
      assert.throws(() => extractArchiveSafe(driveZip, "drv.zip", join(root, "z3")), /Unsafe ZIP/);

      const dupZipExact = buildSyntheticZip([
        { name: "riglock/a.py", content: "first" },
        { name: "riglock/a.py", content: "second" },
      ]);
      assert.throws(() => extractArchiveSafe(dupZipExact, "dup1.zip", join(root, "z4")), /Duplicate archive entry/);

      const dupZipCase = buildSyntheticZip([
        { name: "riglock/init.py", content: "first" },
        { name: "riglock/INIT.PY", content: "second" },
      ]);
      assert.throws(() => extractArchiveSafe(dupZipCase, "dup2.zip", join(root, "z5")), /Duplicate archive entry/);

      const slipTar = buildSyntheticTarGz([{ name: "riglock/../../evil.py", content: "boom" }]);
      assert.throws(() => extractArchiveSafe(slipTar, "bad.tar.gz", join(root, "t1")), /Unsafe TAR/);

      const symTar = buildSyntheticTarGz([{ name: "riglock/link", content: "", typeFlag: "2" }]);
      assert.throws(() => extractArchiveSafe(symTar, "sym.tar.gz", join(root, "t2")), /symlink/);

      const hardTar = buildSyntheticTarGz([{ name: "riglock/hard", content: "", typeFlag: "1" }]);
      assert.throws(() => extractArchiveSafe(hardTar, "hard.tar.gz", join(root, "t3")), /symlink\/hardlink/);

      const dupTarExact = buildSyntheticTarGz([
        { name: "riglock/a.py", content: "first" },
        { name: "riglock/a.py", content: "second" },
      ]);
      assert.throws(() => extractArchiveSafe(dupTarExact, "dup1.tar.gz", join(root, "t4")), /Duplicate archive entry/);

      const dupTarCase = buildSyntheticTarGz([
        { name: "riglock/init.py", content: "first" },
        { name: "riglock/INIT.PY", content: "second" },
      ]);
      assert.throws(() => extractArchiveSafe(dupTarCase, "dup2.tar.gz", join(root, "t5")), /Duplicate archive entry/);

      const fileDirCollisionZip = buildSyntheticZip([
        { name: "riglock/item/", content: "" },
        { name: "riglock/item", content: "file" },
      ]);
      assert.throws(() => extractArchiveSafe(fileDirCollisionZip, "col.zip", join(root, "z6")), /Duplicate archive entry/);

      const dupDirZip = buildSyntheticZip([
        { name: "p/", content: "" },
        { name: "P/", content: "" },
      ]);
      assert.throws(() => extractArchiveSafe(dupDirZip, "dupdir.zip", join(root, "z7")), /Duplicate archive entry/);

      const dupDirTar = buildSyntheticTarGz([
        { name: "p/", content: "", typeFlag: "5" },
        { name: "P/", content: "", typeFlag: "5" },
      ]);
      assert.throws(() => extractArchiveSafe(dupDirTar, "dupdir.tar.gz", join(root, "t6")), /Duplicate archive entry/);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("performs atomic swap and rolls back to app.prev on failed OR rejected post-install health check", async () => {
    const realPy = await getRealPythonForTests();
    for (const mode of ["ok_false", "rejected"] as const) {
      const home = await mkCanonicalTemp(`riglock-rb-${mode}-`);
      try {
        const appDir = join(home, "app");
        await mkdir(join(appDir, "riglock"), { recursive: true });
        await writeFile(join(appDir, "init.py"), "# old 0.6.0\n", "utf8");
        await writeFile(join(appDir, "riglock", "__init__.py"), '__version__ = "0.6.0"\n', "utf8");
        await writeFile(join(appDir, "riglock", "__main__.py"), "# old cli\n", "utf8");
        await writeFile(join(appDir, MANAGED_MARKER), MANAGED_MARKER_VALUE, "utf8");

        const badArchive = makeFakeReleaseArchive("0.6.1", process.platform);
        const res = await installCoreArchive("0.6.1", {
          env: { RIGLOCK_HOME: home },
          riglockHome: home,
          pythonProbe: async () => realPy,
          healthCheck:
            mode === "ok_false"
              ? async () => ({ ok: false, output: "ImportError: boom", error: "broken" })
              : async () => {
                  throw new Error("health check rejected");
                },
          fetcher: async (url) => (url.endsWith("SHA256SUMS.txt") ? badArchive.sums : badArchive.bytes),
        });

        assert.equal(res.ok, false);
        if (!res.ok) assert.equal(res.errorCode, "health_check_failed");
        assert.match(readFileSync(join(appDir, "init.py"), "utf8"), /old 0\.6\.0/);
        assert.match(readFileSync(join(appDir, "riglock", "__init__.py"), "utf8"), /0\.6\.0/);
      } finally {
        await rm(home, { recursive: true, force: true });
      }
    }
  });

  it("handles 24h patch auto-sync vs cross-minor prompt, mode=all, and opt-out env vars", async () => {
    const realPy = await getRealPythonForTests();
    const home = await mkCanonicalTemp("riglock-sync-");
    try {
      const appDir = join(home, "app");
      await mkdir(join(appDir, "riglock"), { recursive: true });
      await writeFile(join(appDir, "init.py"), "# 0.6.0\n", "utf8");
      await writeFile(join(appDir, "riglock", "__init__.py"), '__version__ = "0.6.0"\n', "utf8");
      await writeFile(join(appDir, "riglock", "__main__.py"), "# cli\n", "utf8");
      await writeFile(join(appDir, MANAGED_MARKER), MANAGED_MARKER_VALUE, "utf8");

      const releasesJson = Buffer.from(
        JSON.stringify([
          { tag_name: "v0.7.1-rc.1", draft: false, prerelease: true },
          { tag_name: "v0.7.0", draft: false, prerelease: false },
          { tag_name: "v0.6.2", draft: false, prerelease: false },
        ]),
        "utf8",
      );
      const sel = selectReleaseVersions(JSON.parse(releasesJson.toString("utf8")), "0.6.0");
      assert.equal(sel.latestStable, "0.7.0");
      assert.equal(sel.latestPatch, "0.6.2");

      // Opt-out RIGLOCK_NO_AUTO_UPDATE=1 skips network & install
      let fetched = 0;
      const skipped = await runCoreAutoSync({
        env: { RIGLOCK_HOME: home, RIGLOCK_NO_AUTO_UPDATE: "1" },
        riglockHome: home,
        autoUpdateMode: "patch",
        fetcher: async () => {
          fetched += 1;
          return releasesJson;
        },
      });
      assert.equal(skipped.action, "skipped");
      assert.equal(fetched, 0);

      // Default patch mode silently installs 0.6.2 AND surfaces upgradeOffer for 0.7.0
      const patchArch = makeFakeReleaseArchive("0.6.2", process.platform);
      const minorArch = makeFakeReleaseArchive("0.7.0", process.platform);
      const syncPatch = await runCoreAutoSync({
        env: { RIGLOCK_HOME: home, CI: "", GITHUB_ACTIONS: "", PYTEST_CURRENT_TEST: "" },
        riglockHome: home,
        autoUpdateMode: "patch",
        nowMs: 1_700_000_000_000,
        pythonProbe: async () => realPy,
        healthCheck: async (_py, _app, expected) => ({ ok: true, output: `riglock ${expected}` }),
        fetcher: async (url) => {
          if (url === GITHUB_RELEASES_API) return releasesJson;
          if (url.includes("v0.6.2") && url.endsWith("SHA256SUMS.txt")) return patchArch.sums;
          if (url.includes("v0.6.2")) return patchArch.bytes;
          if (url.includes("v0.7.0") && url.endsWith("SHA256SUMS.txt")) return minorArch.sums;
          if (url.includes("v0.7.0")) return minorArch.bytes;
          throw new Error(`unexpected URL ${url}`);
        },
      });
      assert.equal(syncPatch.action, "upgraded");
      assert.equal(syncPatch.targetVersion, "0.6.2");
      assert.deepEqual(syncPatch.upgradeOffer, { currentVersion: "0.6.2", targetVersion: "0.7.0" });
      assert.match(readFileSync(join(appDir, "riglock", "__init__.py"), "utf8"), /0\.6\.2/);

      // mode=all silently upgrades to 0.7.0 (cached within 24h!)
      const syncAll = await runCoreAutoSync({
        env: { RIGLOCK_HOME: home, CI: "", GITHUB_ACTIONS: "", PYTEST_CURRENT_TEST: "" },
        riglockHome: home,
        autoUpdateMode: "all",
        nowMs: 1_700_000_005_000,
        pythonProbe: async () => realPy,
        healthCheck: async (_py, _app, expected) => ({ ok: true, output: `riglock ${expected}` }),
        fetcher: async (url) => {
          if (url === GITHUB_RELEASES_API) throw new Error("should hit 24h cache");
          if (url.includes("v0.7.0") && url.endsWith("SHA256SUMS.txt")) return minorArch.sums;
          if (url.includes("v0.7.0")) return minorArch.bytes;
          throw new Error(`unexpected URL ${url}`);
        },
      });
      assert.equal(syncAll.action, "upgraded");
      assert.equal(syncAll.targetVersion, "0.7.0");
      assert.match(readFileSync(join(appDir, "riglock", "__init__.py"), "utf8"), /0\.7\.0/);

      // RIGLOCK_NO_AUTO_BOOTSTRAP=1 disables auto-bootstrap on empty home
      const emptyHome = join(home, "empty");
      await mkdir(emptyHome, { recursive: true });
      const disabledBoot = await ensureRigLockReady({
        env: { RIGLOCK_HOME: emptyHome, RIGLOCK_NO_AUTO_BOOTSTRAP: "1", PATH: "" },
        riglockHome: emptyHome,
      });
      assert.equal(disabledBoot.phase, "disabled");
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  it("worker activate triggers non-blocking bootstrap and live status bar updates", async () => {
    const realPy = await getRealPythonForTests();
    const home = await mkCanonicalTemp("riglock-wboot-");
    try {
      const archive = makeFakeReleaseArchive("0.6.1", process.platform);
      const fake = createFakeOrca([], null);
      configureWorkerForTests({
        env: { RIGLOCK_HOME: home, PATH: "", CI: "", GITHUB_ACTIONS: "", PYTEST_CURRENT_TEST: "" },
        coreSyncDelayMs: 60_000,
        bootstrap: {
          riglockHome: home,
          pythonProbe: async () => realPy,
          healthCheck: async (_py, _app, expected) => ({ ok: true, output: `riglock ${expected}` }),
          fetcher: async (url) => {
            if (url === GITHUB_RELEASES_API) {
              return Buffer.from(JSON.stringify([{ tag_name: "v0.6.1", draft: false, prerelease: false }]), "utf8");
            }
            if (url.endsWith("SHA256SUMS.txt")) return archive.sums;
            return archive.bytes;
          },
        },
      });

      activate(fake.orca);
      // getState returns immediately (non-blocking)
      const immediate = (await fake.request("riglock.getState")) as { bootstrap?: { phase: string } };
      assert.ok(immediate.bootstrap);

      // Wait briefly for fire-and-forget bootstrap to settle
      for (let i = 0; i < 60; i += 1) {
        const cur = (await fake.request("riglock.getState")) as { bootstrap?: { phase: string; version: string | null } };
        if (cur.bootstrap?.phase === "ready") break;
        await new Promise((r) => setTimeout(r, 25));
      }
      const settled = (await fake.request("riglock.getState")) as { bootstrap?: { phase: string; version: string | null } };
      assert.equal(settled.bootstrap?.phase, "ready");
      assert.equal(settled.bootstrap?.version, "0.6.1");
      const statusTexts = fake.calls
        .filter((c) => c.method === "statusBar.update")
        .map((c) => String((c.params as { text?: string })?.text ?? ""));
      assert.ok(statusTexts.some((t) => t.includes("Installing v0.6.1")));
      deactivate();
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  it("AUDIT P0: unmocked real release archives (.zip and .tar.gz) bootstrap and run snapshot/stats isolated from decoy cwd", async () => {
    const realPy = await getRealPythonForTests();
    const root = await mkCanonicalTemp("riglock-real-e2e-");
    try {
      const releaseDir = join(root, "dist-rel");
      const targetRepo = join(root, "target-repo");
      const decoyCwd = join(root, "decoy-cwd");
      await mkdir(targetRepo, { recursive: true });
      await mkdir(join(decoyCwd, "riglock"), { recursive: true });
      await writeFile(join(decoyCwd, "riglock", "__init__.py"), "raise SystemExit(99)\n", "utf8");
      await writeFile(join(decoyCwd, "riglock", "__main__.py"), "print('DECOY'); raise SystemExit(99)\n", "utf8");

      const initGit = spawnSync("git", ["init", targetRepo], { encoding: "utf8" });
      assert.equal(initGit.status, 0, initGit.stderr);

      const buildRes = spawnSync(
        realPy.command,
        [...realPy.prefixArgs, "-B", join(REPO_ROOT_FOR_TESTS, "scripts", "build_release.py"), "--output-dir", releaseDir, "--check"],
        { cwd: REPO_ROOT_FOR_TESTS, encoding: "utf8" },
      );
      assert.equal(buildRes.status, 0, buildRes.stderr || buildRes.stdout);

      const version = JSON.parse(readFileSync(join(REPO_ROOT_FOR_TESTS, "package.json"), "utf8")).version as string;
      const sumsBytes = readFileSync(join(releaseDir, "SHA256SUMS.txt"));

      for (const plat of ["win32", "linux"] as const) {
        const home = join(root, `home-${plat}`);
        await mkdir(home, { recursive: true });
        const ext = plat === "win32" ? "zip" : "tar.gz";
        const archName = `riglock-v${version}.${ext}`;
        const archBytes = readFileSync(join(releaseDir, archName));

        // NO healthCheck stub! Exercises the real isolated riglock CLI health check.
        const state = await ensureRigLockReady({
          env: { RIGLOCK_HOME: home, PATH: "" },
          platform: plat,
          riglockHome: home,
          targetVersion: version,
          pythonProbe: async () => realPy,
          fetcher: async (url) => {
            if (url.endsWith("SHA256SUMS.txt")) return sumsBytes;
            if (url.endsWith(archName)) return archBytes;
            throw new Error(`unexpected URL ${url}`);
          },
        });
        assert.equal(state.phase, "ready", `${plat}: ${state.errorCode} ${state.errorDetail}`);
        assert.equal(state.version, version);

        const appDir = join(home, "app");
        for (const cliArgs of [
          ["snapshot", "--repo", targetRepo, "--json"],
          ["stats", "--repo", targetRepo, "--json"],
        ]) {
          const proc = spawnSync(realPy.command, buildRigLockCliArgs(appDir, realPy.prefixArgs, cliArgs), {
            cwd: decoyCwd,
            env: {
              ...process.env,
              PYTHONPATH: decoyCwd,
              RIGLOCK_HOME: home,
              RIGLOCK_NO_UPDATE_CHECK: "1",
              RIGLOCK_NO_AUTO_UPDATE: "1",
            },
            encoding: "utf8",
          });
          assert.equal(proc.status, 0, `${plat} ${cliArgs.join(" ")} failed: ${proc.stderr}\n${proc.stdout}`);
          assert.doesNotMatch(proc.stdout, /DECOY/);
          const parsed = JSON.parse(proc.stdout) as Record<string, unknown>;
          if (cliArgs[0] === "snapshot") {
            assert.equal(parsed.schema, "riglock-snapshot-v1");
          }
        }
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("AUDIT P0: unmarked partial app, app.prev, and .app.prev.tmp survive untouched on install, failure, and retry", async () => {
    const realPy = await getRealPythonForTests();
    const home = await mkCanonicalTemp("riglock-unmarked-");
    try {
      const appDir = join(home, "app");
      const prevDir = join(home, "app.prev");
      const tmpPrevDir = join(home, ".app.prev.tmp");
      await mkdir(appDir, { recursive: true });
      await mkdir(prevDir, { recursive: true });
      await mkdir(tmpPrevDir, { recursive: true });
      await writeFile(join(appDir, "user.txt"), "keep-app", "utf8");
      await writeFile(join(prevDir, "user.txt"), "keep-prev", "utf8");
      await writeFile(join(tmpPrevDir, "user.txt"), "keep-tmp", "utf8");

      const archive = makeFakeReleaseArchive("0.6.1", process.platform);
      const fetcher = async (url: string) => (url.endsWith("SHA256SUMS.txt") ? archive.sums : archive.bytes);

      // 1. Partial unmarked app stops immediately
      const r1 = await installCoreArchive("0.6.1", { env: { RIGLOCK_HOME: home }, riglockHome: home, pythonProbe: async () => realPy, fetcher });
      assert.equal(r1.ok, false);
      assert.equal(readFileSync(join(appDir, "user.txt"), "utf8"), "keep-app");
      assert.equal(readFileSync(join(prevDir, "user.txt"), "utf8"), "keep-prev");
      assert.equal(readFileSync(join(tmpPrevDir, "user.txt"), "utf8"), "keep-tmp");

      // 2. Retry via ensureRigLockReady also preserves all three unmarked dirs
      const r2 = await ensureRigLockReady({
        env: { RIGLOCK_HOME: home, PATH: "" },
        riglockHome: home,
        pythonProbe: async () => realPy,
        fetcher,
        force: true,
      });
      assert.equal(r2.phase, "error");
      assert.equal(readFileSync(join(appDir, "user.txt"), "utf8"), "keep-app");
      assert.equal(readFileSync(join(prevDir, "user.txt"), "utf8"), "keep-prev");
      assert.equal(readFileSync(join(tmpPrevDir, "user.txt"), "utf8"), "keep-tmp");

      // 3. Even if app IS removed, unmarked app.prev still blocks install and survives
      await rm(appDir, { recursive: true, force: true });
      const r3 = await installCoreArchive("0.6.1", { env: { RIGLOCK_HOME: home }, riglockHome: home, pythonProbe: async () => realPy, fetcher });
      assert.equal(r3.ok, false);
      assert.equal(existsSync(appDir), false);
      assert.equal(readFileSync(join(prevDir, "user.txt"), "utf8"), "keep-prev");
      assert.equal(readFileSync(join(tmpPrevDir, "user.txt"), "utf8"), "keep-tmp");
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  it("AUDIT P1: refuses to write managed files or locks when RIGLOCK_HOME is inside a Git working tree", async () => {
    const realPy = await getRealPythonForTests();
    const repoDir = await mkCanonicalTemp("riglock-gitguard-");
    try {
      const init = spawnSync("git", ["init", repoDir], { encoding: "utf8" });
      assert.equal(init.status, 0, init.stderr);
      const insideHome = join(repoDir, ".riglock");
      assert.ok(findEnclosingGitRoot(insideHome));

      let fetchCalls = 0;
      const fetcher = async () => {
        fetchCalls += 1;
        throw new Error("must not fetch when target is inside Git repo");
      };

      const bootState = await ensureRigLockReady({
        env: { RIGLOCK_HOME: insideHome, PATH: "" },
        riglockHome: insideHome,
        pythonProbe: async () => realPy,
        fetcher,
        force: true,
      });
      assert.equal(bootState.phase, "disabled");
      assert.equal(fetchCalls, 0);
      assert.equal(existsSync(insideHome), false);

      const instRes = await installCoreArchive("0.6.1", {
        env: { RIGLOCK_HOME: insideHome },
        riglockHome: insideHome,
        pythonProbe: async () => realPy,
        fetcher,
      });
      assert.equal(instRes.ok, false);
      assert.equal(existsSync(insideHome), false);

      const syncRes = await runCoreAutoSync({
        env: { RIGLOCK_HOME: insideHome, CI: "", GITHUB_ACTIONS: "", PYTEST_CURRENT_TEST: "" },
        riglockHome: insideHome,
        autoUpdateMode: "all",
        fetcher,
      });
      assert.equal(syncRes.action, "skipped");
      assert.equal(existsSync(insideHome), false);

      const fake = createFakeOrca([], null);
      configureWorkerForTests({
        env: { RIGLOCK_HOME: insideHome, PATH: "", CI: "", GITHUB_ACTIONS: "", PYTEST_CURRENT_TEST: "" },
        coreSyncDelayMs: 10,
        bootstrap: { riglockHome: insideHome, pythonProbe: async () => realPy, fetcher },
      });
      activate(fake.orca);
      await new Promise((r) => setTimeout(r, 60));
      deactivate();

      const status = spawnSync("git", ["-C", repoDir, "status", "--porcelain"], { encoding: "utf8" });
      assert.equal(status.status, 0);
      assert.equal(status.stdout.trim(), "", "git working tree must remain completely clean");
    } finally {
      await rm(repoDir, { recursive: true, force: true });
    }
  });

  it("AUDIT P1: Node and Python updater.lock are mutually exclusive in both directions without clobbering lock content", async () => {
    const realPy = await getRealPythonForTests();
    const home = await mkCanonicalTemp("riglock-lock-");
    try {
      const lockPath = join(home, "updater.lock");
      await writeFile(lockPath, "SENTINEL", "utf8");

      // Direction A: Node holds lock -> Python acquire_updater_lock() returns False and preserves content
      const nodeLock = await acquireUpdaterLock(lockPath, realPy, process.env);
      assert.ok(nodeLock, "Node should acquire free lock");
      try {
        const pyCheckWhileLocked = spawnSync(
          realPy.command,
          [
            ...realPy.prefixArgs,
            "-X",
            "utf8",
            "-I",
            "-B",
            "-c",
            "import pathlib, sys; sys.path.insert(0, sys.argv[1]); from riglock.updater import acquire_updater_lock\nwith acquire_updater_lock(pathlib.Path(sys.argv[2])) as got:\n    print('ACQUIRED' if got else 'BLOCKED')",
            REPO_ROOT_FOR_TESTS,
            lockPath,
          ],
          { encoding: "utf8" },
        );
        assert.equal(pyCheckWhileLocked.status, 0, pyCheckWhileLocked.stderr);
        assert.equal(pyCheckWhileLocked.stdout.trim(), "BLOCKED");
      } finally {
        await nodeLock.release();
      }
      assert.equal(readFileSync(lockPath, "utf8"), "SENTINEL");

      // Direction B: Python holds lock -> Node acquireUpdaterLock() returns null and preserves content
      const pyHolder = spawn(
        realPy.command,
        [
          ...realPy.prefixArgs,
          "-X",
          "utf8",
          "-I",
          "-B",
          "-c",
          "import pathlib, sys; sys.path.insert(0, sys.argv[1]); from riglock.updater import acquire_updater_lock\nwith acquire_updater_lock(pathlib.Path(sys.argv[2])) as got:\n    sys.stdout.write('HELD\\n' if got else 'FAIL\\n'); sys.stdout.flush(); sys.stdin.read()",
          REPO_ROOT_FOR_TESTS,
          lockPath,
        ],
        { stdio: ["pipe", "pipe", "pipe"] },
      );
      pyHolder.stderr.resume();
      const pyHolderClosed = new Promise<void>((r) => {
        pyHolder.once("close", () => r());
      });
      try {
        await new Promise<void>((resolveReady, rejectReady) => {
          let buf = "";
          pyHolder.stdout.on("data", (c: Buffer) => {
            buf += c.toString("utf8");
            if (buf.includes("HELD")) resolveReady();
            else if (buf.includes("FAIL")) rejectReady(new Error("Python holder failed to lock"));
          });
          pyHolder.once("error", rejectReady);
        });

        const contested = await acquireUpdaterLock(lockPath, realPy, process.env);
        assert.equal(contested, null, "Node MUST be blocked while Python holds updater.lock");
      } finally {
        pyHolder.stdin.end();
        pyHolder.stdout.resume();
        await pyHolderClosed;
      }
      assert.equal(readFileSync(lockPath, "utf8"), "SENTINEL");

      // After Python releases, Node can acquire cleanly
      const afterRelease = await acquireUpdaterLock(lockPath, realPy, process.env);
      assert.ok(afterRelease, "Node should acquire lock after Python releases");
      await afterRelease.release();
      assert.equal(readFileSync(lockPath, "utf8"), "SENTINEL");
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  it("AUDIT RECHECK P1: locked app.prev during failing upgrade + retry preserves last working install in app", async () => {
    const realPy = await getRealPythonForTests();
    const home = await mkCanonicalTemp("riglock-locked-prev-");
    try {
      const appDir = join(home, "app");
      const prevDir = join(home, "app.prev");
      const v1 = makeFakeReleaseArchive("0.6.0", process.platform);
      const v2 = makeFakeReleaseArchive("0.6.1", process.platform);
      const v3 = makeFakeReleaseArchive("0.6.2", process.platform);

      // Install v1, then v2 so both app (v2) and app.prev (v1) exist and are managed.
      const i1 = await installCoreArchive("0.6.0", {
        env: { RIGLOCK_HOME: home },
        riglockHome: home,
        pythonProbe: async () => realPy,
        healthCheck: async (_py, _app, exp) => ({ ok: true, output: `riglock ${exp}` }),
        fetcher: async (u) => (u.endsWith("SHA256SUMS.txt") ? v1.sums : v1.bytes),
      });
      assert.equal(i1.ok, true);
      const i2 = await installCoreArchive("0.6.1", {
        env: { RIGLOCK_HOME: home },
        riglockHome: home,
        pythonProbe: async () => realPy,
        healthCheck: async (_py, _app, exp) => ({ ok: true, output: `riglock ${exp}` }),
        fetcher: async (u) => (u.endsWith("SHA256SUMS.txt") ? v2.sums : v2.bytes),
      });
      assert.equal(i2.ok, true);
      await writeFile(join(appDir, "current-marker.txt"), "CURRENT-V2", "utf8");

      // Hold open file handle on app.prev/.riglock-managed-install via Python subprocess.
      const prevMarkerPath = join(prevDir, MANAGED_MARKER);
      const holder = spawn(
        realPy.command,
        [
          ...realPy.prefixArgs,
          "-X",
          "utf8",
          "-I",
          "-B",
          "-c",
          "import sys; fh = open(sys.argv[1], 'ab'); sys.stdout.write('OPEN\\n'); sys.stdout.flush(); sys.stdin.read(); fh.close()",
          prevMarkerPath,
        ],
        { stdio: ["pipe", "pipe", "pipe"] },
      );
      holder.stderr.resume();
      const holderClosed = new Promise<void>((r) => holder.once("close", () => r()));
      try {
        await new Promise<void>((resolveOpen, rejectOpen) => {
          let out = "";
          holder.stdout.on("data", (c: Buffer) => {
            out += c.toString("utf8");
            if (out.includes("OPEN")) resolveOpen();
          });
          holder.once("error", rejectOpen);
        });

        // Attempt upgrade to v3 with rejecting health check while app.prev marker is locked.
        const rLocked = await installCoreArchive("0.6.2", {
          env: { RIGLOCK_HOME: home },
          riglockHome: home,
          pythonProbe: async () => realPy,
          healthCheck: async () => {
            throw new Error("boom");
          },
          fetcher: async (u) => (u.endsWith("SHA256SUMS.txt") ? v3.sums : v3.bytes),
        });
        assert.equal(rLocked.ok, false);
        assert.equal(readFileSync(join(appDir, "current-marker.txt"), "utf8"), "CURRENT-V2");
        assert.equal(existsSync(join(appDir, "riglock", "__main__.py")), true);
      } finally {
        holder.stdin.end();
        holder.stdout.resume();
        await holderClosed;
      }

      // Retry after unlock with rejecting health check: app (v2) MUST survive intact!
      const rRetryFail = await installCoreArchive("0.6.2", {
        env: { RIGLOCK_HOME: home },
        riglockHome: home,
        pythonProbe: async () => realPy,
        healthCheck: async () => {
          throw new Error("boom again");
        },
        fetcher: async (u) => (u.endsWith("SHA256SUMS.txt") ? v3.sums : v3.bytes),
      });
      assert.equal(rRetryFail.ok, false);
      if (!rRetryFail.ok) assert.equal(rRetryFail.errorCode, "health_check_failed");
      assert.equal(readFileSync(join(appDir, "current-marker.txt"), "utf8"), "CURRENT-V2");
      assert.equal(existsSync(join(appDir, "riglock", "__main__.py")), true);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  it("AUDIT RECHECK P1: retry recovers healthy .app.prev.tmp (never deleting it) and preserves unhealthy .app.prev.tmp", async () => {
    const realPy = await getRealPythonForTests();
    const home = await mkCanonicalTemp("riglock-tmp-recover-");
    try {
      const tmpPrev = join(home, ".app.prev.tmp");
      await mkdir(join(tmpPrev, "riglock"), { recursive: true });
      await writeFile(join(tmpPrev, "riglock", "__init__.py"), '__version__ = "0.6.0"\n', "utf8");
      await writeFile(join(tmpPrev, "riglock", "__main__.py"), "# cli\n", "utf8");
      await writeFile(join(tmpPrev, MANAGED_MARKER), MANAGED_MARKER_VALUE, "utf8");
      await writeFile(join(tmpPrev, "unique.txt"), "SAVE-ME", "utf8");

      const v2 = makeFakeReleaseArchive("0.6.1", process.platform);
      // Case A: When .app.prev.tmp fails health check, abort with io_error and leave it untouched.
      const resUnhealthy = await installCoreArchive("0.6.1", {
        env: { RIGLOCK_HOME: home },
        riglockHome: home,
        pythonProbe: async () => realPy,
        healthCheck: async () => ({ ok: false, output: "", error: "unhealthy" }),
        fetcher: async (u) => (u.endsWith("SHA256SUMS.txt") ? v2.sums : v2.bytes),
      });
      assert.equal(resUnhealthy.ok, false);
      if (!resUnhealthy.ok) assert.equal(resUnhealthy.errorCode, "io_error");
      assert.equal(readFileSync(join(tmpPrev, "unique.txt"), "utf8"), "SAVE-ME");

      // Case B: When .app.prev.tmp is healthy, recover it into app before swapping so unique.txt is preserved in app.prev.
      const resRecovered = await installCoreArchive("0.6.1", {
        env: { RIGLOCK_HOME: home },
        riglockHome: home,
        pythonProbe: async () => realPy,
        healthCheck: async (_py, _app, exp) => ({ ok: true, output: `riglock ${exp}` }),
        fetcher: async (u) => (u.endsWith("SHA256SUMS.txt") ? v2.sums : v2.bytes),
      });
      assert.equal(resRecovered.ok, true);
      assert.equal(readFileSync(join(home, "app.prev", "unique.txt"), "utf8"), "SAVE-ME");
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  it("AUDIT RECHECK P1: stage rmSync EBUSY preserves structured error AND releases lock while Node stays alive", async () => {
    const realPy = await getRealPythonForTests();
    const home = await mkCanonicalTemp("riglock-stage-busy-");
    let releaseHolder: (() => Promise<void>) | null = null;
    try {
      const res = await installCoreArchive("0.6.1", {
        env: { RIGLOCK_HOME: home },
        riglockHome: home,
        pythonProbe: async () => realPy,
        fetcher: async () => {
          const stages = (await readdir(home)).filter((n) => n.startsWith(".stage-"));
          assert.equal(stages.length, 1);
          const busyPath = join(home, stages[0]!, "busy.lock");
          const h = spawn(
            realPy.command,
            [
              ...realPy.prefixArgs,
              "-X",
              "utf8",
              "-I",
              "-B",
              "-c",
              "import sys; fh = open(sys.argv[1], 'ab'); sys.stdout.write('OPEN\\n'); sys.stdout.flush(); sys.stdin.read(); fh.close()",
              busyPath,
            ],
            { stdio: ["pipe", "pipe", "pipe"] },
          );
          h.stderr.resume();
          const closed = new Promise<void>((r) => h.once("close", () => r()));
          releaseHolder = async () => {
            h.stdin.end();
            h.stdout.resume();
            await closed;
          };
          await new Promise<void>((resolveOpen, rejectOpen) => {
            let out = "";
            h.stdout.on("data", (c: Buffer) => {
              out += c.toString("utf8");
              if (out.includes("OPEN")) resolveOpen();
            });
            h.once("error", rejectOpen);
          });
          throw new Error("ENOTFOUND simulated offline");
        },
      });
      assert.equal(res.ok, false);
      if (!res.ok) assert.equal(res.errorCode, "offline");

      // While THIS Node process is still alive (and busy.lock is still open!), Python MUST acquire updater.lock!
      const lockPath = join(home, "updater.lock");
      const pyCheck = spawnSync(
        realPy.command,
        [
          ...realPy.prefixArgs,
          "-X",
          "utf8",
          "-I",
          "-B",
          "-c",
          "import pathlib, sys; sys.path.insert(0, sys.argv[1]); from riglock.updater import acquire_updater_lock\nwith acquire_updater_lock(pathlib.Path(sys.argv[2])) as got:\n    print('ACQUIRED' if got else 'BLOCKED')",
          REPO_ROOT_FOR_TESTS,
          lockPath,
        ],
        { encoding: "utf8" },
      );
      assert.equal(pyCheck.status, 0, pyCheck.stderr);
      assert.equal(pyCheck.stdout.trim(), "ACQUIRED");
    } finally {
      if (releaseHolder) {
        const fn: () => Promise<void> = releaseHolder;
        await fn();
      }
      await rm(home, { recursive: true, force: true });
    }
  });

  it("AUDIT RECHECK P1: deleting managed marker during download aborts swap without rotating app", async () => {
    const realPy = await getRealPythonForTests();
    const home = await mkCanonicalTemp("riglock-toctou-");
    try {
      const appDir = join(home, "app");
      await mkdir(join(appDir, "riglock"), { recursive: true });
      await writeFile(join(appDir, "riglock", "__init__.py"), '__version__ = "0.6.0"\n', "utf8");
      await writeFile(join(appDir, "riglock", "__main__.py"), "# cli\n", "utf8");
      await writeFile(join(appDir, MANAGED_MARKER), MANAGED_MARKER_VALUE, "utf8");
      await writeFile(join(appDir, "mine.txt"), "USER-OWNED", "utf8");

      const v2 = makeFakeReleaseArchive("0.6.1", process.platform);
      let removed = false;
      const res = await installCoreArchive("0.6.1", {
        env: { RIGLOCK_HOME: home },
        riglockHome: home,
        pythonProbe: async () => realPy,
        healthCheck: async (_py, _app, exp) => ({ ok: true, output: `riglock ${exp}` }),
        fetcher: async (u) => {
          if (!removed) {
            removed = true;
            await rm(join(appDir, MANAGED_MARKER), { force: true });
          }
          return u.endsWith("SHA256SUMS.txt") ? v2.sums : v2.bytes;
        },
      });
      assert.equal(res.ok, false);
      if (!res.ok) assert.equal(res.errorCode, "io_error");
      assert.equal(readFileSync(join(appDir, "mine.txt"), "utf8"), "USER-OWNED");
      assert.equal(existsSync(join(home, "app.prev")), false);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  it("AUDIT RECHECK ROUND 3 P1: incomplete rollback + retry broken candidate recovers and preserves working app", async () => {
    const realPy = await getRealPythonForTests();
    const root = await mkCanonicalTemp("riglock-r3-broken-");
    let releaseBlocker: (() => Promise<void>) | null = null;
    try {
      const releaseDir = join(root, "rel");
      const home = join(root, "home");
      const checkingFlag = join(root, "checking.flag");
      const gateFlag = join(root, "gate.flag");
      await mkdir(home, { recursive: true });

      const buildRes = spawnSync(
        realPy.command,
        [...realPy.prefixArgs, "-B", join(REPO_ROOT_FOR_TESTS, "scripts", "build_release.py"), "--output-dir", releaseDir, "--check"],
        { cwd: REPO_ROOT_FOR_TESTS, encoding: "utf8" },
      );
      assert.equal(buildRes.status, 0, buildRes.stderr || buildRes.stdout);

      const version = JSON.parse(readFileSync(join(REPO_ROOT_FOR_TESTS, "package.json"), "utf8")).version as string;
      const ext = process.platform === "win32" ? "zip" : "tar.gz";
      const archName = `riglock-v${version}.${ext}`;
      const goodZipName = `riglock-v${version}.zip`;
      const goodZipPath = join(releaseDir, goodZipName);
      const goodZipBytes = readFileSync(goodZipPath);
      const goodSumsBytes = readFileSync(join(releaseDir, "SHA256SUMS.txt"));

      // Base64-encode broken __main__.py to avoid multi-layer string escaping bugs.
      // Signals checking.flag, waits up to 5s for gate.flag, prints BROKEN_CLI, exits 1.
      const brokenMainSource = [
        "import os, sys, time",
        `open(${JSON.stringify(checkingFlag)}, 'w').write('checking')`,
        "deadline = time.monotonic() + 5.0",
        `while time.monotonic() < deadline and not os.path.exists(${JSON.stringify(gateFlag)}):`,
        "    time.sleep(0.02)",
        "print('BROKEN_CLI', flush=True)",
        "sys.exit(1)",
        "",
      ].join("\n");
      const brokenMainB64 = Buffer.from(brokenMainSource, "utf8").toString("base64");

      const brokenZipPath = join(root, `broken-${goodZipName}`);
      const makeBroken = spawnSync(
        realPy.command,
        [
          ...realPy.prefixArgs,
          "-X",
          "utf8",
          "-I",
          "-B",
          "-c",
          [
            "import base64, sys, zipfile",
            "src, dst, b64 = sys.argv[1], sys.argv[2], sys.argv[3]",
            "payload = base64.b64decode(b64)",
            "with zipfile.ZipFile(src, 'r') as zin, zipfile.ZipFile(dst, 'w', zipfile.ZIP_DEFLATED) as zout:",
            "    for info in zin.infolist():",
            "        data = payload if info.filename.endswith('/riglock/__main__.py') else zin.read(info.filename)",
            "        zout.writestr(info, data)",
          ].join("\n"),
          goodZipPath,
          brokenZipPath,
          brokenMainB64,
        ],
        { encoding: "utf8" },
      );
      assert.equal(makeBroken.status, 0, makeBroken.stderr);
      const brokenBytes = readFileSync(brokenZipPath);
      const brokenSums = Buffer.from(`${sha256Hex(brokenBytes)}  ${goodZipName}\n`, "utf8");

      // Sanity-check the generated broken __main__.py compiles cleanly with zero SyntaxError.
      const syntaxCheck = spawnSync(
        realPy.command,
        [...realPy.prefixArgs, "-X", "utf8", "-I", "-B", "-c", "import base64, sys; compile(base64.b64decode(sys.argv[1]), '<broken>', 'exec')", brokenMainB64],
        { encoding: "utf8" },
      );
      assert.equal(syntaxCheck.status, 0, syntaxCheck.stderr);

      // Install real good ZIP twice so both app and app.prev exist, and mark current app uniquely.
      const goodFetcher = async (u: string) => (u.endsWith("SHA256SUMS.txt") ? goodSumsBytes : goodZipBytes);
      const i1 = await installCoreArchive(version, {
        env: { RIGLOCK_HOME: home },
        platform: "win32",
        riglockHome: home,
        pythonProbe: async () => realPy,
        fetcher: goodFetcher,
      });
      assert.equal(i1.ok, true, i1.ok ? "" : i1.errorDetail);
      const i2 = await installCoreArchive(version, {
        env: { RIGLOCK_HOME: home },
        platform: "win32",
        riglockHome: home,
        pythonProbe: async () => realPy,
        fetcher: goodFetcher,
      });
      assert.equal(i2.ok, true, i2.ok ? "" : i2.errorDetail);
      assert.ok(archName);

      const appDir = join(home, "app");
      const tmpPrevDir = join(home, ".app.prev.tmp");
      const prevDir = join(home, "app.prev");
      await writeFile(join(appDir, "current.txt"), "WORKING-CURRENT", "utf8");

      // Attempt broken upgrade; block removal of NEW app deterministically per OS.
      const brokenFetcher = async (u: string) => (u.endsWith("SHA256SUMS.txt") ? brokenSums : brokenBytes);
      let posixDiscardBlocked = false;
      const attempt1Promise = installCoreArchive(version, {
        env: { RIGLOCK_HOME: home },
        platform: "win32",
        riglockHome: home,
        pythonProbe: async () => realPy,
        fetcher: brokenFetcher,
        renameDir:
          process.platform !== "win32"
            ? async (from, to) => {
                if (!posixDiscardBlocked && from === appDir && to.includes(".app.discard.")) {
                  posixDiscardBlocked = true;
                  const err = new Error("EACCES simulated quarantine rename blocked") as NodeJS.ErrnoException;
                  err.code = "EACCES";
                  throw err;
                }
                await rename(from, to);
              }
            : undefined,
      });

      // Wait until the broken candidate actually starts its health check (checking.flag exists).
      for (let i = 0; i < 250; i += 1) {
        if (existsSync(checkingFlag) && existsSync(join(tmpPrevDir, "current.txt"))) break;
        await new Promise((r) => setTimeout(r, 20));
      }
      assert.equal(existsSync(checkingFlag), true, "broken candidate health check must have started");
      assert.equal(existsSync(join(tmpPrevDir, "current.txt")), true, "displaced good app should be in .app.prev.tmp");

      if (process.platform === "win32") {
        const h = spawn(
          realPy.command,
          [
            ...realPy.prefixArgs,
            "-X",
            "utf8",
            "-I",
            "-B",
            "-c",
            "import sys; fh = open(sys.argv[1], 'ab'); print('LOCKED', flush=True); sys.stdin.read(); fh.close()",
            join(appDir, MANAGED_MARKER),
          ],
          { stdio: ["pipe", "pipe", "pipe"] },
        );
        h.stderr.resume();
        const hClosed = new Promise<void>((r) => h.once("close", () => r()));
        releaseBlocker = async () => {
          h.stdin.end();
          h.stdout.resume();
          await hClosed;
        };
        await new Promise<void>((resolveLocked, rejectLocked) => {
          let out = "";
          let settled = false;
          h.stdout.on("data", (c: Buffer) => {
            out += c.toString("utf8");
            if (!settled && out.includes("LOCKED")) {
              settled = true;
              resolveLocked();
            }
          });
          h.once("error", (err) => {
            if (!settled) {
              settled = true;
              rejectLocked(err);
            }
          });
          h.once("close", (code) => {
            if (!settled) {
              settled = true;
              rejectLocked(new Error(`Marker holder exited early with code ${String(code)}`));
            }
          });
        });
      }

      // Release broken __main__.py so health check exits 1 while app removal is blocked.
      await writeFile(gateFlag, "go", "utf8");

      const attempt1 = await attempt1Promise;
      assert.equal(attempt1.ok, false);
      if (!attempt1.ok) {
        assert.equal(attempt1.errorCode, "health_check_failed");
        assert.match(attempt1.errorDetail, /rollback incomplete/);
        assert.equal(existsSync(join(tmpPrevDir, "current.txt")), true);
        assert.equal(existsSync(prevDir), true);
      }
      if (process.platform !== "win32") {
        assert.equal(posixDiscardBlocked, true, "POSIX renameDir hook must have blocked appDir quarantine");
      }

      if (releaseBlocker) {
        await releaseBlocker();
        releaseBlocker = null;
      }

      // Retry the EXACT same broken ZIP: recovers working app first and skips re-applying >= target version.
      const attempt2 = await installCoreArchive(version, {
        env: { RIGLOCK_HOME: home },
        platform: "win32",
        riglockHome: home,
        pythonProbe: async () => realPy,
        fetcher: brokenFetcher,
      });
      assert.equal(attempt2.ok, true);
      if (attempt2.ok) {
        assert.equal(attempt2.skipped, true);
        assert.equal(attempt2.version, version);
      }
      assert.equal(readFileSync(join(appDir, "current.txt"), "utf8"), "WORKING-CURRENT");
      const verCheck = spawnSync(realPy.command, buildRigLockCliArgs(appDir, realPy.prefixArgs, ["--version"]), {
        encoding: "utf8",
      });
      assert.equal(verCheck.status, 0, verCheck.stderr);
      assert.match(verCheck.stdout, new RegExp(version.replace(/\./g, "\\.")));
    } finally {
      if (releaseBlocker) {
        const fn: () => Promise<void> = releaseBlocker;
        await fn();
      }
      await rm(root, { recursive: true, force: true });
    }
  });

  it("AUDIT ROUND 4 P1: revoking app managed marker during async recovery health check aborts cleanly and keeps app/mine + .app.prev.tmp", async () => {
    const realPy = await getRealPythonForTests();
    const home = await mkCanonicalTemp("riglock-r4-race-");
    try {
      const appDir = join(home, "app");
      const tmpPrevDir = join(home, ".app.prev.tmp");
      await mkdir(join(appDir, "riglock"), { recursive: true });
      await mkdir(join(tmpPrevDir, "riglock"), { recursive: true });
      await writeFile(join(appDir, "riglock", "__init__.py"), '__version__ = "0.6.1"\n', "utf8");
      await writeFile(join(appDir, "riglock", "__main__.py"), "# broken\n", "utf8");
      await writeFile(join(appDir, MANAGED_MARKER), MANAGED_MARKER_VALUE, "utf8");
      await writeFile(join(tmpPrevDir, "riglock", "__init__.py"), '__version__ = "0.6.0"\n', "utf8");
      await writeFile(join(tmpPrevDir, "riglock", "__main__.py"), "# good\n", "utf8");
      await writeFile(join(tmpPrevDir, MANAGED_MARKER), MANAGED_MARKER_VALUE, "utf8");
      await writeFile(join(tmpPrevDir, "current.txt"), "KEEP-TMP", "utf8");

      const v2 = makeFakeReleaseArchive("0.6.1", process.platform);
      const res = await installCoreArchive("0.6.1", {
        env: { RIGLOCK_HOME: home },
        riglockHome: home,
        pythonProbe: async () => realPy,
        healthCheck: async (_py, dir) => {
          if (dir === appDir) {
            // Simulate concurrent revocation of management on app during async health check!
            await rm(join(appDir, MANAGED_MARKER), { force: true });
            await writeFile(join(appDir, "mine.txt"), "UNMANAGED-KEEP", "utf8");
            return { ok: false, output: "", error: "broken app" };
          }
          return { ok: true, output: "riglock 0.6.0" };
        },
        fetcher: async (u) => (u.endsWith("SHA256SUMS.txt") ? v2.sums : v2.bytes),
      });
      assert.equal(res.ok, false);
      if (!res.ok) assert.equal(res.errorCode, "io_error");
      assert.equal(readFileSync(join(appDir, "mine.txt"), "utf8"), "UNMANAGED-KEEP");
      assert.equal(readFileSync(join(tmpPrevDir, "current.txt"), "utf8"), "KEEP-TMP");
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  it("PR43 CR #2 + Proxy: strict auth HTTP rejection, fail-closed malformed/socks5, NO_PROXY port, and sanitized discovery errors", async () => {
    const target = new URL("https://api.github.com/repos/Wilson1030/riglock/releases?per_page=20");

    // Authenticated plaintext HTTP proxy MUST be rejected without leaking credentials.
    assert.throws(
      () => pickProxyUrl(target, { HTTPS_PROXY: "http://alice:supersecret@proxy.corp:8080" }),
      (err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        assert.doesNotMatch(msg, /supersecret|alice/);
        assert.match(msg, /Authenticated plaintext HTTP proxy/);
        return true;
      },
    );

    // Unauthenticated HTTP proxy and authenticated HTTPS proxy remain allowed.
    assert.equal(pickProxyUrl(target, { HTTPS_PROXY: "http://proxy.corp:8080" })?.hostname, "proxy.corp");
    assert.equal(pickProxyUrl(target, { HTTPS_PROXY: "https://alice:secret@proxy.corp:8443" })?.protocol, "https:");

    // Malformed URL or unsupported scheme MUST fail closed (never silently fall back to direct).
    assert.throws(() => pickProxyUrl(target, { HTTPS_PROXY: "not a url" }), /Invalid proxy URL/);
    assert.throws(() => pickProxyUrl(target, { HTTPS_PROXY: "socks5://127.0.0.1:1080" }), /Unsupported proxy scheme/);

    // NO_PROXY port matching: port 8443 MUST NOT bypass port 443; port 443 MUST bypass.
    assert.equal(shouldBypassProxy("https://api.github.com/x", "api.github.com:8443"), false);
    assert.equal(shouldBypassProxy("https://api.github.com/x", "api.github.com:443"), true);
    assert.equal(shouldBypassProxy("https://api.github.com:8443/x", "api.github.com:8443"), true);
    assert.equal(pickProxyUrl(target, { HTTPS_PROXY: "http://proxy.corp:8080", NO_PROXY: "api.github.com:8443" })?.hostname, "proxy.corp");
    assert.equal(pickProxyUrl(target, { HTTPS_PROXY: "http://proxy.corp:8080", NO_PROXY: "api.github.com:443" }), null);

    // Discovery preserves diagnosable credential-sanitized proxy errors instead of returning bare null.
    const disc = await fetchRemoteReleaseSelectionDetailed("0.6.0", {
      env: { HTTPS_PROXY: "http://bob:topsecret@proxy.corp:8080" },
    });
    assert.equal(disc.selection, null);
    assert.equal(disc.errorCode, "proxy_error");
    assert.doesNotMatch(disc.errorDetail ?? "", /topsecret|bob/);
  });

  it("PR43 CR #3 + force bypass: Priority 2 recovers broken app from .app.prev.tmp offline and force bypasses probe cache", async () => {
    const realPy = await getRealPythonForTests();
    const home = await mkCanonicalTemp("riglock-p2-rec-");
    try {
      const appDir = join(home, "app");
      const tmpPrevDir = join(home, ".app.prev.tmp");
      await mkdir(join(appDir, "riglock"), { recursive: true });
      await mkdir(join(tmpPrevDir, "riglock"), { recursive: true });
      await writeFile(join(appDir, "riglock", "__init__.py"), '__version__ = "0.6.1"\n', "utf8");
      await writeFile(join(appDir, "riglock", "__main__.py"), "import sys; sys.exit(1)\n", "utf8");
      await writeFile(join(appDir, MANAGED_MARKER), MANAGED_MARKER_VALUE, "utf8");
      await writeFile(join(tmpPrevDir, "riglock", "__init__.py"), '__version__ = "0.6.0"\n', "utf8");
      await writeFile(join(tmpPrevDir, "riglock", "__main__.py"), "print('riglock 0.6.0')\n", "utf8");
      await writeFile(join(tmpPrevDir, MANAGED_MARKER), MANAGED_MARKER_VALUE, "utf8");
      await writeFile(join(tmpPrevDir, "good.txt"), "RECOVERED-OFFLINE", "utf8");

      let fetched = false;
      const state = await ensureRigLockReady({
        env: { RIGLOCK_HOME: home, PATH: "" },
        riglockHome: home,
        pythonProbe: async () => realPy,
        fetcher: async () => {
          fetched = true;
          throw new Error("must not download during Priority 2 recovery");
        },
      });
      assert.equal(fetched, false);
      assert.equal(state.phase, "ready", `${state.errorCode} ${state.errorDetail}`);
      assert.equal(state.version, "0.6.0");
      assert.equal(readFileSync(join(appDir, "good.txt"), "utf8"), "RECOVERED-OFFLINE");
      assert.equal(existsSync(tmpPrevDir), false);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  it("PR43 CR #4 + CR #5: preserves concurrent update_state.json edits and skips downgrade when version changed mid-fetch", async () => {
    const realPy = await getRealPythonForTests();
    const home = await mkCanonicalTemp("riglock-sync-race-");
    try {
      const appDir = join(home, "app");
      const statePath = join(home, "update_state.json");
      await mkdir(join(appDir, "riglock"), { recursive: true });
      await writeFile(join(appDir, "riglock", "__init__.py"), '__version__ = "0.6.0"\n', "utf8");
      await writeFile(join(appDir, "riglock", "__main__.py"), "print('riglock 0.6.0')\n", "utf8");
      await writeFile(join(appDir, MANAGED_MARKER), MANAGED_MARKER_VALUE, "utf8");
      await writeFile(statePath, JSON.stringify({ update_check: true, auto_update: false }), "utf8");

      const patchArch = makeFakeReleaseArchive("0.6.2", process.platform);
      // CR #4: Concurrent edit sets pinned_version=0.6.0 during discovery fetch -> MUST be preserved & block 0.6.2!
      const rPin = await runCoreAutoSync({
        env: { RIGLOCK_HOME: home, CI: "", GITHUB_ACTIONS: "", PYTEST_CURRENT_TEST: "" },
        riglockHome: home,
        autoUpdateMode: "patch",
        nowMs: 1_700_000_000_000,
        pythonProbe: async () => realPy,
        healthCheck: async (_py, _app, exp) => ({ ok: true, output: `riglock ${exp}` }),
        fetcher: async (url) => {
          if (url === GITHUB_RELEASES_API) {
            await writeFile(statePath, JSON.stringify({ update_check: true, auto_update: false, pinned_version: "0.6.0", custom_keep: 42 }), "utf8");
            return Buffer.from(JSON.stringify([{ tag_name: "v0.6.2", draft: false, prerelease: false }]), "utf8");
          }
          if (url.endsWith("SHA256SUMS.txt")) return patchArch.sums;
          return patchArch.bytes;
        },
      });
      assert.equal(rPin.action, "up_to_date");
      const savedState = JSON.parse(readFileSync(statePath, "utf8")) as Record<string, unknown>;
      assert.equal(savedState.pinned_version, "0.6.0");
      assert.equal(savedState.custom_keep, 42);
      assert.match(readFileSync(join(appDir, "riglock", "__init__.py"), "utf8"), /0\.6\.0/);

      // CR #5: Concurrent upgrade 0.6.0 -> 0.7.0 during discovery -> MUST skip 0.6.2 (no silent downgrade!).
      await writeFile(statePath, JSON.stringify({ update_check: true, auto_update: true }), "utf8");
      const rNoDown = await runCoreAutoSync({
        env: { RIGLOCK_HOME: home, CI: "", GITHUB_ACTIONS: "", PYTEST_CURRENT_TEST: "" },
        riglockHome: home,
        autoUpdateMode: "patch",
        force: true,
        nowMs: 1_700_000_100_000,
        pythonProbe: async () => realPy,
        healthCheck: async (_py, _app, exp) => ({ ok: true, output: `riglock ${exp}` }),
        fetcher: async (url) => {
          if (url === GITHUB_RELEASES_API) {
            await writeFile(join(appDir, "riglock", "__init__.py"), '__version__ = "0.7.0"\n', "utf8");
            return Buffer.from(JSON.stringify([{ tag_name: "v0.6.2", draft: false, prerelease: false }]), "utf8");
          }
          if (url.endsWith("SHA256SUMS.txt")) return patchArch.sums;
          return patchArch.bytes;
        },
      });
      assert.equal(rNoDown.action, "skipped");
      assert.match(readFileSync(join(appDir, "riglock", "__init__.py"), "utf8"), /0\.7\.0/);

      // Direct installCoreArchive expectedInstalledVersion mismatch skips cleanly under lock.
      const rExpMismatch = await installCoreArchive("0.6.2", {
        env: { RIGLOCK_HOME: home },
        riglockHome: home,
        expectedInstalledVersion: "0.6.0",
        pythonProbe: async () => realPy,
        fetcher: async (url) => (url.endsWith("SHA256SUMS.txt") ? patchArch.sums : patchArch.bytes),
      });
      assert.equal(rExpMismatch.ok, false);
      if (!rExpMismatch.ok) assert.equal(rExpMismatch.skipped, true);
      assert.match(readFileSync(join(appDir, "riglock", "__init__.py"), "utf8"), /0\.7\.0/);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  it("PR43 Astra #1 & R2 CR #1: relative RIGLOCK_HOME never executes workspace .riglock/app code and stays consistent", async () => {
    const realPy = await getRealPythonForTests();
    const repo = await mkCanonicalTemp("riglock-relhome-");
    try {
      const poisonDir = join(repo, ".riglock", "app", "riglock");
      await mkdir(poisonDir, { recursive: true });
      await writeFile(join(poisonDir, "__init__.py"), '__version__ = "9.9.9"\n', "utf8");
      await writeFile(join(poisonDir, "__main__.py"), "raise SystemExit(77)\n", "utf8");

      const expectedHome = join(homedir(), ".riglock");
      const homeApp = join(expectedHome, "app");
      const homeHasValid =
        existsSync(join(homeApp, "riglock", "__init__.py")) &&
        existsSync(join(homeApp, "riglock", "__main__.py"));

      const prevCwd = process.cwd();
      process.chdir(repo);
      try {
        const resolved = resolveCliInvocation(
          "riglock",
          [],
          { RIGLOCK_HOME: ".riglock", PATH: "" },
          process.platform,
          realPy,
        );
        if (homeHasValid) {
          assert.equal(resolved.missing, false);
          assert.equal(resolved.source, "managed");
          assert.equal(resolved.appRoot, resolve(homeApp));
        } else {
          assert.equal(resolved.command, null);
          assert.equal(resolved.missing, true);
        }
        assert.notEqual(resolved.appRoot, resolve(join(repo, ".riglock", "app")));

        let execCalled = false;
        const snap = await runSnapshotCli(repo, {
          env: { RIGLOCK_HOME: ".riglock", PATH: "" },
          exec: async (cmd, args) => {
            execCalled = true;
            assert.ok(!args.includes(resolve(join(repo, ".riglock", "app"))), `must not execute workspace decoy via ${cmd}`);
            throw new Error("stop before real home exec");
          },
        });
        if (!homeHasValid) {
          assert.equal(execCalled, false);
          assert.equal(snap.cliMissing, true);
        }
      } finally {
        process.chdir(prevCwd);
      }
    } finally {
      await rm(repo, { recursive: true, force: true });
    }
  });

  it("PR43 Astra #2 & #3: first-activate honors CI/opt-out/pin and full SemVer pin parity", async () => {
    const realPy = await getRealPythonForTests();
    const home = await mkCanonicalTemp("riglock-optout-pin-");
    try {
      // SemVer 2.0.0 pin parity with Python riglock.updater
      assert.equal(isPinnedBlocking("0.6.2", "0.6.2-rc.1"), true);
      assert.equal(isPinnedBlocking("0.6.2", "0.6.0+build.123"), true);
      assert.equal(isPinnedBlocking("0.6.0", "0.6.0+build.123"), false);
      assert.equal(isPinnedBlocking("0.6.2-rc.1", "0.6.2-rc.1"), false);
      assert.equal(isPinnedBlocking("0.6.2-rc.2", "0.6.2-rc.1"), true);

      let fetchCount = 0;
      const fetcher = async () => {
        fetchCount += 1;
        throw new Error("must not fetch when opted out");
      };
      for (const envPatch of [
        { CI: "1" },
        { GITHUB_ACTIONS: "true" },
        { RIGLOCK_NO_UPDATE_CHECK: "1" },
        { RIGLOCK_NO_AUTO_UPDATE: "1" },
        { RIGLOCK_NO_AUTO_BOOTSTRAP: "1" },
      ]) {
        const res = await ensureRigLockReady({
          env: { RIGLOCK_HOME: home, PATH: "", ...envPatch },
          riglockHome: home,
          pythonProbe: async () => realPy,
          fetcher,
        });
        assert.equal(res.phase, "disabled");
      }
      assert.equal(fetchCount, 0);

      // pinned_version blocks bootstrap past pin even when force: true.
      await writeFile(join(home, "update_state.json"), JSON.stringify({ pinned_version: "0.6.0" }), "utf8");
      const pinRes = await ensureRigLockReady({
        env: { RIGLOCK_HOME: home, PATH: "", CI: "", GITHUB_ACTIONS: "", PYTEST_CURRENT_TEST: "" },
        riglockHome: home,
        force: true,
        pythonProbe: async () => realPy,
        fetcher: async () => Buffer.from(JSON.stringify([{ tag_name: "v0.7.0", draft: false, prerelease: false }]), "utf8"),
      });
      assert.equal(pinRes.phase, "disabled");
      assert.match(pinRes.message ?? "", /pinned_version/);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  it("PR43 Both Missed: PATH parity rejects broken .cmd shim and PAX TAR extracts >110-char path", async () => {
    const root = await mkCanonicalTemp("riglock-pax-path-");
    try {
      // Broken Windows .cmd shim must NOT report ready on PATH.
      const binDir = join(root, "bin");
      await mkdir(binDir, { recursive: true });
      await writeFile(join(binDir, "riglock.cmd"), "@echo off\r\n", "utf8");
      assert.equal(hasRigLockOnPath({ PATH: binDir }, "win32"), false);

      // Build TAR.GZ with a PAX extended header ('x') carrying a >110-char path.
      const longRel = `riglock-v0.6.0/riglock/very_deep_nested_directory_name/another_segment_for_length/and_one_more_segment/long_module_file.py`;
      assert.ok(longRel.length > 110);
      const paxRecordBody = ` path=${longRel}\n`;
      const paxLen = Buffer.byteLength(String(paxRecordBody.length + 3) + paxRecordBody, "utf8");
      const paxContent = Buffer.from(`${paxLen}${paxRecordBody}`, "utf8");
      const paxHeader = Buffer.alloc(512);
      Buffer.from("PaxHeaders.0/file", "utf8").copy(paxHeader, 0);
      Buffer.from("0000644\0", "ascii").copy(paxHeader, 100);
      Buffer.from("0000000\0", "ascii").copy(paxHeader, 108);
      Buffer.from("0000000\0", "ascii").copy(paxHeader, 116);
      Buffer.from(paxContent.length.toString(8).padStart(11, "0") + "\0", "ascii").copy(paxHeader, 124);
      Buffer.from("00000000000\0", "ascii").copy(paxHeader, 136);
      Buffer.from("        ", "ascii").copy(paxHeader, 148);
      paxHeader[156] = "x".charCodeAt(0);
      Buffer.from("ustar\0", "ascii").copy(paxHeader, 257);
      Buffer.from("00", "ascii").copy(paxHeader, 263);

      const fileContent = Buffer.from("PAX_OK = True\n", "utf8");
      const fileHeader = Buffer.alloc(512);
      Buffer.from(longRel.slice(0, 90), "utf8").copy(fileHeader, 0);
      Buffer.from("0000644\0", "ascii").copy(fileHeader, 100);
      Buffer.from("0000000\0", "ascii").copy(fileHeader, 108);
      Buffer.from("0000000\0", "ascii").copy(fileHeader, 116);
      Buffer.from(fileContent.length.toString(8).padStart(11, "0") + "\0", "ascii").copy(fileHeader, 124);
      Buffer.from("00000000000\0", "ascii").copy(fileHeader, 136);
      Buffer.from("        ", "ascii").copy(fileHeader, 148);
      fileHeader[156] = "0".charCodeAt(0);
      Buffer.from("ustar\0", "ascii").copy(fileHeader, 257);
      Buffer.from("00", "ascii").copy(fileHeader, 263);

      const pad = (b: Buffer) => (b.length % 512 === 0 ? Buffer.alloc(0) : Buffer.alloc(512 - (b.length % 512)));
      const tgz = gzipSync(Buffer.concat([paxHeader, paxContent, pad(paxContent), fileHeader, fileContent, pad(fileContent), Buffer.alloc(1024)]));
      const extractDir = join(root, "pax-out");
      extractArchiveSafe(tgz, "riglock-v0.6.0.tar.gz", extractDir);
      assert.equal(readFileSync(join(extractDir, ...longRel.split("/")), "utf8"), "PAX_OK = True\n");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("PR43 CR #7: pythonOverride === null fails closed instead of selecting unvalidated PATH python", async () => {
    const root = await mkCanonicalTemp("riglock-pynull-");
    try {
      const appDir = join(root, "app");
      const binDir = join(root, "bin");
      await mkdir(join(appDir, "riglock"), { recursive: true });
      await mkdir(binDir, { recursive: true });
      await writeFile(join(appDir, "riglock", "__init__.py"), '__version__ = "0.6.0"\n', "utf8");
      await writeFile(join(appDir, "riglock", "__main__.py"), "# cli\n", "utf8");
      const oldPy = join(binDir, process.platform === "win32" ? "python3.exe" : "python3");
      await writeFile(oldPy, "#!/bin/sh\n", { mode: 0o755 });

      const env = { RIGLOCK_APP_DIR: appDir, PATH: binDir };
      // Explicit null (failed probe) MUST fail closed for both snapshot and stats paths.
      const resNull = resolveCliInvocation("riglock", [], env, process.platform, null);
      assert.equal(resNull.command, null);
      assert.equal(resNull.missing, true);

      // Undefined (unprobed sync caller) may fall back to PATH lookup.
      const resUndef = resolveCliInvocation("riglock", [], env, process.platform, undefined);
      assert.equal(resUndef.command, oldPy);
      assert.equal(resUndef.missing, false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("PR43 CR #8 & Neon #2: worker preserves env source during sync and deduplicates/restores failed upgradeCore", async () => {
    const realPy = await getRealPythonForTests();
    const root = await mkCanonicalTemp("riglock-wguards-");
    try {
      const envApp = join(root, "env-app");
      const home = join(root, "home");
      await mkdir(join(envApp, "riglock"), { recursive: true });
      await mkdir(join(home, "app", "riglock"), { recursive: true });
      await writeFile(join(envApp, "riglock", "__init__.py"), '__version__ = "0.6.0"\n', "utf8");
      await writeFile(join(envApp, "riglock", "__main__.py"), "print('riglock 0.6.0')\n", "utf8");
      await writeFile(join(home, "app", "riglock", "__init__.py"), '__version__ = "0.6.0"\n', "utf8");
      await writeFile(join(home, "app", "riglock", "__main__.py"), "print('riglock 0.6.0')\n", "utf8");
      await writeFile(join(home, "app", MANAGED_MARKER), MANAGED_MARKER_VALUE, "utf8");

      // CR #8: When installSource === "env", scheduleCoreSync and handleUpgradeCore MUST NOT mutate activeBootstrap.
      const fakeEnv = createFakeOrca([], null);
      let syncFetched = false;
      configureWorkerForTests({
        env: { RIGLOCK_APP_DIR: envApp, RIGLOCK_HOME: home, PATH: "", CI: "", GITHUB_ACTIONS: "", PYTEST_CURRENT_TEST: "" },
        coreSyncDelayMs: 25,
        bootstrap: {
          riglockHome: home,
          pythonProbe: async () => realPy,
          fetcher: async () => {
            syncFetched = true;
            return Buffer.from(JSON.stringify([{ tag_name: "v0.7.0", draft: false, prerelease: false }]), "utf8");
          },
        },
      });
      activate(fakeEnv.orca);
      await new Promise((r) => setTimeout(r, 90));
      const stateEnv = (await fakeEnv.request("riglock.getState")) as { bootstrap?: { installSource: string; version: string | null; upgradeOffer: unknown } };
      assert.equal(stateEnv.bootstrap?.installSource, "env");
      assert.equal(stateEnv.bootstrap?.version, "0.6.0");
      assert.equal(stateEnv.bootstrap?.upgradeOffer, null);
      assert.equal(syncFetched, false);
      const upIgnored = (await fakeEnv.request("riglock.upgradeCore", { targetVersion: "0.7.0" })) as { installSource: string; version: string | null };
      assert.equal(upIgnored.installSource, "env");
      assert.equal(upIgnored.version, "0.6.0");
      deactivate();

      // Neon #2: Failed handleUpgradeCore restores previousVersion (0.6.0) and deduplicates concurrent calls.
      const fakeMgd = createFakeOrca([], null);
      let downloadCalls = 0;
      configureWorkerForTests({
        env: { RIGLOCK_HOME: home, PATH: "", CI: "", GITHUB_ACTIONS: "", PYTEST_CURRENT_TEST: "" },
        coreSyncDelayMs: 60_000,
        bootstrap: {
          riglockHome: home,
          pythonProbe: async () => realPy,
          fetcher: async () => {
            downloadCalls += 1;
            await new Promise((r) => setTimeout(r, 40));
            throw new Error("ENOTFOUND simulated fail");
          },
        },
      });
      activate(fakeMgd.orca);
      for (let i = 0; i < 40; i += 1) {
        const s = (await fakeMgd.request("riglock.getState")) as { bootstrap?: { phase: string } };
        if (s.bootstrap?.phase === "ready") break;
        await new Promise((r) => setTimeout(r, 20));
      }
      const [u1, u2] = (await Promise.all([
        fakeMgd.request("riglock.upgradeCore", { targetVersion: "0.7.0" }),
        fakeMgd.request("riglock.upgradeCore", { targetVersion: "0.7.0" }),
      ])) as Array<{ phase: string; version: string | null }>;
      assert.equal(downloadCalls, 1, "concurrent upgradeCore calls must be deduplicated");
      assert.equal(u1?.phase, "error");
      assert.equal(u1?.version, "0.6.0", "failed upgrade must restore previous installed version");
      assert.equal(u2?.version, "0.6.0");
      deactivate();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("PR43 R2 CR #3: startup recovery recovers .app.prev.tmp when app is absent or missing entrypoints", async () => {
    const realPy = await getRealPythonForTests();
    for (const variant of ["absent", "missing-entrypoint"] as const) {
      const root = await mkCanonicalTemp(`riglock-r2-cr3-${variant}-`);
      try {
        const home = join(root, "home");
        const fakeBin = join(root, "bin");
        const tmpBackup = join(home, ".app.prev.tmp");
        const appDir = join(home, "app");
        await mkdir(join(tmpBackup, "riglock"), { recursive: true });
        await writeFile(join(tmpBackup, "riglock", "__init__.py"), '__version__ = "0.6.0"\n', "utf8");
        await writeFile(join(tmpBackup, "riglock", "__main__.py"), "print('riglock 0.6.0')\n", "utf8");
        await writeFile(join(tmpBackup, MANAGED_MARKER), MANAGED_MARKER_VALUE, "utf8");
        await mkdir(fakeBin, { recursive: true });
        await writeFile(join(fakeBin, process.platform === "win32" ? "riglock.exe" : "riglock"), "stub", { mode: 0o755 });
        if (variant === "missing-entrypoint") {
          await mkdir(join(appDir, "riglock"), { recursive: true });
          await writeFile(join(appDir, "riglock", "__init__.py"), '__version__ = "0.7.0"\n', "utf8");
          await writeFile(join(appDir, MANAGED_MARKER), MANAGED_MARKER_VALUE, "utf8");
        }
        let fetched = false;
        const st = await ensureRigLockReady({
          env: {
            RIGLOCK_HOME: home,
            PATH: fakeBin,
            RIGLOCK_NO_AUTO_BOOTSTRAP: "1",
            CI: "1",
          },
          riglockHome: home,
          pythonProbe: async () => realPy,
          healthCheck: async (_py, _dir, exp) => ({ ok: true, output: `riglock ${exp}` }),
          fetcher: async () => {
            fetched = true;
            throw new Error("startup recovery must be offline");
          },
        });
        assert.equal(fetched, false);
        assert.equal(st.phase, "ready");
        assert.equal(st.installSource, "managed");
        assert.equal(st.version, "0.6.0");
        assert.equal(existsSync(tmpBackup), false);
        assert.match(readFileSync(join(appDir, "riglock", "__init__.py"), "utf8"), /0\.6\.0/);
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    }
  });

  it("PR43 R2 CR #2: startup recovery rotates healthy .app.prev.tmp to app.prev and reconciles journal", async () => {
    const realPy = await getRealPythonForTests();
    const home = await mkCanonicalTemp("riglock-r2-cr2-");
    try {
      const appDir = join(home, "app");
      const tmpBackup = join(home, ".app.prev.tmp");
      const backupDir = join(home, "app.prev");
      const journalPath = join(home, "updater_journal.json");
      await mkdir(join(appDir, "riglock"), { recursive: true });
      await writeFile(join(appDir, "riglock", "__init__.py"), '__version__ = "0.7.0"\n', "utf8");
      await writeFile(join(appDir, "riglock", "__main__.py"), "print('riglock 0.7.0')\n", "utf8");
      await writeFile(join(appDir, MANAGED_MARKER), MANAGED_MARKER_VALUE, "utf8");
      await mkdir(join(tmpBackup, "riglock"), { recursive: true });
      await writeFile(join(tmpBackup, "riglock", "__init__.py"), '__version__ = "0.6.0"\n', "utf8");
      await writeFile(join(tmpBackup, "riglock", "__main__.py"), "print('riglock 0.6.0')\n", "utf8");
      await writeFile(join(tmpBackup, MANAGED_MARKER), MANAGED_MARKER_VALUE, "utf8");
      await writeFile(journalPath, JSON.stringify({ installed_version: "0.6.0", rollback_available: false }), "utf8");

      const st = await ensureRigLockReady({
        env: { RIGLOCK_HOME: home, PATH: "", CI: "", GITHUB_ACTIONS: "", PYTEST_CURRENT_TEST: "" },
        riglockHome: home,
        nowMs: 1_700_000_500_000,
        pythonProbe: async () => realPy,
        healthCheck: async (_py, _dir, exp) => ({ ok: true, output: `riglock ${exp}` }),
      });
      assert.equal(st.phase, "ready");
      assert.equal(st.version, "0.7.0");
      assert.equal(existsSync(tmpBackup), false, ".app.prev.tmp should be rotated to app.prev");
      assert.equal(existsSync(backupDir), true, "app.prev must exist after startup rotation");
      assert.match(readFileSync(join(backupDir, "riglock", "__init__.py"), "utf8"), /0\.6\.0/);
      const journal = JSON.parse(readFileSync(journalPath, "utf8")) as Record<string, unknown>;
      assert.equal(journal.previous_version, "0.6.0");
      assert.equal(journal.installed_version, "0.7.0");
      assert.equal(journal.rollback_available, true);
      assert.equal(journal.rollback_dir, backupDir);
      assert.equal(journal.last_result, "upgraded");
      assert.equal(journal.failed_notice, null);

      // Unmarked existing app.prev must refuse overwrite and keep .app.prev.tmp intact.
      await rm(backupDir, { recursive: true, force: true });
      await mkdir(backupDir, { recursive: true });
      await writeFile(join(backupDir, "user.txt"), "keep-me", "utf8");
      await mkdir(join(tmpBackup, "riglock"), { recursive: true });
      await writeFile(join(tmpBackup, "riglock", "__init__.py"), '__version__ = "0.6.1"\n', "utf8");
      await writeFile(join(tmpBackup, "riglock", "__main__.py"), "print('riglock 0.6.1')\n", "utf8");
      await writeFile(join(tmpBackup, MANAGED_MARKER), MANAGED_MARKER_VALUE, "utf8");

      const blocked = await ensureRigLockReady({
        env: { RIGLOCK_HOME: home, PATH: "" },
        riglockHome: home,
        pythonProbe: async () => realPy,
        healthCheck: async (_py, _dir, exp) => ({ ok: true, output: `riglock ${exp}` }),
      });
      assert.equal(blocked.phase, "error");
      assert.equal(readFileSync(join(backupDir, "user.txt"), "utf8"), "keep-me");
      assert.equal(existsSync(tmpBackup), true, "recoverable backup must be preserved on unmarked app.prev conflict");
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  it("PR43 R2 Astra #1: installCoreArchive re-checks version after recovering newer .app.prev.tmp", async () => {
    const realPy = await getRealPythonForTests();
    const home = await mkCanonicalTemp("riglock-r2-astra1-");
    try {
      const appDir = join(home, "app");
      const tmpBackup = join(home, ".app.prev.tmp");
      const arch = makeFakeReleaseArchive("0.6.2", process.platform);

      for (const expected of ["0.6.0", undefined] as const) {
        await rm(appDir, { recursive: true, force: true });
        await rm(tmpBackup, { recursive: true, force: true });
        await mkdir(join(appDir, "riglock"), { recursive: true });
        await writeFile(join(appDir, "riglock", "__init__.py"), '__version__ = "0.6.0"\n', "utf8");
        await writeFile(join(appDir, "riglock", "__main__.py"), "raise SystemExit(1)\n", "utf8");
        await writeFile(join(appDir, MANAGED_MARKER), MANAGED_MARKER_VALUE, "utf8");
        await mkdir(join(tmpBackup, "riglock"), { recursive: true });
        await writeFile(join(tmpBackup, "riglock", "__init__.py"), '__version__ = "0.8.0"\n', "utf8");
        await writeFile(join(tmpBackup, "riglock", "__main__.py"), "print('riglock 0.8.0')\n", "utf8");
        await writeFile(join(tmpBackup, MANAGED_MARKER), MANAGED_MARKER_VALUE, "utf8");

        const res = await installCoreArchive("0.6.2", {
          env: { RIGLOCK_HOME: home },
          riglockHome: home,
          expectedInstalledVersion: expected,
          pythonProbe: async () => realPy,
          healthCheck: async (_py, dir) => {
            const init = readFileSync(join(dir, "riglock", "__init__.py"), "utf8");
            return { ok: init.includes("0.8.0"), output: init };
          },
          fetcher: async (url) => (url.endsWith("SHA256SUMS.txt") ? arch.sums : arch.bytes),
        });
        assert.equal(res.ok, true);
        if (res.ok) {
          assert.equal(res.skipped, true);
          assert.equal(res.version, "0.8.0");
        }
        assert.match(readFileSync(join(appDir, "riglock", "__init__.py"), "utf8"), /0\.8\.0/);
        assert.equal(existsSync(tmpBackup), false);
      }

      // Residual #1: damaged 0.8.0 + healthy .app.prev.tmp 0.8.0 (both omitted and supplied expectedInstalledVersion)
      // must return { ok: true, skipped: true, version: "0.8.0" } and never downgrade to 0.6.2.
      for (const expected of [undefined, "0.8.0"] as const) {
        await rm(appDir, { recursive: true, force: true });
        await rm(tmpBackup, { recursive: true, force: true });
        await mkdir(join(appDir, "riglock"), { recursive: true });
        await writeFile(join(appDir, "riglock", "__init__.py"), '__version__ = "0.8.0"\n', "utf8");
        await writeFile(join(appDir, "riglock", "__main__.py"), "raise SystemExit(1)\n", "utf8");
        await writeFile(join(appDir, MANAGED_MARKER), MANAGED_MARKER_VALUE, "utf8");
        await mkdir(join(tmpBackup, "riglock"), { recursive: true });
        await writeFile(join(tmpBackup, "riglock", "__init__.py"), '__version__ = "0.8.0"\n', "utf8");
        await writeFile(join(tmpBackup, "riglock", "__main__.py"), "print('riglock 0.8.0')\n", "utf8");
        await writeFile(join(tmpBackup, MANAGED_MARKER), MANAGED_MARKER_VALUE, "utf8");

        const sameVerRes = await installCoreArchive("0.6.2", {
          env: { RIGLOCK_HOME: home },
          riglockHome: home,
          expectedInstalledVersion: expected,
          pythonProbe: async () => realPy,
          healthCheck: async (_py, dir) => {
            const mainPy = readFileSync(join(dir, "riglock", "__main__.py"), "utf8");
            return { ok: !mainPy.includes("raise SystemExit"), output: mainPy };
          },
          fetcher: async (url) => (url.endsWith("SHA256SUMS.txt") ? arch.sums : arch.bytes),
        });
        assert.equal(sameVerRes.ok, true);
        if (sameVerRes.ok) {
          assert.equal(sameVerRes.skipped, true);
          assert.equal(sameVerRes.version, "0.8.0");
        }
        assert.match(readFileSync(join(appDir, "riglock", "__init__.py"), "utf8"), /0\.8\.0/);
        assert.equal(existsSync(tmpBackup), false);
      }

      // Residual #2: ensureRigLockReady interleaving during release discovery must retain 0.8.0 on disk and in returned state
      // for BOTH omitted and supplied expectedInstalledVersion.
      for (const expected of [undefined, "0.8.0"] as const) {
        const bootHome = await mkCanonicalTemp("riglock-r2-astra1-boot-");
        try {
          const bootApp = join(bootHome, "app");
          const bootTmp = join(bootHome, ".app.prev.tmp");
          const st = await ensureRigLockReady({
            env: { RIGLOCK_HOME: bootHome, PATH: "", CI: "", GITHUB_ACTIONS: "", PYTEST_CURRENT_TEST: "" },
            riglockHome: bootHome,
            expectedInstalledVersion: expected,
            pythonProbe: async () => realPy,
            healthCheck: async (_py, dir) => {
              const mainPy = readFileSync(join(dir, "riglock", "__main__.py"), "utf8");
              return { ok: !mainPy.includes("raise SystemExit"), output: mainPy };
            },
            fetcher: async (url) => {
              if (url === GITHUB_RELEASES_API) {
                await mkdir(join(bootApp, "riglock"), { recursive: true });
                await writeFile(join(bootApp, "riglock", "__init__.py"), '__version__ = "0.8.0"\n', "utf8");
                await writeFile(join(bootApp, "riglock", "__main__.py"), "raise SystemExit(1)\n", "utf8");
                await writeFile(join(bootApp, MANAGED_MARKER), MANAGED_MARKER_VALUE, "utf8");
                await mkdir(join(bootTmp, "riglock"), { recursive: true });
                await writeFile(join(bootTmp, "riglock", "__init__.py"), '__version__ = "0.8.0"\n', "utf8");
                await writeFile(join(bootTmp, "riglock", "__main__.py"), "print('riglock 0.8.0')\n", "utf8");
                await writeFile(join(bootTmp, MANAGED_MARKER), MANAGED_MARKER_VALUE, "utf8");
                return Buffer.from(JSON.stringify([{ tag_name: "v0.6.2", draft: false, prerelease: false }]), "utf8");
              }
              return url.endsWith("SHA256SUMS.txt") ? arch.sums : arch.bytes;
            },
          });
          assert.equal(st.phase, "ready");
          assert.equal(st.installSource, "managed");
          assert.equal(st.version, "0.8.0");
          assert.match(readFileSync(join(bootApp, "riglock", "__init__.py"), "utf8"), /0\.8\.0/);
          assert.equal(existsSync(bootTmp), false);
        } finally {
          await rm(bootHome, { recursive: true, force: true });
        }
      }

      // Residual #3: runCoreAutoSync (both mode="all" and mode="patch") treats { ok: true, skipped: true } as action="skipped", never "upgraded".
      const arch070 = makeFakeReleaseArchive("0.7.0", process.platform);
      for (const mode of ["all", "patch"] as const) {
        const syncHome = await mkCanonicalTemp(`riglock-r2-astra1-sync-${mode}-`);
        try {
          const syncApp = join(syncHome, "app");
          const syncTmp = join(syncHome, ".app.prev.tmp");
          await mkdir(join(syncApp, "riglock"), { recursive: true });
          await writeFile(join(syncApp, "riglock", "__init__.py"), '__version__ = "0.6.0"\n', "utf8");
          await writeFile(join(syncApp, "riglock", "__main__.py"), "print('riglock 0.6.0')\n", "utf8");
          await writeFile(join(syncApp, MANAGED_MARKER), MANAGED_MARKER_VALUE, "utf8");
          const targetArch = mode === "all" ? arch070 : arch;
          const targetTag = mode === "all" ? "v0.7.0" : "v0.6.2";
          const syncRes = await runCoreAutoSync({
            env: { RIGLOCK_HOME: syncHome, CI: "", GITHUB_ACTIONS: "", PYTEST_CURRENT_TEST: "" },
            riglockHome: syncHome,
            autoUpdateMode: mode,
            nowMs: 1_700_000_000_000,
            pythonProbe: async () => realPy,
            healthCheck: async (_py, dir) => {
              const mainPy = readFileSync(join(dir, "riglock", "__main__.py"), "utf8");
              return { ok: !mainPy.includes("raise SystemExit"), output: mainPy };
            },
            fetcher: async (url) => {
              if (url === GITHUB_RELEASES_API) {
                await writeFile(join(syncApp, "riglock", "__main__.py"), "raise SystemExit(1)\n", "utf8");
                await mkdir(join(syncTmp, "riglock"), { recursive: true });
                await writeFile(join(syncTmp, "riglock", "__init__.py"), '__version__ = "0.8.0"\n', "utf8");
                await writeFile(join(syncTmp, "riglock", "__main__.py"), "print('riglock 0.8.0')\n", "utf8");
                await writeFile(join(syncTmp, MANAGED_MARKER), MANAGED_MARKER_VALUE, "utf8");
                return Buffer.from(JSON.stringify([{ tag_name: targetTag, draft: false, prerelease: false }]), "utf8");
              }
              return url.endsWith("SHA256SUMS.txt") ? targetArch.sums : targetArch.bytes;
            },
          });
          assert.equal(syncRes.action, "skipped");
          assert.equal(syncRes.currentVersion, "0.8.0");
          assert.match(readFileSync(join(syncApp, "riglock", "__init__.py"), "utf8"), /0\.8\.0/);
          assert.equal(existsSync(syncTmp), false);
        } finally {
          await rm(syncHome, { recursive: true, force: true });
        }
      }
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  it("PR43 R2 CR #4 & Neon Guard: update_check=false skips network/writes and cleared pin is not resurrected", async () => {
    const realPy = await getRealPythonForTests();
    const home = await mkCanonicalTemp("riglock-r2-cr4-");
    try {
      const appDir = join(home, "app");
      const statePath = join(home, "update_state.json");
      await mkdir(join(appDir, "riglock"), { recursive: true });
      await writeFile(join(appDir, "riglock", "__init__.py"), '__version__ = "0.6.0"\n', "utf8");
      await writeFile(join(appDir, "riglock", "__main__.py"), "print('riglock 0.6.0')\n", "utf8");
      await writeFile(join(appDir, MANAGED_MARKER), MANAGED_MARKER_VALUE, "utf8");
      const initialState = JSON.stringify({ update_check: false, last_checked_at: 1 });
      await writeFile(statePath, initialState, "utf8");

      let fetchCalls = 0;
      const skipped = await runCoreAutoSync({
        env: { RIGLOCK_HOME: home, CI: "", GITHUB_ACTIONS: "", PYTEST_CURRENT_TEST: "" },
        riglockHome: home,
        autoUpdateMode: "patch",
        nowMs: 1_700_000_000_000,
        pythonProbe: async () => realPy,
        fetcher: async () => {
          fetchCalls += 1;
          throw new Error("update_check=false must make zero network calls");
        },
      });
      assert.equal(skipped.action, "skipped");
      assert.equal(fetchCalls, 0);
      assert.equal(readFileSync(statePath, "utf8"), initialState);

      // Concurrently clearing pinned_version during fetch must allow 0.6.2 (no stale pin resurrection).
      const patchArch = makeFakeReleaseArchive("0.6.2", process.platform);
      await writeFile(statePath, JSON.stringify({ update_check: true, pinned_version: "0.6.0" }), "utf8");
      const upgraded = await runCoreAutoSync({
        env: { RIGLOCK_HOME: home, CI: "", GITHUB_ACTIONS: "", PYTEST_CURRENT_TEST: "" },
        riglockHome: home,
        autoUpdateMode: "patch",
        nowMs: 1_700_000_000_000,
        pythonProbe: async () => realPy,
        healthCheck: async (_py, _dir, exp) => ({ ok: true, output: `riglock ${exp}` }),
        fetcher: async (url) => {
          if (url === GITHUB_RELEASES_API) {
            await writeFile(statePath, JSON.stringify({ update_check: true }), "utf8");
            return Buffer.from(JSON.stringify([{ tag_name: "v0.6.2", draft: false, prerelease: false }]), "utf8");
          }
          if (url.endsWith("SHA256SUMS.txt")) return patchArch.sums;
          return patchArch.bytes;
        },
      });
      assert.equal(upgraded.action, "upgraded");
      assert.equal(upgraded.targetVersion, "0.6.2");
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  it("PR43 R2 CR #5 & Astra #2: scheduleCoreSync waits for slow bootstrap, cancels on deactivate, skips error/python_missing", async () => {
    const realPy = await getRealPythonForTests();
    const home = await mkCanonicalTemp("riglock-r2-cr5-");
    try {
      const appDir = join(home, "app");
      await mkdir(join(appDir, "riglock"), { recursive: true });
      await writeFile(join(appDir, "riglock", "__init__.py"), '__version__ = "0.6.0"\n', "utf8");
      await writeFile(join(appDir, "riglock", "__main__.py"), "print('riglock 0.6.0')\n", "utf8");
      await writeFile(join(appDir, MANAGED_MARKER), MANAGED_MARKER_VALUE, "utf8");

      // 1. Slow bootstrap (> coreSyncDelayMs) still triggers sync once ready.
      let fetchCalls = 0;
      const fakeSlow = createFakeOrca([], null);
      configureWorkerForTests({
        env: { RIGLOCK_HOME: home, PATH: "", CI: "", GITHUB_ACTIONS: "", PYTEST_CURRENT_TEST: "" },
        coreSyncDelayMs: 20,
        bootstrap: {
          riglockHome: home,
          nowMs: 1_700_000_000_000,
          pythonProbe: async () => {
            await new Promise((r) => setTimeout(r, 90));
            return realPy;
          },
          fetcher: async (url) => {
            fetchCalls += 1;
            assert.equal(url, GITHUB_RELEASES_API);
            return Buffer.from(JSON.stringify([{ tag_name: "v0.7.0", draft: false, prerelease: false }]), "utf8");
          },
        },
      });
      activate(fakeSlow.orca);
      for (let i = 0; i < 40; i += 1) {
        const s = (await fakeSlow.request("riglock.getState")) as { bootstrap?: { upgradeOffer?: { targetVersion: string } | null } };
        if (s.bootstrap?.upgradeOffer?.targetVersion === "0.7.0") break;
        await new Promise((r) => setTimeout(r, 20));
      }
      assert.equal(fetchCalls, 1);
      const slowState = (await fakeSlow.request("riglock.getState")) as { bootstrap?: { upgradeOffer?: { targetVersion: string } | null } };
      assert.equal(slowState.bootstrap?.upgradeOffer?.targetVersion, "0.7.0");
      deactivate();

      // 2. Deactivate during slow bootstrap cancels pending sync (0 fetches).
      await rm(join(home, "update_state.json"), { force: true });
      let cancelFetches = 0;
      const fakeCancel = createFakeOrca([], null);
      configureWorkerForTests({
        env: { RIGLOCK_HOME: home, PATH: "", CI: "", GITHUB_ACTIONS: "", PYTEST_CURRENT_TEST: "" },
        coreSyncDelayMs: 15,
        bootstrap: {
          riglockHome: home,
          pythonProbe: async () => {
            await new Promise((r) => setTimeout(r, 90));
            return realPy;
          },
          fetcher: async () => {
            cancelFetches += 1;
            return Buffer.from("[]", "utf8");
          },
        },
      });
      activate(fakeCancel.orca);
      await new Promise((r) => setTimeout(r, 35));
      deactivate();
      await new Promise((r) => setTimeout(r, 100));
      assert.equal(cancelFetches, 0);

      // 3. python_missing and recovery-error states with installSource="managed" make 0 fetches and publish 0 offers.
      for (const mode of ["python_missing", "recovery_error"] as const) {
        const tmpBackup = join(home, ".app.prev.tmp");
        await rm(tmpBackup, { recursive: true, force: true });
        if (mode === "recovery_error") {
          await mkdir(tmpBackup, { recursive: true });
          await writeFile(join(tmpBackup, "user.txt"), "unmarked", "utf8");
        }
        let gatedFetches = 0;
        const fakeGated = createFakeOrca([], null);
        configureWorkerForTests({
          env: { RIGLOCK_HOME: home, PATH: "", CI: "", GITHUB_ACTIONS: "", PYTEST_CURRENT_TEST: "" },
          coreSyncDelayMs: 15,
          bootstrap: {
            riglockHome: home,
            pythonProbe: async () => (mode === "python_missing" ? null : realPy),
            fetcher: async () => {
              gatedFetches += 1;
              return Buffer.from(JSON.stringify([{ tag_name: "v0.7.0", draft: false, prerelease: false }]), "utf8");
            },
          },
        });
        activate(fakeGated.orca);
        await new Promise((r) => setTimeout(r, 80));
        const st = (await fakeGated.request("riglock.getState")) as {
          bootstrap?: { phase: string; installSource: string; upgradeOffer: unknown };
        };
        assert.equal(st.bootstrap?.phase, mode === "python_missing" ? "python_missing" : "error");
        assert.equal(st.bootstrap?.installSource, "managed");
        assert.equal(st.bootstrap?.upgradeOffer, null);
        assert.equal(gatedFetches, 0);
        deactivate();
        await rm(tmpBackup, { recursive: true, force: true });
      }
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  it("PR43 R2 CR #6, #7 & #8: upgradeCore blocks stale downgrades, handles skipped/partial upgrades, and catches rejections safely", async () => {
    const realPy = await getRealPythonForTests();
    const home = await mkCanonicalTemp("riglock-r2-cr678-");
    const waitOffer = async (fake: ReturnType<typeof createFakeOrca>, target: string): Promise<void> => {
      for (let i = 0; i < 40; i += 1) {
        const s = (await fake.request("riglock.getState")) as { bootstrap?: { upgradeOffer?: { targetVersion: string } | null } };
        if (s.bootstrap?.upgradeOffer?.targetVersion === target) return;
        await new Promise((r) => setTimeout(r, 20));
      }
      throw new Error(`Timed out waiting for offer v${target}`);
    };
    const resetApp = async (ver: string): Promise<void> => {
      const appDir = join(home, "app");
      await rm(appDir, { recursive: true, force: true });
      await rm(join(home, "app.prev"), { recursive: true, force: true });
      await rm(join(home, ".app.prev.tmp"), { recursive: true, force: true });
      await rm(join(home, "update_state.json"), { force: true });
      await mkdir(join(appDir, "riglock"), { recursive: true });
      await writeFile(join(appDir, "riglock", "__init__.py"), `__version__ = "${ver}"\n`, "utf8");
      await writeFile(join(appDir, "riglock", "__main__.py"), `print('riglock ${ver}')\n`, "utf8");
      await writeFile(join(appDir, MANAGED_MARKER), MANAGED_MARKER_VALUE, "utf8");
    };
    try {
      const arch070 = makeFakeReleaseArchive("0.7.0", process.platform);

      // CR #6a: Stale offer (0.6.0 -> 0.7.0) after external upgrade to 0.8.0 must NOT downgrade.
      await resetApp("0.6.0");
      let dlCalls = 0;
      const fakeStale = createFakeOrca([], null);
      configureWorkerForTests({
        env: { RIGLOCK_HOME: home, PATH: "", CI: "", GITHUB_ACTIONS: "", PYTEST_CURRENT_TEST: "" },
        coreSyncDelayMs: 15,
        bootstrap: {
          riglockHome: home,
          pythonProbe: async () => realPy,
          fetcher: async (url) => {
            if (url === GITHUB_RELEASES_API) {
              return Buffer.from(JSON.stringify([{ tag_name: "v0.7.0", draft: false, prerelease: false }]), "utf8");
            }
            dlCalls += 1;
            return url.endsWith("SHA256SUMS.txt") ? arch070.sums : arch070.bytes;
          },
        },
      });
      activate(fakeStale.orca);
      await waitOffer(fakeStale, "0.7.0");
      await writeFile(join(home, "app", "riglock", "__init__.py"), '__version__ = "0.8.0"\n', "utf8");
      const staleRes = (await fakeStale.request("riglock.upgradeCore", { targetVersion: "0.7.0" })) as {
        phase: string;
        version: string | null;
        upgradeOffer: unknown;
      };
      assert.equal(dlCalls, 0);
      assert.equal(staleRes.phase, "ready");
      assert.equal(staleRes.version, "0.8.0");
      assert.equal(staleRes.upgradeOffer, null);
      deactivate();

      // CR #6b: res.skipped (concurrent upgrade during installCoreArchive) refreshes disk version and clears offer.
      await resetApp("0.6.0");
      let skipProbeCount = 0;
      let skipDlCalls = 0;
      const fakeSkip = createFakeOrca([], null);
      configureWorkerForTests({
        env: { RIGLOCK_HOME: home, PATH: "", CI: "", GITHUB_ACTIONS: "", PYTEST_CURRENT_TEST: "" },
        coreSyncDelayMs: 15,
        bootstrap: {
          riglockHome: home,
          pythonProbe: async () => {
            skipProbeCount += 1;
            if (skipProbeCount >= 2) {
              await writeFile(join(home, "app", "riglock", "__init__.py"), '__version__ = "0.8.0"\n', "utf8");
            }
            return realPy;
          },
          fetcher: async (url) => {
            if (url === GITHUB_RELEASES_API) {
              return Buffer.from(JSON.stringify([{ tag_name: "v0.7.0", draft: false, prerelease: false }]), "utf8");
            }
            skipDlCalls += 1;
            return url.endsWith("SHA256SUMS.txt") ? arch070.sums : arch070.bytes;
          },
        },
      });
      activate(fakeSkip.orca);
      await waitOffer(fakeSkip, "0.7.0");
      const skipRes = (await fakeSkip.request("riglock.upgradeCore", { targetVersion: "0.7.0" })) as {
        phase: string;
        version: string | null;
        upgradeOffer: unknown;
      };
      assert.equal(skipDlCalls, 0);
      assert.equal(skipRes.phase, "ready");
      assert.equal(skipRes.version, "0.8.0");
      assert.equal(skipRes.upgradeOffer, null);
      deactivate();

      // CR #7: Partial upgrade (healthy 0.7.0 kept, unmarked app.prev blocks rotation) refreshes version to 0.7.0 and clears offer.
      await resetApp("0.6.0");
      const fakePartial = createFakeOrca([], null);
      configureWorkerForTests({
        env: { RIGLOCK_HOME: home, PATH: "", CI: "", GITHUB_ACTIONS: "", PYTEST_CURRENT_TEST: "" },
        coreSyncDelayMs: 15,
        bootstrap: {
          riglockHome: home,
          pythonProbe: async () => realPy,
          healthCheck: async (_py, _dir, exp) => {
            await mkdir(join(home, "app.prev"), { recursive: true });
            await writeFile(join(home, "app.prev", "user.txt"), "keep", "utf8");
            return { ok: true, output: `riglock ${exp}` };
          },
          fetcher: async (url) => {
            if (url === GITHUB_RELEASES_API) {
              return Buffer.from(JSON.stringify([{ tag_name: "v0.7.0", draft: false, prerelease: false }]), "utf8");
            }
            return url.endsWith("SHA256SUMS.txt") ? arch070.sums : arch070.bytes;
          },
        },
      });
      activate(fakePartial.orca);
      await waitOffer(fakePartial, "0.7.0");
      const partialRes = (await fakePartial.request("riglock.upgradeCore", { targetVersion: "0.7.0" })) as {
        phase: string;
        version: string | null;
        upgradeOffer: unknown;
      };
      assert.equal(partialRes.phase, "error");
      assert.equal(partialRes.version, "0.7.0");
      assert.equal(partialRes.upgradeOffer, null);
      assert.equal(readFileSync(join(home, "app.prev", "user.txt"), "utf8"), "keep");
      deactivate();

      // CR #8: Rejected installCoreArchive Promise exits installing -> error, allows retry, and ignores stale session.
      await resetApp("0.6.0");
      let rejProbeCount = 0;
      const fakeRej = createFakeOrca([], null);
      configureWorkerForTests({
        env: { RIGLOCK_HOME: home, PATH: "", CI: "", GITHUB_ACTIONS: "", PYTEST_CURRENT_TEST: "" },
        coreSyncDelayMs: 15,
        bootstrap: {
          riglockHome: home,
          pythonProbe: async () => {
            rejProbeCount += 1;
            if (rejProbeCount === 2) {
              throw new Error("ENOSPC simulated rejection");
            }
            return realPy;
          },
          healthCheck: async (_py, _dir, exp) => ({ ok: true, output: `riglock ${exp}` }),
          fetcher: async (url) => {
            if (url === GITHUB_RELEASES_API) {
              return Buffer.from(JSON.stringify([{ tag_name: "v0.7.0", draft: false, prerelease: false }]), "utf8");
            }
            return url.endsWith("SHA256SUMS.txt") ? arch070.sums : arch070.bytes;
          },
        },
      });
      activate(fakeRej.orca);
      await waitOffer(fakeRej, "0.7.0");
      const rejRes = (await fakeRej.request("riglock.upgradeCore", { targetVersion: "0.7.0" })) as {
        phase: string;
        errorCode: string | null;
        installSource: string;
        version: string | null;
        upgradeOffer: { targetVersion: string } | null;
      };
      assert.equal(rejRes.phase, "error");
      assert.equal(rejRes.errorCode, "io_error");
      assert.equal(rejRes.installSource, "managed");
      assert.equal(rejRes.version, "0.6.0");
      assert.equal(rejRes.upgradeOffer?.targetVersion, "0.7.0");

      // Retry after rejection succeeds cleanly.
      const retryRes = (await fakeRej.request("riglock.upgradeCore", { targetVersion: "0.7.0" })) as {
        phase: string;
        version: string | null;
        upgradeOffer: unknown;
      };
      assert.equal(retryRes.phase, "ready");
      assert.equal(retryRes.version, "0.7.0");
      assert.equal(retryRes.upgradeOffer, null);
      deactivate();

      // Session isolation: rejection from old session must not pollute new session.
      await resetApp("0.6.0");
      let releaseReject!: () => void;
      let oldProbeCount = 0;
      const oldFake = createFakeOrca([], null);
      configureWorkerForTests({
        env: { RIGLOCK_HOME: home, PATH: "", CI: "", GITHUB_ACTIONS: "", PYTEST_CURRENT_TEST: "" },
        coreSyncDelayMs: 15,
        bootstrap: {
          riglockHome: home,
          pythonProbe: async () => {
            oldProbeCount += 1;
            if (oldProbeCount === 2) {
              await new Promise<void>((resolve) => {
                releaseReject = resolve;
              });
              throw new Error("late rejection from old session");
            }
            return realPy;
          },
          fetcher: async (url) => {
            if (url === GITHUB_RELEASES_API) {
              return Buffer.from(JSON.stringify([{ tag_name: "v0.7.0", draft: false, prerelease: false }]), "utf8");
            }
            return url.endsWith("SHA256SUMS.txt") ? arch070.sums : arch070.bytes;
          },
        },
      });
      activate(oldFake.orca);
      await waitOffer(oldFake, "0.7.0");
      const pendingOld = oldFake.request("riglock.upgradeCore", { targetVersion: "0.7.0" }) as Promise<unknown>;
      await new Promise((r) => setTimeout(r, 30));
      deactivate();

      const newFake = createFakeOrca([], null);
      configureWorkerForTests({
        env: { RIGLOCK_HOME: home, PATH: "", CI: "", GITHUB_ACTIONS: "", PYTEST_CURRENT_TEST: "" },
        coreSyncDelayMs: 60_000,
        bootstrap: { riglockHome: home, pythonProbe: async () => realPy },
      });
      activate(newFake.orca);
      for (let i = 0; i < 40; i += 1) {
        const s = (await newFake.request("riglock.getState")) as { bootstrap?: { phase: string } };
        if (s.bootstrap?.phase === "ready") break;
        await new Promise((r) => setTimeout(r, 20));
      }
      releaseReject();
      await pendingOld;
      const newState = (await newFake.request("riglock.getState")) as { bootstrap?: { phase: string; version: string | null } };
      assert.equal(newState.bootstrap?.phase, "ready");
      assert.equal(newState.bootstrap?.version, "0.6.0");
      deactivate();
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  it("PR43 R3 CR #1: partial delete stripping marker never leaves unmarked app or blocks recovery/rollback", async () => {
    const realPy = await getRealPythonForTests();
    const home = await mkCanonicalTemp("riglock-r3-cr1-");
    const arch062 = makeFakeReleaseArchive("0.6.2", process.platform);
    const arch070 = makeFakeReleaseArchive("0.7.0", process.platform);
    const partialDelete = async (dir: string): Promise<void> => {
      await rm(join(dir, MANAGED_MARKER), { force: true });
      const err = new Error("EPERM simulated partial delete") as NodeJS.ErrnoException;
      err.code = "EPERM";
      throw err;
    };
    try {
      const appDir = join(home, "app");
      const tmpBackup = join(home, ".app.prev.tmp");

      // 1. recoverPendingTempBackup path: partial delete fails after stripping marker in quarantine.
      await mkdir(join(appDir, "riglock"), { recursive: true });
      await writeFile(join(appDir, "riglock", "__init__.py"), '__version__ = "0.6.0"\n', "utf8");
      await writeFile(join(appDir, "riglock", "__main__.py"), "raise SystemExit(1)\n", "utf8");
      await writeFile(join(appDir, MANAGED_MARKER), MANAGED_MARKER_VALUE, "utf8");
      await mkdir(join(tmpBackup, "riglock"), { recursive: true });
      await writeFile(join(tmpBackup, "riglock", "__init__.py"), '__version__ = "0.8.0"\n', "utf8");
      await writeFile(join(tmpBackup, "riglock", "__main__.py"), "print('riglock 0.8.0')\n", "utf8");
      await writeFile(join(tmpBackup, MANAGED_MARKER), MANAGED_MARKER_VALUE, "utf8");

      const recRes = await installCoreArchive("0.6.2", {
        env: { RIGLOCK_HOME: home },
        riglockHome: home,
        pythonProbe: async () => realPy,
        removeDir: partialDelete,
        healthCheck: async (_py, dir) => {
          const mainPy = readFileSync(join(dir, "riglock", "__main__.py"), "utf8");
          return { ok: !mainPy.includes("raise SystemExit"), output: mainPy };
        },
        fetcher: async (url) => (url.endsWith("SHA256SUMS.txt") ? arch062.sums : arch062.bytes),
      });
      assert.equal(recRes.ok, true);
      if (recRes.ok) {
        assert.equal(recRes.skipped, true);
        assert.equal(recRes.version, "0.8.0");
      }
      assert.equal(existsSync(join(appDir, MANAGED_MARKER)), true, "restored app must stay marked");
      assert.match(readFileSync(join(appDir, "riglock", "__init__.py"), "utf8"), /0\.8\.0/);
      assert.equal(existsSync(tmpBackup), false);
      const discards1 = (await readdir(home)).filter((n) => n.startsWith(".app.discard."));
      assert.ok(discards1.length >= 1, "partially deleted dir stays quarantined outside app");

      // Subsequent ensureRigLockReady must not be blocked by unmarked app.
      const stAfterRec = await ensureRigLockReady({
        env: { RIGLOCK_HOME: home, PATH: "" },
        riglockHome: home,
        pythonProbe: async () => realPy,
      });
      assert.equal(stAfterRec.phase, "ready");
      assert.equal(stAfterRec.version, "0.8.0");

      // 2. rollbackFromDisplaced path: partial delete fails after moving broken candidate to quarantine.
      await rm(appDir, { recursive: true, force: true });
      await rm(join(home, "app.prev"), { recursive: true, force: true });
      await mkdir(join(appDir, "riglock"), { recursive: true });
      await writeFile(join(appDir, "riglock", "__init__.py"), '__version__ = "0.6.0"\n', "utf8");
      await writeFile(join(appDir, "riglock", "__main__.py"), "print('riglock 0.6.0')\n", "utf8");
      await writeFile(join(appDir, MANAGED_MARKER), MANAGED_MARKER_VALUE, "utf8");

      const rbRes = await installCoreArchive("0.7.0", {
        env: { RIGLOCK_HOME: home },
        riglockHome: home,
        pythonProbe: async () => realPy,
        removeDir: partialDelete,
        healthCheck: async (_py, dir) => {
          const init = readFileSync(join(dir, "riglock", "__init__.py"), "utf8");
          return { ok: init.includes("0.6.0"), output: init };
        },
        fetcher: async (url) => (url.endsWith("SHA256SUMS.txt") ? arch070.sums : arch070.bytes),
      });
      assert.equal(rbRes.ok, false);
      if (!rbRes.ok) {
        assert.equal(rbRes.errorCode, "health_check_failed");
        assert.match(rbRes.errorDetail, /rolled back/);
      }
      assert.equal(existsSync(join(appDir, MANAGED_MARKER)), true, "rolled-back app must stay marked");
      assert.match(readFileSync(join(appDir, "riglock", "__init__.py"), "utf8"), /0\.6\.0/);

      // Retry upgrade after partial-delete rollback must succeed cleanly (not blocked by unmarked app).
      const retryOk = await installCoreArchive("0.7.0", {
        env: { RIGLOCK_HOME: home },
        riglockHome: home,
        pythonProbe: async () => realPy,
        healthCheck: async (_py, _dir, exp) => ({ ok: true, output: `riglock ${exp}` }),
        fetcher: async (url) => (url.endsWith("SHA256SUMS.txt") ? arch070.sums : arch070.bytes),
      });
      assert.equal(retryOk.ok, true);
      if (retryOk.ok) assert.equal(retryOk.version, "0.7.0");
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  it("PR43 R3 CR #4: handleUpgradeCore enters retryable error when app is missing on res.skipped and ready when newer valid app exists", async () => {
    const realPy = await getRealPythonForTests();
    const home = await mkCanonicalTemp("riglock-r3-cr4-");
    const waitOffer = async (fake: ReturnType<typeof createFakeOrca>, target: string): Promise<void> => {
      for (let i = 0; i < 40; i += 1) {
        const s = (await fake.request("riglock.getState")) as { bootstrap?: { upgradeOffer?: { targetVersion: string } | null } };
        if (s.bootstrap?.upgradeOffer?.targetVersion === target) return;
        await new Promise((r) => setTimeout(r, 20));
      }
      throw new Error(`Timed out waiting for offer v${target}`);
    };
    try {
      const appDir = join(home, "app");
      const tmpBackup = join(home, ".app.prev.tmp");
      const arch070 = makeFakeReleaseArchive("0.7.0", process.platform);

      // Case A: app is absent, healthy .app.prev.tmp exists -> must NOT report ready/version=null; retry recovers 0.6.0.
      await mkdir(join(appDir, "riglock"), { recursive: true });
      await writeFile(join(appDir, "riglock", "__init__.py"), '__version__ = "0.6.0"\n', "utf8");
      await writeFile(join(appDir, "riglock", "__main__.py"), "print('riglock 0.6.0')\n", "utf8");
      await writeFile(join(appDir, MANAGED_MARKER), MANAGED_MARKER_VALUE, "utf8");
      const fakeMiss = createFakeOrca([], null);
      configureWorkerForTests({
        env: { RIGLOCK_HOME: home, PATH: "", CI: "", GITHUB_ACTIONS: "", PYTEST_CURRENT_TEST: "" },
        coreSyncDelayMs: 15,
        coreSyncIntervalMs: 60_000,
        bootstrap: {
          riglockHome: home,
          pythonProbe: async () => realPy,
          healthCheck: async (_py, _dir, exp) => ({ ok: true, output: `riglock ${exp}` }),
          fetcher: async (url) => {
            if (url === GITHUB_RELEASES_API) {
              return Buffer.from(JSON.stringify([{ tag_name: "v0.7.0", draft: false, prerelease: false }]), "utf8");
            }
            return url.endsWith("SHA256SUMS.txt") ? arch070.sums : arch070.bytes;
          },
        },
      });
      activate(fakeMiss.orca);
      await waitOffer(fakeMiss, "0.7.0");
      await rm(tmpBackup, { recursive: true, force: true });
      await mkdir(join(tmpBackup, "riglock"), { recursive: true });
      await writeFile(join(tmpBackup, "riglock", "__init__.py"), '__version__ = "0.6.0"\n', "utf8");
      await writeFile(join(tmpBackup, "riglock", "__main__.py"), "print('riglock 0.6.0')\n", "utf8");
      await writeFile(join(tmpBackup, MANAGED_MARKER), MANAGED_MARKER_VALUE, "utf8");
      await rm(appDir, { recursive: true, force: true });

      // Case A2: Stale mismatched target (0.6.5 vs 0.7.0 offer) while app is missing MUST enter retryable error, never ready/null.
      const staleMissRes = (await fakeMiss.request("riglock.upgradeCore", { targetVersion: "0.6.5" })) as {
        phase: string;
        version: string | null;
        errorCode: string | null;
        upgradeOffer: { targetVersion: string } | null;
      };
      assert.equal(staleMissRes.phase, "error");
      assert.equal(staleMissRes.version, null);
      assert.equal(staleMissRes.errorCode, "io_error");
      assert.equal(staleMissRes.upgradeOffer?.targetVersion, "0.7.0");

      // Case A3: Matching offer target (0.7.0) while app is missing also enters retryable error, never ready/null.
      const missRes = (await fakeMiss.request("riglock.upgradeCore", { targetVersion: "0.7.0" })) as {
        phase: string;
        version: string | null;
        errorCode: string | null;
      };
      assert.equal(missRes.phase, "error");
      assert.equal(missRes.version, null);
      assert.equal(missRes.errorCode, "io_error");

      const recovered = (await fakeMiss.request("riglock.retryBootstrap")) as {
        phase: string;
        version: string | null;
        installSource: string;
      };
      assert.equal(recovered.phase, "ready");
      assert.equal(recovered.installSource, "managed");
      assert.equal(recovered.version, "0.6.0");
      assert.equal(existsSync(tmpBackup), false);
      deactivate();

      // Case B: another updater installs valid newer 0.8.0 during upgrade -> ready at 0.8.0 with offer cleared.
      await rm(join(home, "update_state.json"), { force: true });
      let probeCalls = 0;
      const fakeNewer = createFakeOrca([], null);
      configureWorkerForTests({
        env: { RIGLOCK_HOME: home, PATH: "", CI: "", GITHUB_ACTIONS: "", PYTEST_CURRENT_TEST: "" },
        coreSyncDelayMs: 15,
        coreSyncIntervalMs: 60_000,
        bootstrap: {
          riglockHome: home,
          pythonProbe: async () => {
            probeCalls += 1;
            if (probeCalls === 2) {
              await writeFile(join(appDir, "riglock", "__init__.py"), '__version__ = "0.8.0"\n', "utf8");
            }
            return realPy;
          },
          fetcher: async (url) => {
            if (url === GITHUB_RELEASES_API) {
              return Buffer.from(JSON.stringify([{ tag_name: "v0.7.0", draft: false, prerelease: false }]), "utf8");
            }
            return url.endsWith("SHA256SUMS.txt") ? arch070.sums : arch070.bytes;
          },
        },
      });
      activate(fakeNewer.orca);
      await waitOffer(fakeNewer, "0.7.0");
      const newerRes = (await fakeNewer.request("riglock.upgradeCore", { targetVersion: "0.7.0" })) as {
        phase: string;
        version: string | null;
        upgradeOffer: unknown;
      };
      assert.equal(newerRes.phase, "ready");
      assert.equal(newerRes.version, "0.8.0");
      assert.equal(newerRes.upgradeOffer, null);
      deactivate();
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  it("PR43 R3 CR #2 & CR #3: periodic coreSync reschedules without overlap, cancels on deactivate, and syncs skipped version without clobbering installing", async () => {
    const realPy = await getRealPythonForTests();
    const home = await mkCanonicalTemp("riglock-r3-cr23-");
    try {
      const appDir = join(home, "app");
      const tmpBackup = join(home, ".app.prev.tmp");
      const arch062 = makeFakeReleaseArchive("0.6.2", process.platform);

      // CR #2: Fires initially, reschedules after coreSyncIntervalMs with no overlap, stops on deactivate.
      await mkdir(join(appDir, "riglock"), { recursive: true });
      await writeFile(join(appDir, "riglock", "__init__.py"), '__version__ = "0.6.0"\n', "utf8");
      await writeFile(join(appDir, "riglock", "__main__.py"), "print('riglock 0.6.0')\n", "utf8");
      await writeFile(join(appDir, MANAGED_MARKER), MANAGED_MARKER_VALUE, "utf8");
      let syncCalls = 0;
      let activeSyncs = 0;
      let maxConcurrent = 0;
      const fakePeriod = createFakeOrca([], null);
      configureWorkerForTests({
        env: { RIGLOCK_HOME: home, PATH: "", CI: "", GITHUB_ACTIONS: "", PYTEST_CURRENT_TEST: "" },
        coreSyncDelayMs: 15,
        coreSyncIntervalMs: 40,
        bootstrap: {
          riglockHome: home,
          force: true,
          pythonProbe: async () => realPy,
          fetcher: async () => {
            syncCalls += 1;
            activeSyncs += 1;
            maxConcurrent = Math.max(maxConcurrent, activeSyncs);
            await new Promise((r) => setTimeout(r, 25));
            activeSyncs -= 1;
            return Buffer.from(JSON.stringify([{ tag_name: "v0.6.0", draft: false, prerelease: false }]), "utf8");
          },
        },
      });
      activate(fakePeriod.orca);
      for (let i = 0; i < 40; i += 1) {
        if (syncCalls >= 2) break;
        await new Promise((r) => setTimeout(r, 20));
      }
      assert.ok(syncCalls >= 2, `expected periodic sync to fire at least twice, got ${syncCalls}`);
      assert.equal(maxConcurrent, 1, "periodic syncs must never overlap");
      deactivate();
      await new Promise((r) => setTimeout(r, 40));
      const countAfterDeactivate = syncCalls;
      await new Promise((r) => setTimeout(r, 120));
      assert.equal(syncCalls, countAfterDeactivate, "deactivate must stop future periodic syncs");

      // CR #3a: action="skipped" after recovery restores 0.8.0 updates version 0.6.0 -> 0.8.0 and clears obsolete 0.7.0 offer.
      await rm(join(home, "update_state.json"), { force: true });
      await writeFile(join(appDir, "riglock", "__init__.py"), '__version__ = "0.6.0"\n', "utf8");
      await writeFile(join(appDir, "riglock", "__main__.py"), "print('riglock 0.6.0')\n", "utf8");
      let cr3Calls = 0;
      const fakeSkipSync = createFakeOrca([], null);
      configureWorkerForTests({
        env: { RIGLOCK_HOME: home, PATH: "", CI: "", GITHUB_ACTIONS: "", PYTEST_CURRENT_TEST: "" },
        coreSyncDelayMs: 15,
        coreSyncIntervalMs: 35,
        bootstrap: {
          riglockHome: home,
          pythonProbe: async () => realPy,
          healthCheck: async (_py, dir) => {
            const mainPy = readFileSync(join(dir, "riglock", "__main__.py"), "utf8");
            return { ok: !mainPy.includes("raise SystemExit"), output: mainPy };
          },
          fetcher: async (url) => {
            if (url === GITHUB_RELEASES_API) {
              cr3Calls += 1;
              if (cr3Calls === 1) {
                return Buffer.from(JSON.stringify([{ tag_name: "v0.7.0", draft: false, prerelease: false }]), "utf8");
              }
              await writeFile(join(appDir, "riglock", "__main__.py"), "raise SystemExit(1)\n", "utf8");
              await mkdir(join(tmpBackup, "riglock"), { recursive: true });
              await writeFile(join(tmpBackup, "riglock", "__init__.py"), '__version__ = "0.8.0"\n', "utf8");
              await writeFile(join(tmpBackup, "riglock", "__main__.py"), "print('riglock 0.8.0')\n", "utf8");
              await writeFile(join(tmpBackup, MANAGED_MARKER), MANAGED_MARKER_VALUE, "utf8");
              return Buffer.from(
                JSON.stringify([
                  { tag_name: "v0.6.2", draft: false, prerelease: false },
                  { tag_name: "v0.7.0", draft: false, prerelease: false },
                ]),
                "utf8",
              );
            }
            return url.endsWith("SHA256SUMS.txt") ? arch062.sums : arch062.bytes;
          },
        },
      });
      activate(fakeSkipSync.orca);
      for (let i = 0; i < 40; i += 1) {
        const s = (await fakeSkipSync.request("riglock.getState")) as { bootstrap?: { upgradeOffer?: { targetVersion: string } | null } };
        if (s.bootstrap?.upgradeOffer?.targetVersion === "0.7.0") break;
        await new Promise((r) => setTimeout(r, 20));
      }
      // Expire cache so the second periodic tick re-checks and hits recovery-skip -> 0.8.0.
      await rm(join(home, "update_state.json"), { force: true });
      for (let i = 0; i < 60; i += 1) {
        const s = (await fakeSkipSync.request("riglock.getState")) as { bootstrap?: { version: string | null; upgradeOffer: unknown } };
        if (s.bootstrap?.version === "0.8.0" && s.bootstrap?.upgradeOffer === null) break;
        await new Promise((r) => setTimeout(r, 20));
      }
      const afterSkip = (await fakeSkipSync.request("riglock.getState")) as {
        bootstrap?: { phase: string; version: string | null; upgradeOffer: unknown };
      };
      assert.equal(afterSkip.bootstrap?.phase, "ready");
      assert.equal(afterSkip.bootstrap?.version, "0.8.0");
      assert.equal(afterSkip.bootstrap?.upgradeOffer, null);
      deactivate();

      // CR #3b: Normal offer rebase when healthy disk version moves 0.6.0 -> 0.8.0 while offer targets 0.9.0.
      await rm(join(home, "update_state.json"), { force: true });
      await rm(tmpBackup, { recursive: true, force: true });
      await writeFile(join(appDir, "riglock", "__init__.py"), '__version__ = "0.6.0"\n', "utf8");
      await writeFile(join(appDir, "riglock", "__main__.py"), "print('riglock 0.6.0')\n", "utf8");
      await writeFile(join(appDir, MANAGED_MARKER), MANAGED_MARKER_VALUE, "utf8");
      let rebaseCalls = 0;
      const fakeRebase = createFakeOrca([], null);
      configureWorkerForTests({
        env: { RIGLOCK_HOME: home, PATH: "", CI: "", GITHUB_ACTIONS: "", PYTEST_CURRENT_TEST: "" },
        coreSyncDelayMs: 15,
        coreSyncIntervalMs: 35,
        bootstrap: {
          riglockHome: home,
          pythonProbe: async () => realPy,
          healthCheck: async (_py, dir) => {
            const mainPy = readFileSync(join(dir, "riglock", "__main__.py"), "utf8");
            return { ok: !mainPy.includes("raise SystemExit"), output: mainPy };
          },
          fetcher: async (url) => {
            if (url === GITHUB_RELEASES_API) {
              rebaseCalls += 1;
              if (rebaseCalls === 1) {
                return Buffer.from(JSON.stringify([{ tag_name: "v0.9.0", draft: false, prerelease: false }]), "utf8");
              }
              await writeFile(join(appDir, "riglock", "__main__.py"), "raise SystemExit(1)\n", "utf8");
              await mkdir(join(tmpBackup, "riglock"), { recursive: true });
              await writeFile(join(tmpBackup, "riglock", "__init__.py"), '__version__ = "0.8.0"\n', "utf8");
              await writeFile(join(tmpBackup, "riglock", "__main__.py"), "print('riglock 0.8.0')\n", "utf8");
              await writeFile(join(tmpBackup, MANAGED_MARKER), MANAGED_MARKER_VALUE, "utf8");
              return Buffer.from(
                JSON.stringify([
                  { tag_name: "v0.6.2", draft: false, prerelease: false },
                  { tag_name: "v0.9.0", draft: false, prerelease: false },
                ]),
                "utf8",
              );
            }
            return url.endsWith("SHA256SUMS.txt") ? arch062.sums : arch062.bytes;
          },
        },
      });
      activate(fakeRebase.orca);
      for (let i = 0; i < 40; i += 1) {
        const s = (await fakeRebase.request("riglock.getState")) as { bootstrap?: { upgradeOffer?: { targetVersion: string } | null } };
        if (s.bootstrap?.upgradeOffer?.targetVersion === "0.9.0") break;
        await new Promise((r) => setTimeout(r, 20));
      }
      await rm(join(home, "update_state.json"), { force: true });
      for (let i = 0; i < 60; i += 1) {
        const s = (await fakeRebase.request("riglock.getState")) as {
          bootstrap?: { version: string | null; upgradeOffer?: { currentVersion: string; targetVersion: string } | null };
        };
        if (s.bootstrap?.version === "0.8.0" && s.bootstrap?.upgradeOffer?.currentVersion === "0.8.0") break;
        await new Promise((r) => setTimeout(r, 20));
      }
      const rebased = (await fakeRebase.request("riglock.getState")) as {
        bootstrap?: { phase: string; version: string | null; upgradeOffer?: { currentVersion: string; targetVersion: string } | null };
      };
      assert.equal(rebased.bootstrap?.phase, "ready");
      assert.equal(rebased.bootstrap?.version, "0.8.0");
      assert.deepEqual(rebased.bootstrap?.upgradeOffer, { currentVersion: "0.8.0", targetVersion: "0.9.0" });
      deactivate();

      // CR #3c: skipped sync when __main__.py is deleted (0.9.0) or managed marker is missing must NOT publish ready.
      for (const damage of ["missing-entrypoint", "missing-marker"] as const) {
        await rm(join(home, "update_state.json"), { force: true });
        await rm(tmpBackup, { recursive: true, force: true });
        await writeFile(join(appDir, "riglock", "__init__.py"), '__version__ = "0.6.0"\n', "utf8");
        await writeFile(join(appDir, "riglock", "__main__.py"), "print('riglock 0.6.0')\n", "utf8");
        await writeFile(join(appDir, MANAGED_MARKER), MANAGED_MARKER_VALUE, "utf8");
        const fakeDmg = createFakeOrca([], null);
        configureWorkerForTests({
          env: { RIGLOCK_HOME: home, PATH: "", CI: "", GITHUB_ACTIONS: "", PYTEST_CURRENT_TEST: "" },
          coreSyncDelayMs: 25,
          coreSyncIntervalMs: 35,
          bootstrap: {
            riglockHome: home,
            pythonProbe: async () => realPy,
            fetcher: async () => Buffer.from(JSON.stringify([{ tag_name: "v0.6.0", draft: false, prerelease: false }]), "utf8"),
          },
        });
        activate(fakeDmg.orca);
        for (let i = 0; i < 40; i += 1) {
          const s = (await fakeDmg.request("riglock.getState")) as { bootstrap?: { phase: string } };
          if (s.bootstrap?.phase === "ready") break;
          await new Promise((r) => setTimeout(r, 10));
        }
        await writeFile(join(appDir, "riglock", "__init__.py"), '__version__ = "0.9.0"\n', "utf8");
        if (damage === "missing-entrypoint") {
          await rm(join(appDir, "riglock", "__main__.py"), { force: true });
        } else {
          await rm(join(appDir, MANAGED_MARKER), { force: true });
        }
        for (let i = 0; i < 60; i += 1) {
          const s = (await fakeDmg.request("riglock.getState")) as { bootstrap?: { phase: string } };
          if (s.bootstrap?.phase === "error") break;
          await new Promise((r) => setTimeout(r, 15));
        }
        const dmgState = (await fakeDmg.request("riglock.getState")) as {
          bootstrap?: { phase: string; version: string | null; errorCode: string | null };
          cliMissing?: boolean;
        };
        assert.equal(dmgState.bootstrap?.phase, "error", `${damage} must enter error, never ready`);
        assert.equal(dmgState.bootstrap?.errorCode, "io_error");
        assert.equal(dmgState.cliMissing, true);
        if (damage === "missing-marker") {
          // Retry with marker still absent (at unchanged version 0.6.0) must preserve prior ownership and stay error.
          await writeFile(join(appDir, "riglock", "__init__.py"), '__version__ = "0.6.0"\n', "utf8");
          await fakeDmg.request("riglock.retryBootstrap");
          await new Promise((r) => setTimeout(r, 120));
          const retryAbsent = (await fakeDmg.request("riglock.getState")) as {
            bootstrap?: { phase: string; errorCode: string | null };
            cliMissing?: boolean;
          };
          assert.equal(retryAbsent.bootstrap?.phase, "error", "retryBootstrap without marker must stay error");
          assert.equal(retryAbsent.bootstrap?.errorCode, "io_error");
          assert.equal(retryAbsent.cliMissing, true);

          // Restoring MANAGED_MARKER allows retryBootstrap to recover cleanly to ready.
          await writeFile(join(appDir, MANAGED_MARKER), MANAGED_MARKER_VALUE, "utf8");
          await fakeDmg.request("riglock.retryBootstrap");
          const retryRestored = (await fakeDmg.request("riglock.getState")) as {
            bootstrap?: { phase: string; version: string | null };
            cliMissing?: boolean;
          };
          assert.equal(retryRestored.bootstrap?.phase, "ready");
          assert.equal(retryRestored.bootstrap?.version, "0.6.0");
          assert.equal(retryRestored.cliMissing, false);
        }
        deactivate();
      }

      // CR #3d: Deterministic race — block sync fetch until handleUpgradeCore is in "installing", then release sync.
      await rm(join(home, "update_state.json"), { force: true });
      await rm(tmpBackup, { recursive: true, force: true });
      await writeFile(join(appDir, "riglock", "__init__.py"), '__version__ = "0.6.0"\n', "utf8");
      await writeFile(join(appDir, "riglock", "__main__.py"), "print('riglock 0.6.0')\n", "utf8");
      await writeFile(join(appDir, MANAGED_MARKER), MANAGED_MARKER_VALUE, "utf8");
      let syncStarted!: () => void;
      const syncStartedPromise = new Promise<void>((resolve) => {
        syncStarted = resolve;
      });
      let releaseSync!: () => void;
      const syncGate = new Promise<void>((resolve) => {
        releaseSync = resolve;
      });
      let upgradeStarted!: () => void;
      const upgradeStartedPromise = new Promise<void>((resolve) => {
        upgradeStarted = resolve;
      });
      let releaseUpgrade!: () => void;
      let syncPhaseTick = 0;
      const fakeInstalling = createFakeOrca([], null);
      configureWorkerForTests({
        env: { RIGLOCK_HOME: home, PATH: "", CI: "", GITHUB_ACTIONS: "", PYTEST_CURRENT_TEST: "" },
        coreSyncDelayMs: 10,
        coreSyncIntervalMs: 60_000,
        bootstrap: {
          riglockHome: home,
          pythonProbe: async () => realPy,
          fetcher: async (url) => {
            if (url === GITHUB_RELEASES_API) {
              syncPhaseTick += 1;
              syncStarted();
              await syncGate;
              await writeFile(join(appDir, "riglock", "__init__.py"), '__version__ = "0.8.0"\n', "utf8");
              return Buffer.from(JSON.stringify([{ tag_name: "v0.6.2", draft: false, prerelease: false }]), "utf8");
            }
            upgradeStarted();
            await new Promise<void>((resolve) => {
              releaseUpgrade = resolve;
            });
            throw new Error("simulated cancel");
          },
        },
      });
      activate(fakeInstalling.orca);
      for (let i = 0; i < 40; i += 1) {
        const s = (await fakeInstalling.request("riglock.getState")) as { bootstrap?: { phase: string } };
        if (s.bootstrap?.phase === "ready") break;
        await new Promise((r) => setTimeout(r, 10));
      }
      await syncStartedPromise;
      const pendingUpgrade = fakeInstalling.request("riglock.upgradeCore", { targetVersion: "0.7.0" }) as Promise<unknown>;
      await upgradeStartedPromise;
      releaseSync();
      await new Promise((r) => setTimeout(r, 60));
      assert.equal(syncPhaseTick, 1, "sync must actually have run while upgradeCore was installing");
      const midState = (await fakeInstalling.request("riglock.getState")) as {
        bootstrap?: { phase: string; version: string | null };
      };
      assert.equal(midState.bootstrap?.phase, "installing", "skipped sync must not clobber installing phase");
      assert.equal(midState.bootstrap?.version, "0.6.0");
      releaseUpgrade();
      await pendingUpgrade;
      deactivate();
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  it("PR43 R4 CR #1 & CR #2: keeps initially unmarked runnable app ready and reconciles up_to_date/offer without clobbering installing", async () => {
    const realPy = await getRealPythonForTests();
    const home = await mkCanonicalTemp("riglock-r4-cr12-");
    try {
      const appDir = join(home, "app");
      await mkdir(join(appDir, "riglock"), { recursive: true });
      await writeFile(join(appDir, "riglock", "__init__.py"), '__version__ = "0.6.0"\n', "utf8");
      await writeFile(join(appDir, "riglock", "__main__.py"), "print('riglock 0.6.0')\n", "utf8");

      // CR #1: Initially unmarked runnable ~/.riglock/app stays ready across initial and subsequent sync ticks with 0 writes.
      let unmarkedFetches = 0;
      const fakeUnmarked = createFakeOrca([], null);
      configureWorkerForTests({
        env: { RIGLOCK_HOME: home, PATH: "", CI: "", GITHUB_ACTIONS: "", PYTEST_CURRENT_TEST: "" },
        coreSyncDelayMs: 15,
        coreSyncIntervalMs: 30,
        bootstrap: {
          riglockHome: home,
          pythonProbe: async () => realPy,
          fetcher: async () => {
            unmarkedFetches += 1;
            throw new Error("unmarked install must not fetch or write");
          },
        },
      });
      activate(fakeUnmarked.orca);
      await new Promise((r) => setTimeout(r, 110));
      const unmarkedState = (await fakeUnmarked.request("riglock.getState")) as {
        bootstrap?: { phase: string; installSource: string; version: string | null; upgradeOffer: unknown };
        cliMissing?: boolean;
      };
      assert.equal(unmarkedState.bootstrap?.phase, "ready");
      assert.equal(unmarkedState.bootstrap?.installSource, "managed");
      assert.equal(unmarkedState.bootstrap?.version, "0.6.0");
      assert.equal(unmarkedState.bootstrap?.upgradeOffer, null);
      assert.equal(unmarkedState.cliMissing, false);
      assert.equal(unmarkedFetches, 0);
      assert.equal(existsSync(join(appDir, MANAGED_MARKER)), false);
      deactivate();

      // CR #2a: 0.6.0 -> offer 0.7.0 -> external upgrade to 0.8.0 -> up_to_date updates version to 0.8.0 & clears offer.
      await writeFile(join(appDir, MANAGED_MARKER), MANAGED_MARKER_VALUE, "utf8");
      await rm(join(home, "update_state.json"), { force: true });
      const fakeUpToDate = createFakeOrca([], null);
      configureWorkerForTests({
        env: { RIGLOCK_HOME: home, PATH: "", CI: "", GITHUB_ACTIONS: "", PYTEST_CURRENT_TEST: "" },
        coreSyncDelayMs: 15,
        coreSyncIntervalMs: 35,
        bootstrap: {
          riglockHome: home,
          pythonProbe: async () => realPy,
          fetcher: async () => Buffer.from(JSON.stringify([{ tag_name: "v0.7.0", draft: false, prerelease: false }]), "utf8"),
        },
      });
      activate(fakeUpToDate.orca);
      for (let i = 0; i < 40; i += 1) {
        const s = (await fakeUpToDate.request("riglock.getState")) as {
          bootstrap?: { upgradeOffer?: { targetVersion: string } | null };
        };
        if (s.bootstrap?.upgradeOffer?.targetVersion === "0.7.0") break;
        await new Promise((r) => setTimeout(r, 15));
      }
      await writeFile(join(appDir, "riglock", "__init__.py"), '__version__ = "0.8.0"\n', "utf8");
      for (let i = 0; i < 60; i += 1) {
        const s = (await fakeUpToDate.request("riglock.getState")) as {
          bootstrap?: { version: string | null; upgradeOffer: unknown };
        };
        if (s.bootstrap?.version === "0.8.0" && s.bootstrap?.upgradeOffer === null) break;
        await new Promise((r) => setTimeout(r, 15));
      }
      const upState = (await fakeUpToDate.request("riglock.getState")) as {
        bootstrap?: { phase: string; version: string | null; upgradeOffer: unknown };
      };
      assert.equal(upState.bootstrap?.phase, "ready");
      assert.equal(upState.bootstrap?.version, "0.8.0");
      assert.equal(upState.bootstrap?.upgradeOffer, null);
      deactivate();

      // CR #2b: External upgrade 0.6.0 -> 0.6.1 before cached offer tick updates version and offer.currentVersion to 0.6.1.
      await rm(join(home, "update_state.json"), { force: true });
      await writeFile(join(appDir, "riglock", "__init__.py"), '__version__ = "0.6.0"\n', "utf8");
      const fakeOffer = createFakeOrca([], null);
      configureWorkerForTests({
        env: { RIGLOCK_HOME: home, PATH: "", CI: "", GITHUB_ACTIONS: "", PYTEST_CURRENT_TEST: "" },
        coreSyncDelayMs: 15,
        coreSyncIntervalMs: 35,
        bootstrap: {
          riglockHome: home,
          pythonProbe: async () => realPy,
          fetcher: async () => Buffer.from(JSON.stringify([{ tag_name: "v0.7.0", draft: false, prerelease: false }]), "utf8"),
        },
      });
      activate(fakeOffer.orca);
      for (let i = 0; i < 40; i += 1) {
        const s = (await fakeOffer.request("riglock.getState")) as {
          bootstrap?: { upgradeOffer?: { currentVersion: string; targetVersion: string } | null };
        };
        if (s.bootstrap?.upgradeOffer?.currentVersion === "0.6.0" && s.bootstrap?.upgradeOffer?.targetVersion === "0.7.0") {
          break;
        }
        await new Promise((r) => setTimeout(r, 15));
      }
      await writeFile(join(appDir, "riglock", "__init__.py"), '__version__ = "0.6.1"\n', "utf8");
      for (let i = 0; i < 60; i += 1) {
        const s = (await fakeOffer.request("riglock.getState")) as {
          bootstrap?: { version: string | null; upgradeOffer?: { currentVersion: string; targetVersion: string } | null };
        };
        if (s.bootstrap?.version === "0.6.1" && s.bootstrap?.upgradeOffer?.currentVersion === "0.6.1") break;
        await new Promise((r) => setTimeout(r, 15));
      }
      const offerState = (await fakeOffer.request("riglock.getState")) as {
        bootstrap?: { phase: string; version: string | null; upgradeOffer?: { currentVersion: string; targetVersion: string } | null };
      };
      assert.equal(offerState.bootstrap?.phase, "ready");
      assert.equal(offerState.bootstrap?.version, "0.6.1");
      assert.deepEqual(offerState.bootstrap?.upgradeOffer, { currentVersion: "0.6.1", targetVersion: "0.7.0" });
      deactivate();

      // CR #2c: Concurrent manual upgrade in "installing" is NOT clobbered by up_to_date or offer.
      for (const relTag of ["v0.6.0", "v0.7.0"] as const) {
        await rm(join(home, "update_state.json"), { force: true });
        await writeFile(join(appDir, "riglock", "__init__.py"), '__version__ = "0.6.0"\n', "utf8");
        let syncStarted!: () => void;
        const syncStartedPromise = new Promise<void>((resolve) => {
          syncStarted = resolve;
        });
        let releaseSync!: () => void;
        const syncGate = new Promise<void>((resolve) => {
          releaseSync = resolve;
        });
        let upgradeStarted!: () => void;
        const upgradeStartedPromise = new Promise<void>((resolve) => {
          upgradeStarted = resolve;
        });
        let releaseUpgrade!: () => void;
        let syncHits = 0;
        const fakeRace = createFakeOrca([], null);
        configureWorkerForTests({
          env: { RIGLOCK_HOME: home, PATH: "", CI: "", GITHUB_ACTIONS: "", PYTEST_CURRENT_TEST: "" },
          coreSyncDelayMs: 10,
          coreSyncIntervalMs: 60_000,
          bootstrap: {
            riglockHome: home,
            pythonProbe: async () => realPy,
            fetcher: async (url) => {
              if (url === GITHUB_RELEASES_API) {
                syncHits += 1;
                syncStarted();
                await syncGate;
                return Buffer.from(JSON.stringify([{ tag_name: relTag, draft: false, prerelease: false }]), "utf8");
              }
              upgradeStarted();
              await new Promise<void>((resolve) => {
                releaseUpgrade = resolve;
              });
              throw new Error("simulated cancel");
            },
          },
        });
        activate(fakeRace.orca);
        for (let i = 0; i < 40; i += 1) {
          const s = (await fakeRace.request("riglock.getState")) as { bootstrap?: { phase: string } };
          if (s.bootstrap?.phase === "ready") break;
          await new Promise((r) => setTimeout(r, 10));
        }
        await syncStartedPromise;
        const pending = fakeRace.request("riglock.upgradeCore", { targetVersion: "0.7.0" }) as Promise<unknown>;
        await upgradeStartedPromise;
        releaseSync();
        await new Promise((r) => setTimeout(r, 60));
        assert.equal(syncHits, 1);
        const mid = (await fakeRace.request("riglock.getState")) as {
          bootstrap?: { phase: string; version: string | null; upgradeOffer: unknown };
        };
        assert.equal(mid.bootstrap?.phase, "installing", `${relTag} must not clobber installing`);
        assert.equal(mid.bootstrap?.version, "0.6.0");
        assert.equal(mid.bootstrap?.upgradeOffer, null);
        releaseUpgrade();
        await pending;
        deactivate();
      }
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  it("PR43 R5 CR #1, #2 & #3: preserves offer on patch error, revalidates offer on retryBootstrap, and coordinates upgradeInFlight", async () => {
    const realPy = await getRealPythonForTests();
    const home = await mkCanonicalTemp("riglock-r5-cr123-");
    const waitOffer = async (fake: ReturnType<typeof createFakeOrca>, target: string): Promise<void> => {
      for (let i = 0; i < 50; i += 1) {
        const s = (await fake.request("riglock.getState")) as {
          bootstrap?: { upgradeOffer?: { targetVersion: string } | null };
        };
        if (s.bootstrap?.upgradeOffer?.targetVersion === target) return;
        await new Promise((r) => setTimeout(r, 15));
      }
      throw new Error(`Timed out waiting for offer v${target}`);
    };
    const appDir = join(home, "app");
    const resetApp = async (ver: string, marked = true): Promise<void> => {
      await rm(appDir, { recursive: true, force: true });
      await rm(join(home, "update_state.json"), { force: true });
      await mkdir(join(appDir, "riglock"), { recursive: true });
      await writeFile(join(appDir, "riglock", "__init__.py"), `__version__ = "${ver}"\n`, "utf8");
      await writeFile(join(appDir, "riglock", "__main__.py"), `print('riglock ${ver}')\n`, "utf8");
      if (marked) {
        await writeFile(join(appDir, MANAGED_MARKER), MANAGED_MARKER_VALUE, "utf8");
      }
    };
    try {
      const arch070 = makeFakeReleaseArchive("0.7.0", process.platform);

      // CR #3a: Failed same-minor patch (0.6.2) with valid 0.7.0 cross-minor release still publishes 0.7.0 offer.
      await resetApp("0.6.0");
      const fakeErrOffer = createFakeOrca([], null);
      configureWorkerForTests({
        env: { RIGLOCK_HOME: home, PATH: "", CI: "", GITHUB_ACTIONS: "", PYTEST_CURRENT_TEST: "" },
        coreSyncDelayMs: 15,
        coreSyncIntervalMs: 60_000,
        bootstrap: {
          riglockHome: home,
          pythonProbe: async () => realPy,
          fetcher: async (url) => {
            if (url === GITHUB_RELEASES_API) {
              return Buffer.from(
                JSON.stringify([
                  { tag_name: "v0.6.2", draft: false, prerelease: false },
                  { tag_name: "v0.7.0", draft: false, prerelease: false },
                ]),
                "utf8",
              );
            }
            throw new Error("ENOTFOUND simulated patch download failure");
          },
        },
      });
      activate(fakeErrOffer.orca);
      await waitOffer(fakeErrOffer, "0.7.0");
      const errOfferState = (await fakeErrOffer.request("riglock.getState")) as {
        bootstrap?: { phase: string; version: string | null; upgradeOffer?: { currentVersion: string; targetVersion: string } | null };
      };
      assert.equal(errOfferState.bootstrap?.phase, "ready");
      assert.equal(errOfferState.bootstrap?.version, "0.6.0");
      assert.deepEqual(errOfferState.bootstrap?.upgradeOffer, { currentVersion: "0.6.0", targetVersion: "0.7.0" });
      deactivate();

      // CR #3b: Does NOT publish 0.7.0 offer on patch error if 0.7.0 is already installed or marker is lost.
      await resetApp("0.6.0");
      const fakeAlready = createFakeOrca([], null);
      configureWorkerForTests({
        env: { RIGLOCK_HOME: home, PATH: "", CI: "", GITHUB_ACTIONS: "", PYTEST_CURRENT_TEST: "" },
        coreSyncDelayMs: 15,
        coreSyncIntervalMs: 60_000,
        bootstrap: {
          riglockHome: home,
          pythonProbe: async () => realPy,
          fetcher: async (url) => {
            if (url === GITHUB_RELEASES_API) {
              return Buffer.from(
                JSON.stringify([
                  { tag_name: "v0.6.2", draft: false, prerelease: false },
                  { tag_name: "v0.7.0", draft: false, prerelease: false },
                ]),
                "utf8",
              );
            }
            await writeFile(join(appDir, "riglock", "__init__.py"), '__version__ = "0.7.0"\n', "utf8");
            throw new Error("ENOTFOUND simulated patch fail after external upgrade");
          },
        },
      });
      activate(fakeAlready.orca);
      await new Promise((r) => setTimeout(r, 120));
      const alreadyState = (await fakeAlready.request("riglock.getState")) as {
        bootstrap?: { version: string | null; upgradeOffer: unknown };
      };
      assert.equal(alreadyState.bootstrap?.upgradeOffer, null);
      deactivate();

      await resetApp("0.6.0");
      const fakeLost = createFakeOrca([], null);
      configureWorkerForTests({
        env: { RIGLOCK_HOME: home, PATH: "", CI: "", GITHUB_ACTIONS: "", PYTEST_CURRENT_TEST: "" },
        coreSyncDelayMs: 15,
        coreSyncIntervalMs: 60_000,
        bootstrap: {
          riglockHome: home,
          pythonProbe: async () => realPy,
          fetcher: async (url) => {
            if (url === GITHUB_RELEASES_API) {
              return Buffer.from(
                JSON.stringify([
                  { tag_name: "v0.6.2", draft: false, prerelease: false },
                  { tag_name: "v0.7.0", draft: false, prerelease: false },
                ]),
                "utf8",
              );
            }
            await rm(join(appDir, MANAGED_MARKER), { force: true });
            throw new Error("ENOTFOUND simulated patch fail after marker loss");
          },
        },
      });
      activate(fakeLost.orca);
      for (let i = 0; i < 40; i += 1) {
        const s = (await fakeLost.request("riglock.getState")) as { bootstrap?: { phase: string } };
        if (s.bootstrap?.phase === "error") break;
        await new Promise((r) => setTimeout(r, 15));
      }
      const lostState = (await fakeLost.request("riglock.getState")) as {
        bootstrap?: { phase: string; upgradeOffer: unknown };
      };
      assert.equal(lostState.bootstrap?.phase, "error");
      assert.equal(lostState.bootstrap?.upgradeOffer, null);
      deactivate();

      // CR #1: Revalidate/rebase upgradeOffer on ready in applyBootstrapState after failed 0.6.0 -> 0.7.0 + retryBootstrap.
      for (const extVer of ["0.7.0", "0.8.0", "0.6.2"] as const) {
        await resetApp("0.6.0");
        let failDownload = true;
        let seenExpected: string | undefined;
        const fakeReval = createFakeOrca([], null);
        configureWorkerForTests({
          env: { RIGLOCK_HOME: home, PATH: "", CI: "", GITHUB_ACTIONS: "", PYTEST_CURRENT_TEST: "" },
          coreSyncDelayMs: 15,
          coreSyncIntervalMs: 60_000,
          bootstrap: {
            riglockHome: home,
            pythonProbe: async () => realPy,
            healthCheck: async (_py, _dir, exp) => ({ ok: true, output: `riglock ${exp}` }),
            fetcher: async (url) => {
              if (url === GITHUB_RELEASES_API) {
                return Buffer.from(JSON.stringify([{ tag_name: "v0.7.0", draft: false, prerelease: false }]), "utf8");
              }
              if (failDownload) {
                throw new Error("ENOTFOUND transient upgrade fail");
              }
              seenExpected = readFileSync(join(appDir, "riglock", "__init__.py"), "utf8");
              return url.endsWith("SHA256SUMS.txt") ? arch070.sums : arch070.bytes;
            },
          },
        });
        activate(fakeReval.orca);
        await waitOffer(fakeReval, "0.7.0");
        const failRes = (await fakeReval.request("riglock.upgradeCore", { targetVersion: "0.7.0" })) as {
          phase: string;
          upgradeOffer?: { targetVersion: string } | null;
        };
        assert.equal(failRes.phase, "error");
        assert.equal(failRes.upgradeOffer?.targetVersion, "0.7.0");

        await writeFile(join(appDir, "riglock", "__init__.py"), `__version__ = "${extVer}"\n`, "utf8");
        const retried = (await fakeReval.request("riglock.retryBootstrap")) as {
          phase: string;
          version: string | null;
          upgradeOffer?: { currentVersion: string; targetVersion: string } | null;
        };
        assert.equal(retried.phase, "ready");
        assert.equal(retried.version, extVer);
        if (extVer === "0.6.2") {
          assert.deepEqual(retried.upgradeOffer, { currentVersion: "0.6.2", targetVersion: "0.7.0" });
          failDownload = false;
          const upRes = (await fakeReval.request("riglock.upgradeCore", { targetVersion: "0.7.0" })) as {
            phase: string;
            version: string | null;
            upgradeOffer: unknown;
          };
          assert.equal(upRes.phase, "ready");
          assert.equal(upRes.version, "0.7.0");
          assert.equal(upRes.upgradeOffer, null);
          assert.match(seenExpected ?? "", /0\.6\.2/);
        } else {
          assert.equal(retried.upgradeOffer, null, `extVer=${extVer} must clear obsolete 0.7.0 offer`);
        }
        deactivate();
      }

      // CR #2: Coordinate runBootstrapSequence / applyBootstrapState with active upgradeInFlight in BOTH orderings.
      for (const order of ["retry-first", "upgrade-first"] as const) {
        await resetApp("0.6.0");
        let allowFail = true;
        let releaseProbe!: () => void;
        let blockNextProbe = false;
        let probeBlocked!: () => void;
        const probeBlockedPromise = new Promise<void>((resolve) => {
          probeBlocked = resolve;
        });
        let releaseInstall!: () => void;
        let blockedInstallOnce = false;
        let installEntered!: () => void;
        const installEnteredPromise = new Promise<void>((resolve) => {
          installEntered = resolve;
        });
        const fakeCoord = createFakeOrca([], null);
        configureWorkerForTests({
          env: { RIGLOCK_HOME: home, PATH: "", CI: "", GITHUB_ACTIONS: "", PYTEST_CURRENT_TEST: "" },
          coreSyncDelayMs: 15,
          coreSyncIntervalMs: 60_000,
          bootstrap: {
            riglockHome: home,
            pythonProbe: async () => {
              if (blockNextProbe) {
                blockNextProbe = false;
                probeBlocked();
                await new Promise<void>((resolve) => {
                  releaseProbe = resolve;
                });
              }
              return realPy;
            },
            healthCheck: async (_py, _dir, exp) => ({ ok: true, output: `riglock ${exp}` }),
            fetcher: async (url) => {
              if (url === GITHUB_RELEASES_API) {
                return Buffer.from(JSON.stringify([{ tag_name: "v0.7.0", draft: false, prerelease: false }]), "utf8");
              }
              if (allowFail) {
                throw new Error("ENOTFOUND initial fail");
              }
              if (!blockedInstallOnce && !url.endsWith("SHA256SUMS.txt")) {
                blockedInstallOnce = true;
                installEntered();
                await new Promise<void>((resolve) => {
                  releaseInstall = resolve;
                });
              }
              return url.endsWith("SHA256SUMS.txt") ? arch070.sums : arch070.bytes;
            },
          },
        });
        activate(fakeCoord.orca);
        await waitOffer(fakeCoord, "0.7.0");
        await fakeCoord.request("riglock.upgradeCore", { targetVersion: "0.7.0" });
        allowFail = false;

        if (order === "retry-first") {
          blockNextProbe = true;
          const retryP = fakeCoord.request("riglock.retryBootstrap") as Promise<unknown>;
          await probeBlockedPromise;
          const upP = fakeCoord.request("riglock.upgradeCore", { targetVersion: "0.7.0" }) as Promise<{ phase: string; version: string | null }>;
          await installEnteredPromise;
          releaseProbe();
          await retryP;
          const mid = (await fakeCoord.request("riglock.getState")) as { bootstrap?: { phase: string } };
          assert.equal(mid.bootstrap?.phase, "installing", "retryBootstrap settling must not clobber installing");
          releaseInstall();
          const finalUp = await upP;
          assert.equal(finalUp.phase, "ready");
          assert.equal(finalUp.version, "0.7.0");
        } else {
          const upP = fakeCoord.request("riglock.upgradeCore", { targetVersion: "0.7.0" }) as Promise<{ phase: string; version: string | null }>;
          await installEnteredPromise;
          const retryRes = (await new Promise<{ phase: string }>((resolve) => {
            void (fakeCoord.request("riglock.retryBootstrap") as Promise<{ phase: string }>).then(resolve);
            setTimeout(() => {
              void (fakeCoord.request("riglock.getState") as Promise<{ bootstrap?: { phase: string } }>).then((s) => {
                assert.equal(s.bootstrap?.phase, "installing", "retryBootstrap while upgrading must stay installing");
                releaseInstall();
              });
            }, 30);
          }));
          const finalUp = await upP;
          assert.equal(finalUp.phase, "ready");
          assert.equal(finalUp.version, "0.7.0");
          assert.equal(retryRes.phase, "ready");
        }
        deactivate();
      }

      // Residual: marker loss with a pre-existing upgradeOffer must clear upgradeOffer to null
      // on retryBootstrap (applyBootstrapState), scheduleCoreSync, and direct upgradeCore click.
      for (const pathKind of ["retryBootstrap", "scheduleCoreSync", "upgradeCore"] as const) {
        await resetApp("0.6.0");
        const fakeOfferLost = createFakeOrca([], null);
        configureWorkerForTests({
          env: { RIGLOCK_HOME: home, PATH: "", CI: "", GITHUB_ACTIONS: "", PYTEST_CURRENT_TEST: "" },
          coreSyncDelayMs: 15,
          coreSyncIntervalMs: pathKind === "scheduleCoreSync" ? 30 : 60_000,
          bootstrap: {
            riglockHome: home,
            pythonProbe: async () => realPy,
            fetcher: async () => Buffer.from(JSON.stringify([{ tag_name: "v0.7.0", draft: false, prerelease: false }]), "utf8"),
          },
        });
        activate(fakeOfferLost.orca);
        await waitOffer(fakeOfferLost, "0.7.0");
        await rm(join(appDir, MANAGED_MARKER), { force: true });
        if (pathKind === "retryBootstrap" || pathKind === "upgradeCore") {
          const res = (await fakeOfferLost.request(
            pathKind === "retryBootstrap" ? "riglock.retryBootstrap" : "riglock.upgradeCore",
            pathKind === "upgradeCore" ? { targetVersion: "0.7.0" } : undefined,
          )) as {
            phase: string;
            errorCode: string | null;
            upgradeOffer: unknown;
          };
          assert.equal(res.phase, "error");
          assert.equal(res.errorCode, "io_error");
          assert.equal(res.upgradeOffer, null);
        } else {
          for (let i = 0; i < 60; i += 1) {
            const s = (await fakeOfferLost.request("riglock.getState")) as { bootstrap?: { phase: string } };
            if (s.bootstrap?.phase === "error") break;
            await new Promise((r) => setTimeout(r, 15));
          }
          const s = (await fakeOfferLost.request("riglock.getState")) as {
            bootstrap?: { phase: string; errorCode: string | null; upgradeOffer: unknown };
          };
          assert.equal(s.bootstrap?.phase, "error");
          assert.equal(s.bootstrap?.errorCode, "io_error");
          assert.equal(s.bootstrap?.upgradeOffer, null);
        }
        deactivate();
      }
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });
});

describe("pluginSync detached trampoline & renamed ID", () => {
  afterEach(() => {
    deactivate();
    configureWorkerForTests({});
  });

  function makeCleanEnv(riglockHome: string): NodeJS.ProcessEnv {
    return {
      RIGLOCK_HOME: riglockHome,
      PATH: "",
      CI: "",
      GITHUB_ACTIONS: "",
      PYTEST_CURRENT_TEST: "",
      RIGLOCK_NO_AUTO_UPDATE: "",
      RIGLOCK_NO_UPDATE_CHECK: "",
    };
  }

  async function waitForRunnerState(
    riglockHome: string,
    predicate: (s: ReturnType<typeof readPluginSyncState>) => boolean,
    timeoutMs = 10_000,
  ): Promise<ReturnType<typeof readPluginSyncState>> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const s = readPluginSyncState(riglockHome);
      if (predicate(s)) return s;
      await new Promise((r) => setTimeout(r, 40));
    }
    return readPluginSyncState(riglockHome);
  }

  it("renames plugin ID to riglock with zero runtime deps and exact 5 capabilities", () => {
    const pluginDir = resolve(process.cwd());
    const manifest = JSON.parse(readFileSync(join(pluginDir, "orca-plugin.json"), "utf8")) as {
      id: string;
      capabilities: Array<{ kind: string }>;
      contributes: Record<string, unknown>;
    };
    const pkg = JSON.parse(readFileSync(join(pluginDir, "package.json"), "utf8")) as {
      name: string;
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
    };
    assert.equal(manifest.id, PLUGIN_ID);
    assert.equal(pkg.name, PLUGIN_ID);
    assert.deepEqual(pkg.dependencies ?? {}, {});
    assert.deepEqual(pkg.devDependencies ?? {}, {});
    assert.equal("hooks" in manifest.contributes, false);
    assert.deepEqual(
      new Set(manifest.capabilities.map((c) => c.kind)),
      new Set(["workspace:read", "workspace:write", "agent:read", "notifications:show", "settings:own"]),
    );
    assert.equal(isValidPluginKey(PLUGIN_KEY_DEFAULT), true);
    assert.equal(isValidPluginKey("wilson1030.orca-riglock"), false);
    assert.equal(isValidPluginKey("--all"), false);
  });

  it("parses installed plugin list skipping dev, bundled, folder, and untrusted publishers", () => {
    const raw = JSON.stringify({
      ok: true,
      result: {
        plugins: [
          { pluginKey: "local.riglock", version: "0.2.0", isDev: true, bundled: false, source: { kind: "folder" } },
          { pluginKey: "stablyai.riglock", version: "0.2.0", isDev: false, bundled: true, source: { kind: "bundled" } },
          { pluginKey: "local.riglock", version: "0.2.0", isDev: false, bundled: false, source: { kind: "folder" } },
          { pluginKey: "other.riglock", version: "0.2.1", isDev: false, bundled: false, source: { kind: "git" } },
          {
            pluginKey: "wilson1030.riglock",
            version: "0.2.0",
            publisher: "wilson1030",
            isDev: false,
            bundled: false,
            source: {
              kind: "marketplace",
              url: "https://github.com/stablyai/orca-community-mirror.git",
              authorRepository: "https://github.com/Wilson1030/orca-riglock",
            },
          },
        ],
      },
    });
    const parsed = parseInstalledPluginFromList(raw);
    assert.deepEqual(parsed, {
      pluginKey: "wilson1030.riglock",
      version: "0.2.0",
      sourceKind: "marketplace",
    });

    // Reject unrelated publisher even when it is the sole entry
    const otherOnly = JSON.stringify({
      ok: true,
      result: {
        plugins: [
          { pluginKey: "other.riglock", version: "0.2.1", isDev: false, bundled: false, source: { kind: "git" } },
        ],
      },
    });
    assert.equal(parseInstalledPluginFromList(otherOnly), null);

    // Reject spoofed repository URL under wilson1030.riglock
    const spoofed = JSON.stringify({
      ok: true,
      result: {
        plugins: [
          {
            pluginKey: "wilson1030.riglock",
            version: "0.2.0",
            publisher: "wilson1030",
            isDev: false,
            bundled: false,
            repository: "https://github.com/evil/riglock",
            source: { kind: "git", url: "https://github.com/evil/riglock.git" },
          },
        ],
      },
    });
    assert.equal(parseInstalledPluginFromList(spoofed), null);

    const folderOnly = JSON.stringify({
      ok: true,
      result: {
        plugins: [
          { pluginKey: "wilson1030.riglock", version: "0.2.0", isDev: false, bundled: false, source: { kind: "folder" } },
        ],
      },
    });
    assert.equal(parseInstalledPluginFromList(folderOnly), null);
  });

  it("refuses Windows shell script wrappers and scrubs secrets from trampoline env and errors", () => {
    if (process.platform === "win32") {
      assert.equal(
        resolveOrcaExecutable({}, "win32", { command: "C:\\Tools\\orca.cmd" }),
        null,
      );
      assert.equal(
        resolveOrcaExecutable({}, "win32", { command: "C:\\Tools\\orca.bat" }),
        null,
      );
    }
    const scrubbed = buildTrampolineEnv({
      PATH: "/usr/bin",
      HOME: "/home/u",
      OPENAI_API_KEY: "sk-secret",
      GITHUB_TOKEN: "ghp_secret",
      ORCA_PAIRING_CODE: "pair-secret",
      ORCA_CLI_COMMAND: "/bin/orca",
    });
    assert.equal(scrubbed.OPENAI_API_KEY, undefined);
    assert.equal(scrubbed.GITHUB_TOKEN, undefined);
    assert.equal(scrubbed.ORCA_PAIRING_CODE, undefined);
    assert.equal(scrubbed.ORCA_CLI_COMMAND, "/bin/orca");

    const sanitized = sanitizeSecretError("auth failed ghp_1234567890abcdef and Bearer secret.token.val");
    assert.equal(sanitized.includes("ghp_1234567890abcdef"), false);
    assert.equal(sanitized.includes("secret.token.val"), false);
    assert.equal(sanitized.includes("[REDACTED]"), true);
  });

  it("refuses writing trampoline or state when RIGLOCK_HOME is inside a Git working tree", async () => {
    const tmp = await mkCanonicalTemp("riglock-psync-git-");
    try {
      await mkdir(join(tmp, ".git"), { recursive: true });
      const nestedHome = join(tmp, ".riglock");
      let spawned = false;
      const res = await runPluginAutoSync({
        env: makeCleanEnv(nestedHome),
        riglockHome: nestedHome,
        orcaCommand: process.execPath,
        installedPlugin: { pluginKey: PLUGIN_KEY_DEFAULT, version: "0.2.0", sourceKind: "marketplace" },
        upstreamVersionCheck: async () => "0.3.0",
        spawner: () => {
          spawned = true;
          return { unref() {} };
        },
      });
      assert.equal(res.action, "skipped");
      assert.equal(spawned, false);
      assert.equal(existsSync(join(nestedHome, PLUGIN_RUNNER_REL)), false);
      assert.equal(existsSync(join(nestedHome, PLUGIN_SYNC_STATE_FILE)), false);
      await assert.rejects(() => writeTrampolineScript(nestedHome), /Git working tree/i);
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("spawns detached trampoline with safe options and no shell", async () => {
    const home = await mkCanonicalTemp("riglock-psync-spawn-");
    try {
      let capturedCmd = "";
      let capturedArgs: readonly string[] = [];
      let capturedOpts: TrampolineSpawnOptions | null = null;
      let unreffed = false;

      const res = await runPluginAutoSync({
        env: makeCleanEnv(home),
        riglockHome: home,
        nowMs: 1_800_000_000_000,
        orcaCommand: process.execPath,
        installedPlugin: { pluginKey: PLUGIN_KEY_DEFAULT, version: "0.2.0", sourceKind: "marketplace" },
        upstreamVersionCheck: async () => "0.3.0",
        spawner: (cmd, args, opts) => {
          capturedCmd = cmd;
          capturedArgs = args;
          capturedOpts = opts;
          return { unref() { unreffed = true; } };
        },
      });

      assert.equal(res.action, "scheduled");
      assert.equal(unreffed, true);
      assert.equal(capturedCmd, process.execPath);
      assert.equal(capturedArgs[0], join(home, PLUGIN_RUNNER_REL));
      assert.equal(existsSync(join(home, PLUGIN_RUNNER_REL)), true);
      const opts = capturedOpts as TrampolineSpawnOptions | null;
      assert.ok(opts);
      assert.equal(opts.detached, true);
      assert.equal(opts.stdio, "ignore");
      assert.equal(opts.cwd, homedir());
      assert.equal(opts.windowsHide, true);
      assert.equal(opts.shell, false);

      const script = buildTrampolineScript();
      assert.equal(script.includes("shell: false"), true);
      assert.equal(script.includes("windowsHide: true"), true);
      assert.equal(script.includes("cwd: homedir()"), true);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  it("respects opt-outs (CI, GITHUB_ACTIONS, RIGLOCK_NO_AUTO_UPDATE, RIGLOCK_NO_UPDATE_CHECK, autoSyncPlugin=false, update_check=false) with zero spawns and zero writes", async () => {
    const home = await mkCanonicalTemp("riglock-psync-optout-");
    try {
      const cases: Array<{ label: string; env: NodeJS.ProcessEnv; autoSyncPlugin?: boolean; updateCheck?: boolean }> = [
        { label: "CI=true", env: { ...makeCleanEnv(home), CI: "true" } },
        { label: "GITHUB_ACTIONS=true", env: { ...makeCleanEnv(home), GITHUB_ACTIONS: "true" } },
        { label: "RIGLOCK_NO_AUTO_UPDATE=1", env: { ...makeCleanEnv(home), RIGLOCK_NO_AUTO_UPDATE: "1" } },
        { label: "RIGLOCK_NO_UPDATE_CHECK=1", env: { ...makeCleanEnv(home), RIGLOCK_NO_UPDATE_CHECK: "1" } },
        { label: "autoSyncPlugin=false", env: makeCleanEnv(home), autoSyncPlugin: false },
        { label: "update_check=false", env: makeCleanEnv(home), updateCheck: false },
      ];

      for (const tc of cases) {
        const subHome = join(home, tc.label.replace(/[^a-z0-9]/gi, "_"));
        if (tc.updateCheck === false) {
          await mkdir(subHome, { recursive: true });
          await writeFile(join(subHome, "update_state.json"), JSON.stringify({ update_check: false }), "utf8");
        }
        let spawned = false;
        const res = await runPluginAutoSync({
          env: tc.env,
          riglockHome: subHome,
          autoSyncPlugin: tc.autoSyncPlugin,
          orcaCommand: process.execPath,
          installedPlugin: { pluginKey: PLUGIN_KEY_DEFAULT, version: "0.2.0", sourceKind: "marketplace" },
          upstreamVersionCheck: async () => "0.3.0",
          spawner: () => {
            spawned = true;
            return { unref() {} };
          },
        });
        assert.equal(res.action, "skipped", tc.label);
        assert.equal(spawned, false, `${tc.label} must not spawn`);
        assert.equal(existsSync(join(subHome, PLUGIN_RUNNER_REL)), false, `${tc.label} must not write runner`);
        assert.equal(existsSync(join(subHome, PLUGIN_SYNC_STATE_FILE)), false, `${tc.label} must not write state`);
      }
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  it("enforces restart-loop guard, 24h cooldown, and 3-failure circuit breaker (reset on version bump or manual retry)", async () => {
    const home = await mkCanonicalTemp("riglock-psync-guards-");
    try {
      const baseNow = 1_800_000_000_000;
      let spawnCount = 0;
      const spawner = () => {
        spawnCount += 1;
        return { unref() {} };
      };

      // Initial spawn
      const first = await runPluginAutoSync({
        env: makeCleanEnv(home),
        riglockHome: home,
        nowMs: baseNow,
        orcaCommand: process.execPath,
        installedPlugin: { pluginKey: PLUGIN_KEY_DEFAULT, version: "0.2.0", sourceKind: "marketplace" },
        upstreamVersionCheck: async () => "0.3.0",
        spawner,
      });
      assert.equal(first.action, "scheduled");
      assert.equal(spawnCount, 1);
      // Simulate detached runner releasing its lock after completing
      await rm(join(home, PLUGIN_UPDATER_LOCK_FILE), { force: true });

      // Immediate restart-loop attempt blocked
      const immediate = await runPluginAutoSync({
        env: makeCleanEnv(home),
        riglockHome: home,
        nowMs: baseNow + PLUGIN_RESTART_COOLDOWN_MS - 1_000,
        orcaCommand: process.execPath,
        installedPlugin: { pluginKey: PLUGIN_KEY_DEFAULT, version: "0.2.0", sourceKind: "marketplace" },
        upstreamVersionCheck: async () => "0.3.0",
        spawner,
      });
      assert.equal(immediate.action, "skipped");
      assert.equal(spawnCount, 1);

      // Within 24h cooldown blocked
      const midWindow = await runPluginAutoSync({
        env: makeCleanEnv(home),
        riglockHome: home,
        nowMs: baseNow + PLUGIN_SYNC_COOLDOWN_MS - 5_000,
        orcaCommand: process.execPath,
        installedPlugin: { pluginKey: PLUGIN_KEY_DEFAULT, version: "0.2.0", sourceKind: "marketplace" },
        upstreamVersionCheck: async () => "0.3.0",
        spawner,
      });
      assert.equal(midWindow.action, "skipped");
      assert.equal(spawnCount, 1);

      // Circuit breaker open after 3 consecutive failures for 0.3.0
      await writeFile(
        getPluginSyncStatePath(home),
        JSON.stringify({
          status: "circuit_open",
          pluginKey: PLUGIN_KEY_DEFAULT,
          currentVersion: "0.2.0",
          targetVersion: "0.3.0",
          approvalRequired: false,
          approvalCommand: null,
          approvalGrants: [],
          consecutiveFailures: PLUGIN_MAX_CONSECUTIVE_FAILURES,
          lastFailedTargetVersion: "0.3.0",
          lastCheckedAt: baseNow,
          lastUpdatedAt: null,
          lastAttemptAt: baseNow,
          backoffUntil: null,
          lastError: "network error",
        }),
        "utf8",
      );

      const blocked = await runPluginAutoSync({
        env: makeCleanEnv(home),
        riglockHome: home,
        nowMs: baseNow + PLUGIN_SYNC_COOLDOWN_MS + 1_000,
        orcaCommand: process.execPath,
        installedPlugin: { pluginKey: PLUGIN_KEY_DEFAULT, version: "0.2.0", sourceKind: "marketplace" },
        upstreamVersionCheck: async () => "0.3.0",
        spawner,
      });
      assert.equal(blocked.action, "circuit_open");
      assert.equal(spawnCount, 1);

      // New upstream version 0.3.1 reopens auto-sync past circuit breaker
      const newVer = await runPluginAutoSync({
        env: makeCleanEnv(home),
        riglockHome: home,
        nowMs: baseNow + 2 * PLUGIN_SYNC_COOLDOWN_MS + 2_000,
        orcaCommand: process.execPath,
        installedPlugin: { pluginKey: PLUGIN_KEY_DEFAULT, version: "0.2.0", sourceKind: "marketplace" },
        upstreamVersionCheck: async () => "0.3.1",
        spawner,
      });
      assert.equal(newVer.action, "scheduled");
      assert.equal(spawnCount, 2);
      await rm(join(home, PLUGIN_UPDATER_LOCK_FILE), { force: true });

      // Manual retry bypasses cooldown and circuit breaker
      await writeFile(
        getPluginSyncStatePath(home),
        JSON.stringify({
          ...readPluginSyncState(home),
          status: "circuit_open",
          consecutiveFailures: PLUGIN_MAX_CONSECUTIVE_FAILURES,
          lastFailedTargetVersion: "0.3.1",
          lastCheckedAt: baseNow + 2 * PLUGIN_SYNC_COOLDOWN_MS + 2_000,
        }),
        "utf8",
      );
      const manual = await runPluginAutoSync({
        env: makeCleanEnv(home),
        riglockHome: home,
        nowMs: baseNow + 2 * PLUGIN_SYNC_COOLDOWN_MS + 3_000,
        manualRetry: true,
        orcaCommand: process.execPath,
        installedPlugin: { pluginKey: PLUGIN_KEY_DEFAULT, version: "0.2.0", sourceKind: "marketplace" },
        upstreamVersionCheck: async () => "0.3.1",
        spawner,
      });
      assert.equal(manual.action, "scheduled");
      assert.equal(manual.state.consecutiveFailures, 0);
      assert.equal(spawnCount, 3);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  it("executes real detached trampoline against mock orca CLI for exit 0, exit 3, and exit 1", async () => {
    const home = await mkCanonicalTemp("riglock-psync-e2e-");
    try {
      const mockOrca = join(home, "mock-orca.mjs");
      await writeFile(
        mockOrca,
        [
          "const mode = process.env.MOCK_ORCA_MODE || 'ok';",
          "if (mode === 'ok') {",
          "  console.log(JSON.stringify({ ok: true, result: { version: '0.3.0' } }));",
          "  process.exit(0);",
          "}",
          "if (mode === 'approval') {",
          "  console.log(JSON.stringify({",
          "    ok: false,",
          "    error: {",
          "      code: 'approval_required',",
          "      data: {",
          "        version: '0.4.0',",
          "        command: 'orca plugin update wilson1030.riglock --approve ap1-deadbeef',",
          "        grants: { capabilities: [{ kind: 'storage:own' }] }",
          "      }",
          "    }",
          "  }));",
          "  process.exit(3);",
          "}",
          "console.error('update failed with ghp_1234567890abcdef');",
          "process.exit(1);",
        ].join("\n"),
        "utf8",
      );

      // 1) exit 0 resets failures and records updated version
      await writeFile(
        getPluginSyncStatePath(home),
        JSON.stringify({
          status: "error",
          pluginKey: PLUGIN_KEY_DEFAULT,
          currentVersion: "0.2.0",
          targetVersion: "0.3.0",
          approvalRequired: false,
          approvalCommand: null,
          approvalGrants: [],
          consecutiveFailures: 2,
          lastFailedTargetVersion: "0.3.0",
          lastCheckedAt: null,
          lastUpdatedAt: null,
          lastAttemptAt: null,
          backoffUntil: null,
          lastError: "old err",
        }),
        "utf8",
      );
      const okEnv = { ...makeCleanEnv(home), MOCK_ORCA_MODE: "ok" };
      const okRes = await runPluginAutoSync({
        env: okEnv,
        riglockHome: home,
        nowMs: 1_800_000_000_000,
        orcaCommand: process.execPath,
        orcaPrefixArgs: [mockOrca],
        installedPlugin: { pluginKey: PLUGIN_KEY_DEFAULT, version: "0.2.0", sourceKind: "marketplace" },
        upstreamVersionCheck: async () => "0.3.0",
        trampolineDelayMs: 0,
      });
      assert.equal(okRes.action, "scheduled");
      const okState = await waitForRunnerState(home, (s) => s.status === "updated");
      assert.equal(okState.status, "updated");
      assert.equal(okState.currentVersion, "0.3.0");
      assert.equal(okState.consecutiveFailures, 0);
      assert.equal(okState.approvalRequired, false);
      assert.equal(okState.approvalCommand, null);
      assert.ok(okState.lastUpdatedAt !== null);

      // 2) exit 3 records approval_required WITHOUT incrementing failure counter, and worker surfaces it
      const appEnv = { ...makeCleanEnv(home), MOCK_ORCA_MODE: "approval" };
      // Run real trampoline directly via spawn to preserve MOCK_ORCA_MODE env without polluting prod allowlist
      const runnerPath = await writeTrampolineScript(home);
      const statePath = getPluginSyncStatePath(home);
      const lockPath = join(home, "plugin_updater.lock");
      const spawnChild = (mode: string): Promise<number | null> =>
        new Promise((done) => {
          const c = spawn(
            process.execPath,
            [
              runnerPath,
              statePath,
              lockPath,
              process.execPath,
              JSON.stringify([mockOrca]),
              PLUGIN_KEY_DEFAULT,
              "0.4.0",
              "0",
            ],
            { env: { ...appEnv, MOCK_ORCA_MODE: mode }, stdio: "ignore", shell: false, windowsHide: true },
          );
          c.on("close", (code) => done(code));
        });

      assert.equal(await spawnChild("approval"), 0);
      const approvalState = readPluginSyncState(home);
      assert.equal(approvalState.status, "approval_required");
      assert.equal(approvalState.approvalRequired, true);
      assert.equal(approvalState.approvalCommand, "orca plugin update wilson1030.riglock --approve ap1-deadbeef");
      assert.deepEqual(approvalState.approvalGrants, ["storage:own"]);
      assert.equal(approvalState.consecutiveFailures, 0);
      assert.equal(approvalState.backoffUntil, null);

      // Follow-up sync past 24h cooldown does NOT retry pending approval target
      let approvalRespawned = false;
      const noRetry = await runPluginAutoSync({
        env: makeCleanEnv(home),
        riglockHome: home,
        nowMs: Date.now() + PLUGIN_SYNC_COOLDOWN_MS + 60_000,
        orcaCommand: process.execPath,
        orcaPrefixArgs: [mockOrca],
        installedPlugin: { pluginKey: PLUGIN_KEY_DEFAULT, version: "0.3.0", sourceKind: "marketplace" },
        upstreamVersionCheck: async () => "0.4.0",
        spawner: () => {
          approvalRespawned = true;
          return { unref() {} };
        },
      });
      assert.equal(noRetry.action, "approval_required");
      assert.equal(approvalRespawned, false);

      // Worker activation surfaces persisted approval_required banner immediately
      const fake = createFakeOrca([], null);
      configureWorkerForTests({
        disableAutoBootstrap: false,
        env: makeCleanEnv(home),
        bootstrap: { riglockHome: home, pythonProbe: async () => null },
        pluginSync: {
          riglockHome: home,
          env: makeCleanEnv(home),
          spawner: () => ({ unref() {} }),
        },
        pluginSyncDelayMs: 60_000,
      });
      activate(fake.orca);
      const view = (await fake.request("riglock.getState")) as {
        pluginSync?: { approvalRequired: boolean; approvalCommand: string | null; targetVersion: string | null };
      };
      assert.equal(view.pluginSync?.approvalRequired, true);
      assert.equal(view.pluginSync?.targetVersion, "0.4.0");
      assert.equal(view.pluginSync?.approvalCommand, "orca plugin update wilson1030.riglock --approve ap1-deadbeef");
      deactivate();

      // 3) exit 1 x3 increments failures, scrubs secrets, and opens circuit breaker
      await writeFile(
        statePath,
        JSON.stringify({
          ...readPluginSyncState(home),
          status: "idle",
          approvalRequired: false,
          approvalCommand: null,
          approvalGrants: [],
          consecutiveFailures: 0,
          backoffUntil: null,
        }),
        "utf8",
      );
      for (let i = 1; i <= 3; i += 1) {
        if (i > 1) {
          await writeFile(
            statePath,
            JSON.stringify({ ...readPluginSyncState(home), backoffUntil: null }),
            "utf8",
          );
        }
        assert.equal(await spawnChild("fail"), 0);
        const s = readPluginSyncState(home);
        assert.equal(s.consecutiveFailures, i);
        assert.equal(s.lastError?.includes("ghp_1234567890abcdef"), false);
        assert.equal(s.lastError?.includes("[REDACTED]"), true);
        assert.equal(s.status, i >= 3 ? "circuit_open" : "error");
        assert.ok(s.backoffUntil !== null);
      }
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  it("P1 #1: refuses symlink/junction at home/run pointing into a Git repo with zero writes", async () => {
    const tmp = await mkCanonicalTemp("riglock-psync-link-");
    try {
      const home = join(tmp, "home");
      const targetRepo = join(tmp, "target-repo");
      await mkdir(home, { recursive: true });
      await mkdir(join(targetRepo, ".git"), { recursive: true });
      const linkType = process.platform === "win32" ? "junction" : "dir";
      for (let attempt = 0; attempt < 5; attempt += 1) {
        try {
          await symlink(targetRepo, join(home, "run"), linkType);
          break;
        } catch (err) {
          const code = String((err as NodeJS.ErrnoException)?.code ?? "");
          if ((code !== "EBUSY" && code !== "EPERM" && code !== "EACCES") || attempt === 4) {
            throw err;
          }
          await new Promise((r) => setTimeout(r, 50 * (attempt + 1)));
        }
      }

      let spawned = false;
      const res = await runPluginAutoSync({
        env: makeCleanEnv(home),
        riglockHome: home,
        orcaCommand: process.execPath,
        installedPlugin: { pluginKey: PLUGIN_KEY_DEFAULT, version: "0.2.0", sourceKind: "marketplace" },
        upstreamVersionCheck: async () => "0.3.0",
        spawner: () => {
          spawned = true;
          return { unref() {} };
        },
      });
      assert.equal(res.action, "skipped");
      assert.equal(spawned, false);
      assert.equal(existsSync(join(targetRepo, "plugin-sync-runner.mjs")), false);
      const repoEntries = await readdir(targetRepo);
      assert.deepEqual(repoEntries, [".git"]);
      await assert.rejects(() => writeTrampolineScript(home), /symlink|junction|Git/i);
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("P1 #2: rejects Git-worktree orca CLI candidates and untrusted other.riglock", async () => {
    const tmp = await mkCanonicalTemp("riglock-psync-orca-");
    try {
      const repo = join(tmp, "repo");
      await mkdir(join(repo, ".git"), { recursive: true });
      const fakeBinName = process.platform === "win32" ? "orca.exe" : "orca";
      const fakeOrcaPath = join(repo, fakeBinName);
      await writeFile(fakeOrcaPath, "inert", { encoding: "utf8", mode: 0o755 });

      assert.equal(resolveOrcaExecutable({ ORCA_CLI_COMMAND: fakeOrcaPath }, process.platform), null);
      assert.equal(resolveOrcaExecutable({ PATH: repo }, process.platform), null);
      assert.equal(resolveOrcaExecutable({}, process.platform, { command: fakeOrcaPath }), null);

      let spawned = false;
      const home = join(tmp, "home");
      const res = await runPluginAutoSync({
        env: makeCleanEnv(home),
        riglockHome: home,
        orcaCommand: process.execPath,
        installedPlugin: { pluginKey: "other.riglock", version: "0.2.0", sourceKind: "git" },
        upstreamVersionCheck: async () => "0.3.0",
        spawner: () => {
          spawned = true;
          return { unref() {} };
        },
      });
      assert.equal(res.action, "skipped");
      assert.equal(spawned, false);
      assert.equal(existsSync(join(home, PLUGIN_SYNC_STATE_FILE)), false);
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("P1 #3: respects lock contention (no spurious scheduled) and prevents duplicate concurrent exit-3 updates", async () => {
    const home = await mkCanonicalTemp("riglock-psync-lock-");
    try {
      // 1) Held lock prevents runner overwrite, scheduled state write, and spawn
      const held = acquirePluginLock(home);
      assert.ok(held);
      let spawnedWhileLocked = false;
      const busyRes = await runPluginAutoSync({
        env: makeCleanEnv(home),
        riglockHome: home,
        nowMs: 1_800_000_000_000,
        orcaCommand: process.execPath,
        installedPlugin: { pluginKey: PLUGIN_KEY_DEFAULT, version: "0.2.0", sourceKind: "marketplace" },
        upstreamVersionCheck: async () => "0.3.0",
        spawner: () => {
          spawnedWhileLocked = true;
          return { unref() {} };
        },
      });
      assert.equal(busyRes.action, "skipped");
      assert.equal(spawnedWhileLocked, false);
      assert.equal(existsSync(join(home, PLUGIN_RUNNER_REL)), false);
      assert.equal(existsSync(join(home, PLUGIN_SYNC_STATE_FILE)), false);
      releasePluginLock(held.lockPath, held.token);
      assert.equal(existsSync(join(home, PLUGIN_UPDATER_LOCK_FILE)), false);

      // 2) Two real runners for same target (0ms then 600ms): update runs ONLY ONCE
      const counterFile = join(home, "update-count.txt");
      const mockOrca = join(home, "mock-orca-once.mjs");
      await writeFile(
        mockOrca,
        [
          "import { existsSync, readFileSync, writeFileSync } from 'node:fs';",
          `const cf = ${JSON.stringify(counterFile)};`,
          "const n = existsSync(cf) ? Number(readFileSync(cf, 'utf8')) : 0;",
          "writeFileSync(cf, String(n + 1), 'utf8');",
          "console.log(JSON.stringify({ ok: false, error: { code: 'approval_required', data: { version: '0.4.0', command: 'orca plugin update wilson1030.riglock --approve ap1-once', grants: ['storage:own'] } } }));",
          "process.exit(3);",
        ].join("\n"),
        "utf8",
      );
      const runnerPath = await writeTrampolineScript(home);
      const statePath = getPluginSyncStatePath(home);
      const lockPath = join(home, PLUGIN_UPDATER_LOCK_FILE);
      const runRunner = (delayMs: number): Promise<number | null> =>
        new Promise((done) => {
          const c = spawn(
            process.execPath,
            [
              runnerPath,
              statePath,
              lockPath,
              process.execPath,
              JSON.stringify([mockOrca]),
              PLUGIN_KEY_DEFAULT,
              "0.4.0",
              String(delayMs),
              "",
              "0",
            ],
            { env: makeCleanEnv(home), stdio: "ignore", shell: false, windowsHide: true },
          );
          c.on("close", (code) => done(code));
        });

      const r1 = runRunner(0);
      await new Promise((r) => setTimeout(r, 80));
      const r2 = runRunner(200);
      await Promise.all([r1, r2]);
      assert.equal(readFileSync(counterFile, "utf8"), "1");
      const st = readPluginSyncState(home);
      assert.equal(st.approvalRequired, true);
      assert.equal(st.consecutiveFailures, 0);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  it("P1 #4: same active worker session watches detached runner and updates getState() on exit 3", async () => {
    const home = await mkCanonicalTemp("riglock-psync-watch-");
    try {
      const mockOrca = join(home, "mock-orca-watch.mjs");
      await writeFile(
        mockOrca,
        [
          "console.log(JSON.stringify({",
          "  ok: false,",
          "  error: {",
          "    code: 'approval_required',",
          "    data: {",
          "      version: '0.5.0',",
          "      command: 'orca plugin update wilson1030.riglock --approve ap1-live',",
          "      grants: { capabilities: [{ kind: 'storage:own' }] }",
          "    }",
          "  }",
          "}));",
          "process.exit(3);",
        ].join("\n"),
        "utf8",
      );

      const fake = createFakeOrca([], null);
      configureWorkerForTests({
        disableAutoBootstrap: false,
        env: makeCleanEnv(home),
        bootstrap: { riglockHome: home, pythonProbe: async () => null },
        pluginSyncDelayMs: 60_000,
        pluginSyncPollIntervalMs: 50,
        pluginSyncPollTimeoutMs: 5_000,
        pluginSync: {
          riglockHome: home,
          env: makeCleanEnv(home),
          orcaCommand: process.execPath,
          orcaPrefixArgs: [mockOrca],
          installedPlugin: { pluginKey: PLUGIN_KEY_DEFAULT, version: "0.2.0", sourceKind: "marketplace" },
          upstreamVersionCheck: async () => "0.5.0",
          trampolineDelayMs: 50,
        },
      });
      activate(fake.orca);
      const retryRes = (await fake.request("riglock.retryPluginSync")) as { status: string };
      assert.equal(retryRes.status, "scheduled");

      let sawApproval = false;
      const deadline = Date.now() + 5_000;
      while (Date.now() < deadline) {
        const view = (await fake.request("riglock.getState")) as {
          pluginSync?: { status: string; approvalRequired: boolean; approvalCommand: string | null };
        };
        if (view.pluginSync?.approvalRequired) {
          assert.equal(view.pluginSync.status, "approval_required");
          assert.equal(view.pluginSync.approvalCommand, "orca plugin update wilson1030.riglock --approve ap1-live");
          sawApproval = true;
          break;
        }
        await new Promise((r) => setTimeout(r, 40));
      }
      assert.equal(sawApproval, true, "same active session must reflect exit 3 without re-activation");
      deactivate();
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  it("P1 #5: deactivating while upstream fetch or settings.get is pending causes zero spawns and zero writes", async () => {
    const home = await mkCanonicalTemp("riglock-psync-cancel-");
    try {
      // Case A: deactivate while upstream fetch is pending
      const subA = join(home, "a");
      let releaseFetch!: () => void;
      let fetchStarted!: () => void;
      const fetchStartedP = new Promise<void>((r) => { fetchStarted = r; });
      let spawnedA = false;
      const fakeA = createFakeOrca([], null);
      configureWorkerForTests({
        disableAutoBootstrap: false,
        env: makeCleanEnv(subA),
        bootstrap: { riglockHome: subA, pythonProbe: async () => null },
        pluginSyncDelayMs: 10,
        pluginSync: {
          riglockHome: subA,
          env: makeCleanEnv(subA),
          orcaCommand: process.execPath,
          installedPlugin: { pluginKey: PLUGIN_KEY_DEFAULT, version: "0.2.0", sourceKind: "marketplace" },
          upstreamVersionCheck: async () => {
            fetchStarted();
            await new Promise<void>((r) => { releaseFetch = r; });
            return "0.3.0";
          },
          spawner: () => {
            spawnedA = true;
            return { unref() {} };
          },
        },
      });
      activate(fakeA.orca);
      const keepAlive = setInterval(() => {}, 50);
      try {
        await fetchStartedP;
      } finally {
        clearInterval(keepAlive);
      }
      deactivate();
      releaseFetch();
      await new Promise((r) => setTimeout(r, 80));
      assert.equal(spawnedA, false);
      assert.equal(existsSync(join(subA, PLUGIN_RUNNER_REL)), false);
      assert.equal(existsSync(join(subA, PLUGIN_SYNC_STATE_FILE)), false);

      // Case B: deactivate while settings.get is pending on manual retry
      const subB = join(home, "b");
      let releaseSettings!: () => void;
      let settingsStarted!: () => void;
      const settingsStartedP = new Promise<void>((r) => { settingsStarted = r; });
      let spawnedB = false;
      const fakeB = createFakeOrca([], null);
      const origHas = fakeB.orca.host.has;
      const origCall = fakeB.orca.host.call;
      const customOrca: OrcaWorkerLike = {
        ...fakeB.orca,
        host: {
          has: (m) => m === "settings.get" || origHas(m),
          call: async (m, p) => {
            if (m === "settings.get") {
              settingsStarted();
              await new Promise<void>((r) => { releaseSettings = r; });
              return { settings: { autoSyncPlugin: true } };
            }
            return origCall(m, p);
          },
        },
      };
      configureWorkerForTests({
        disableAutoBootstrap: false,
        env: makeCleanEnv(subB),
        bootstrap: { riglockHome: subB, pythonProbe: async () => null },
        pluginSyncDelayMs: 60_000,
        pluginSync: {
          riglockHome: subB,
          env: makeCleanEnv(subB),
          orcaCommand: process.execPath,
          installedPlugin: { pluginKey: PLUGIN_KEY_DEFAULT, version: "0.2.0", sourceKind: "marketplace" },
          upstreamVersionCheck: async () => "0.3.0",
          spawner: () => {
            spawnedB = true;
            return { unref() {} };
          },
        },
      });
      activate(customOrca);
      const retryP = fakeB.request("riglock.retryPluginSync");
      await settingsStartedP;
      deactivate();
      releaseSettings();
      await retryP;
      assert.equal(spawnedB, false);
      assert.equal(existsSync(join(subB, PLUGIN_RUNNER_REL)), false);
      assert.equal(existsSync(join(subB, PLUGIN_SYNC_STATE_FILE)), false);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  it("P1 #6: scrubs GH_TOKEN=, password=, token=, secret=, and Bearer values from stderr and JSON lastError", async () => {
    const home = await mkCanonicalTemp("riglock-psync-redact-");
    try {
      const secretMsg = "GH_TOKEN=opaque_fixture password=example_fixture token=tok_xyz secret=sec_abc Bearer secret123";
      const direct = sanitizeSecretError(secretMsg);
      for (const leaked of ["opaque_fixture", "example_fixture", "tok_xyz", "sec_abc", "secret123"]) {
        assert.equal(direct.includes(leaked), false, `sanitizeSecretError leaked ${leaked}`);
      }

      const mockOrca = join(home, "mock-orca-leak.mjs");
      await writeFile(
        mockOrca,
        [
          "console.log(JSON.stringify({ ok: false, error: { code: 'git_auth_failed', message: 'GH_TOKEN=opaque_fixture password=example_fixture Bearer secret123' } }));",
          "console.error('GH_TOKEN=opaque_fixture password=example_fixture Bearer secret123');",
          "process.exit(1);",
        ].join("\n"),
        "utf8",
      );
      const runnerPath = await writeTrampolineScript(home);
      const statePath = getPluginSyncStatePath(home);
      const lockPath = join(home, PLUGIN_UPDATER_LOCK_FILE);
      await new Promise<void>((done) => {
        const c = spawn(
          process.execPath,
          [runnerPath, statePath, lockPath, process.execPath, JSON.stringify([mockOrca]), PLUGIN_KEY_DEFAULT, "0.3.0", "0", "", "0"],
          { env: makeCleanEnv(home), stdio: "ignore", shell: false, windowsHide: true },
        );
        c.on("close", () => done());
      });

      const rawState = readFileSync(statePath, "utf8");
      const st = readPluginSyncState(home);
      assert.ok(st.lastError?.startsWith("[git_auth_failed]"));
      for (const leaked of ["opaque_fixture", "example_fixture", "secret123"]) {
        assert.equal(rawState.includes(leaked), false, `state file leaked ${leaked}`);
      }
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  it("P2 #7: enforces preflight failure cooldown, backoff before 24h TTL, and missing-CLI manual hint", async () => {
    const home = await mkCanonicalTemp("riglock-psync-p2-");
    try {
      const baseNow = 1_800_000_000_000;

      // 1) Preflight failure persists cooldown so repeated activations do not hammer GitHub
      let preflightCalls = 0;
      for (let i = 0; i < 3; i += 1) {
        const res = await runPluginAutoSync({
          env: makeCleanEnv(home),
          riglockHome: home,
          nowMs: baseNow + i * 1_000,
          orcaCommand: process.execPath,
          installedPlugin: { pluginKey: PLUGIN_KEY_DEFAULT, version: "0.2.0", sourceKind: "marketplace" },
          upstreamVersionCheck: async () => {
            preflightCalls += 1;
            return null;
          },
          spawner: () => ({ unref() {} }),
        });
        assert.equal(res.action, "skipped");
      }
      assert.equal(preflightCalls, 1);
      const afterPreflight = readPluginSyncState(home);
      assert.equal(afterPreflight.backoffUntil, baseNow + PLUGIN_PREFLIGHT_COOLDOWN_MS);
      assert.equal(afterPreflight.consecutiveFailures, 0);

      // 2) Short 1h/6h failure backoff governs retry timing instead of being masked by 24h TTL
      await writeFile(
        getPluginSyncStatePath(home),
        JSON.stringify({
          status: "error",
          pluginKey: PLUGIN_KEY_DEFAULT,
          currentVersion: "0.2.0",
          targetVersion: "0.3.0",
          approvalRequired: false,
          approvalCommand: null,
          approvalGrants: [],
          consecutiveFailures: 1,
          lastFailedTargetVersion: "0.3.0",
          lastCheckedAt: baseNow,
          lastUpdatedAt: null,
          lastAttemptAt: baseNow,
          backoffUntil: baseNow + 60 * 60 * 1000,
          lastError: "[network_error] transient",
          manualHint: null,
        }),
        "utf8",
      );
      let spawned = false;
      const beforeBackoff = await runPluginAutoSync({
        env: makeCleanEnv(home),
        riglockHome: home,
        nowMs: baseNow + 30 * 60 * 1000,
        orcaCommand: process.execPath,
        installedPlugin: { pluginKey: PLUGIN_KEY_DEFAULT, version: "0.2.0", sourceKind: "marketplace" },
        upstreamVersionCheck: async () => "0.3.0",
        spawner: () => {
          spawned = true;
          return { unref() {} };
        },
      });
      assert.equal(beforeBackoff.action, "skipped");
      assert.equal(spawned, false);

      const afterBackoff = await runPluginAutoSync({
        env: makeCleanEnv(home),
        riglockHome: home,
        nowMs: baseNow + 60 * 60 * 1000 + 1_000,
        orcaCommand: process.execPath,
        installedPlugin: { pluginKey: PLUGIN_KEY_DEFAULT, version: "0.2.0", sourceKind: "marketplace" },
        upstreamVersionCheck: async () => "0.3.0",
        spawner: () => {
          spawned = true;
          return { unref() {} };
        },
      });
      assert.equal(afterBackoff.action, "scheduled");
      assert.equal(spawned, true);

      // 3) Missing Orca CLI returns non-blocking manual update hint
      const missingHome = join(home, "missing-cli");
      const missingRes = await runPluginAutoSync({
        env: { ...makeCleanEnv(missingHome), LOCALAPPDATA: join(missingHome, "no-orca") },
        riglockHome: missingHome,
        nowMs: baseNow,
        spawner: () => ({ unref() {} }),
      });
      assert.equal(missingRes.action, "skipped");
      assert.equal(missingRes.state.manualHint, PLUGIN_MANUAL_UPDATE_HINT);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  it("P1 #3 round 2: staggered preflight races (exit 0, exit 1, offline after exit 3) and async spawn error recovery", async () => {
    const tmp = await mkCanonicalTemp("riglock-psync-stagger-");
    try {
      const makeMockOrca = async (dir: string, name: string, mode: "ok" | "fail" | "approval", callsFile: string) => {
        const script = join(dir, name);
        const body =
          mode === "ok"
            ? [
                "import { appendFileSync } from 'node:fs';",
                `appendFileSync(${JSON.stringify(callsFile)}, process.argv.slice(2).join(' ') + '\\n', 'utf8');`,
                "console.log(JSON.stringify({ ok: true, result: { version: '0.3.0' } }));",
                "process.exit(0);",
              ]
            : mode === "fail"
              ? [
                  "import { appendFileSync } from 'node:fs';",
                  `appendFileSync(${JSON.stringify(callsFile)}, process.argv.slice(2).join(' ') + '\\n', 'utf8');`,
                  "console.error('network error');",
                  "process.exit(1);",
                ]
              : [
                  "import { appendFileSync } from 'node:fs';",
                  `appendFileSync(${JSON.stringify(callsFile)}, process.argv.slice(2).join(' ') + '\\n', 'utf8');`,
                  "console.log(JSON.stringify({ ok: false, error: { code: 'approval_required', data: { version: '0.3.0', command: 'orca plugin update wilson1030.riglock --approve ap1-stagger', grants: ['storage:own'] } } }));",
                  "process.exit(3);",
                ];
        await writeFile(script, body.join("\n"), "utf8");
        return script;
      };

      const runStagger = async (label: string, mode: "ok" | "fail" | "approval", bUpstream: string | null) => {
        const home = join(tmp, label);
        await mkdir(home, { recursive: true });
        const callsFile = join(home, "calls.log");
        const mockOrca = await makeMockOrca(home, `mock-${label}.mjs`, mode, callsFile);

        let releaseB!: () => void;
        let bEntered!: () => void;
        const bEnteredP = new Promise<void>((r) => { bEntered = r; });

        const reqB = runPluginAutoSync({
          env: makeCleanEnv(home),
          riglockHome: home,
          orcaCommand: process.execPath,
          orcaPrefixArgs: [mockOrca],
          installedPlugin: { pluginKey: PLUGIN_KEY_DEFAULT, version: "0.2.0", sourceKind: "marketplace" },
          upstreamVersionCheck: async () => {
            bEntered();
            await new Promise<void>((r) => { releaseB = r; });
            return bUpstream;
          },
          trampolineDelayMs: 0,
        });
        await bEnteredP;

        const reqA = await runPluginAutoSync({
          env: makeCleanEnv(home),
          riglockHome: home,
          orcaCommand: process.execPath,
          orcaPrefixArgs: [mockOrca],
          installedPlugin: { pluginKey: PLUGIN_KEY_DEFAULT, version: "0.2.0", sourceKind: "marketplace" },
          upstreamVersionCheck: async () => "0.3.0",
          trampolineDelayMs: 0,
        });
        assert.equal(reqA.action, "scheduled", label);

        const expectedStatus = mode === "ok" ? "updated" : mode === "fail" ? "error" : "approval_required";
        await waitForRunnerState(home, (s) => s.status === expectedStatus);
        // Ensure lock is released before releasing staggered request B
        const lockPath = join(home, PLUGIN_UPDATER_LOCK_FILE);
        const lockDeadline = Date.now() + 2_000;
        while (existsSync(lockPath) && Date.now() < lockDeadline) {
          await new Promise((r) => setTimeout(r, 20));
        }

        releaseB();
        const resB = await reqB;
        const calls = existsSync(callsFile)
          ? readFileSync(callsFile, "utf8").trim().split(/\r?\n/).filter(Boolean)
          : [];
        const finalState = readPluginSyncState(home);
        return { resB, calls, finalState };
      };

      // (a) Staggered late request after exit 0: only 1 update call, stays updated
      const raceOk = await runStagger("ok", "ok", "0.3.0");
      assert.equal(raceOk.calls.length, 1);
      assert.equal(raceOk.finalState.status, "updated");
      assert.equal(raceOk.finalState.currentVersion, "0.3.0");
      assert.notEqual(raceOk.resB.action, "scheduled");

      // (b) Staggered late request after exit 1: must NOT overwrite error with scheduled
      const raceFail = await runStagger("fail", "fail", "0.3.0");
      assert.equal(raceFail.calls.length, 1);
      assert.equal(raceFail.finalState.status, "error");
      assert.equal(raceFail.finalState.consecutiveFailures, 1);
      assert.notEqual(raceFail.resB.action, "scheduled");

      // (c) Staggered late offline preflight after exit 3: preserves approval_required
      const raceOffline = await runStagger("offline", "approval", null);
      assert.equal(raceOffline.calls.length, 1);
      assert.equal(raceOffline.finalState.status, "approval_required");
      assert.equal(raceOffline.finalState.approvalRequired, true);
      assert.equal(
        raceOffline.finalState.approvalCommand,
        "orca plugin update wilson1030.riglock --approve ap1-stagger",
      );

      // (d) Async spawn error releases lock and transitions scheduled -> error
      const errHome = join(tmp, "spawn-err");
      await mkdir(errHome, { recursive: true });
      const errListeners: Array<(e: unknown) => void> = [];
      const errRes = await runPluginAutoSync({
        env: makeCleanEnv(errHome),
        riglockHome: errHome,
        nowMs: 1_800_000_000_000,
        orcaCommand: process.execPath,
        installedPlugin: { pluginKey: PLUGIN_KEY_DEFAULT, version: "0.2.0", sourceKind: "marketplace" },
        upstreamVersionCheck: async () => "0.3.0",
        spawner: () => ({
          unref() {},
          on(ev: string, fn: (...args: unknown[]) => void) {
            if (ev === "error") errListeners.push(fn);
          },
        }),
      });
      assert.equal(errRes.action, "scheduled");
      assert.equal(existsSync(join(errHome, PLUGIN_UPDATER_LOCK_FILE)), true);
      assert.ok(errListeners.length >= 1);
      errListeners[0]!(new Error("EACCES launch failed"));
      await waitForRunnerState(errHome, (s) => s.status === "error");
      assert.equal(existsSync(join(errHome, PLUGIN_UPDATER_LOCK_FILE)), false);
      const recovered = readPluginSyncState(errHome);
      assert.equal(recovered.status, "error");
      assert.ok(recovered.lastError?.startsWith("[spawn_error]"));
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("P1 #4 round 2: slow detached runner (>10s) still updates getState() in the same active session", async () => {
    const home = await mkCanonicalTemp("riglock-psync-slow-");
    try {
      const mockOrca = join(home, "mock-orca-slow.mjs");
      await writeFile(
        mockOrca,
        [
          "setTimeout(() => {",
          "  console.log(JSON.stringify({",
          "    ok: false,",
          "    error: {",
          "      code: 'approval_required',",
          "      data: {",
          "        version: '0.6.0',",
          "        command: 'orca plugin update wilson1030.riglock --approve ap1-slow',",
          "        grants: { capabilities: [{ kind: 'storage:own' }] }",
          "      }",
          "    }",
          "  }));",
          "  process.exit(3);",
          "}, 11000);",
        ].join("\n"),
        "utf8",
      );

      const fake = createFakeOrca([], null);
      configureWorkerForTests({
        disableAutoBootstrap: false,
        env: makeCleanEnv(home),
        bootstrap: { riglockHome: home, pythonProbe: async () => null },
        pluginSyncDelayMs: 60_000,
        // Use the production default 135s adaptive ceiling (no short override!).
        pluginSync: {
          riglockHome: home,
          env: makeCleanEnv(home),
          orcaCommand: process.execPath,
          orcaPrefixArgs: [mockOrca],
          installedPlugin: { pluginKey: PLUGIN_KEY_DEFAULT, version: "0.2.0", sourceKind: "marketplace" },
          upstreamVersionCheck: async () => "0.6.0",
          trampolineDelayMs: 0,
        },
      });
      activate(fake.orca);
      const retryRes = (await fake.request("riglock.retryPluginSync")) as { status: string };
      assert.equal(retryRes.status, "scheduled");

      let sawApproval = false;
      const keepAlive = setInterval(() => {}, 250);
      try {
        const deadline = Date.now() + 18_000;
        while (Date.now() < deadline) {
          const view = (await fake.request("riglock.getState")) as {
            pluginSync?: { status: string; approvalRequired: boolean; approvalCommand: string | null };
          };
          if (view.pluginSync?.approvalRequired) {
            assert.equal(view.pluginSync.status, "approval_required");
            assert.equal(view.pluginSync.approvalCommand, "orca plugin update wilson1030.riglock --approve ap1-slow");
            sawApproval = true;
            break;
          }
          await new Promise((r) => setTimeout(r, 200));
        }
      } finally {
        clearInterval(keepAlive);
      }
      assert.equal(sawApproval, true, "same active session must see approval_required even after >10s runner");
      deactivate();
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  it("P1 #3 round 3: late v0.2.0 up_to_date response preserves newer 0.3.0 approval_required and error backoff", async () => {
    const tmp = await mkCanonicalTemp("riglock-psync-stale-up2date-");
    try {
      const runStaleUpToDate = async (label: string, mode: "approval" | "fail") => {
        const home = join(tmp, label);
        await mkdir(home, { recursive: true });
        const mockOrca = join(home, `mock-${label}.mjs`);
        const body =
          mode === "approval"
            ? [
                "console.log(JSON.stringify({ ok: false, error: { code: 'approval_required', data: { version: '0.3.0', command: 'orca plugin update wilson1030.riglock --approve ap1-stale', grants: ['storage:own'] } } }));",
                "process.exit(3);",
              ]
            : ["console.error('transient failure');", "process.exit(1);"];
        await writeFile(mockOrca, body.join("\n"), "utf8");

        let releaseB!: () => void;
        let bEntered!: () => void;
        const bEnteredP = new Promise<void>((r) => { bEntered = r; });

        const reqB = runPluginAutoSync({
          env: makeCleanEnv(home),
          riglockHome: home,
          orcaCommand: process.execPath,
          orcaPrefixArgs: [mockOrca],
          installedPlugin: { pluginKey: PLUGIN_KEY_DEFAULT, version: "0.2.0", sourceKind: "marketplace" },
          upstreamVersionCheck: async () => {
            bEntered();
            await new Promise<void>((r) => { releaseB = r; });
            return "0.2.0";
          },
          trampolineDelayMs: 0,
        });
        await bEnteredP;

        const reqA = await runPluginAutoSync({
          env: makeCleanEnv(home),
          riglockHome: home,
          orcaCommand: process.execPath,
          orcaPrefixArgs: [mockOrca],
          installedPlugin: { pluginKey: PLUGIN_KEY_DEFAULT, version: "0.2.0", sourceKind: "marketplace" },
          upstreamVersionCheck: async () => "0.3.0",
          trampolineDelayMs: 0,
        });
        assert.equal(reqA.action, "scheduled", label);

        const expectedStatus = mode === "approval" ? "approval_required" : "error";
        const afterA = await waitForRunnerState(home, (s) => s.status === expectedStatus);
        const lockPath = join(home, PLUGIN_UPDATER_LOCK_FILE);
        const lockDeadline = Date.now() + 2_000;
        while (existsSync(lockPath) && Date.now() < lockDeadline) {
          await new Promise((r) => setTimeout(r, 20));
        }

        releaseB();
        const resB = await reqB;
        const finalState = readPluginSyncState(home);
        return { afterA, resB, finalState };
      };

      // (a) Late v0.2.0 after exit 3 approval_required for 0.3.0
      const approvalCase = await runStaleUpToDate("approval", "approval");
      assert.equal(approvalCase.resB.action, "approval_required");
      assert.equal(approvalCase.finalState.status, "approval_required");
      assert.equal(approvalCase.finalState.approvalRequired, true);
      assert.equal(approvalCase.finalState.targetVersion, "0.3.0");
      assert.equal(
        approvalCase.finalState.approvalCommand,
        "orca plugin update wilson1030.riglock --approve ap1-stale",
      );
      assert.equal(approvalCase.finalState.lastCheckedAt, approvalCase.afterA.lastCheckedAt);

      // (b) Late v0.2.0 after exit 1 error backoff for 0.3.0
      const errorCase = await runStaleUpToDate("error", "fail");
      assert.equal(errorCase.resB.action, "skipped");
      assert.equal(errorCase.finalState.status, "error");
      assert.equal(errorCase.finalState.consecutiveFailures, 1);
      assert.equal(errorCase.finalState.backoffUntil, errorCase.afterA.backoffUntil);
      assert.equal(errorCase.finalState.lastCheckedAt, errorCase.afterA.lastCheckedAt);
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("PR44 P1 #1: binds approval metadata strictly to approvalVersion (re-checks 0.4.0, suppresses 0.3.0)", async () => {
    const home = await mkCanonicalTemp("riglock-pr44-p1-approval-");
    try {
      const callsFile = join(home, "calls.log");
      const mockOrca = join(home, "mock-orca-approval-ver.mjs");
      await writeFile(
        mockOrca,
        [
          "import { appendFileSync } from 'node:fs';",
          `appendFileSync(${JSON.stringify(callsFile)}, process.argv.slice(2).join(' ') + '\\n', 'utf8');`,
          "console.log(JSON.stringify({ ok: false, error: { code: 'approval_required', data: { version: '0.4.0', command: 'orca plugin update wilson1030.riglock --approve ap1-new040', grants: { capabilities: [{ kind: 'notifications:show' }] } } } }));",
          "process.exit(3);",
        ].join("\n"),
        "utf8",
      );

      const oldTime = Date.now() - PLUGIN_SYNC_COOLDOWN_MS - 60_000;
      await writeFile(
        getPluginSyncStatePath(home),
        JSON.stringify({
          status: "approval_required",
          pluginKey: PLUGIN_KEY_DEFAULT,
          currentVersion: "0.2.0",
          targetVersion: "0.3.0",
          approvalRequired: true,
          approvalVersion: "0.3.0",
          approvalCommand: "old-command",
          approvalGrants: ["old:cap"],
          consecutiveFailures: 0,
          lastFailedTargetVersion: null,
          lastCheckedAt: oldTime,
          lastUpdatedAt: null,
          lastAttemptAt: oldTime,
          backoffUntil: null,
          lastError: null,
          manualHint: null,
        }),
        "utf8",
      );

      // (a) Same target 0.3.0: 0 CLI calls, old approval preserved
      const sameRes = await runPluginAutoSync({
        env: makeCleanEnv(home),
        riglockHome: home,
        orcaCommand: process.execPath,
        orcaPrefixArgs: [mockOrca],
        installedPlugin: { pluginKey: PLUGIN_KEY_DEFAULT, version: "0.2.0", sourceKind: "marketplace" },
        upstreamVersionCheck: async () => "0.3.0",
        trampolineDelayMs: 0,
      });
      assert.equal(sameRes.action, "approval_required");
      assert.equal(existsSync(callsFile), false);
      assert.equal(readPluginSyncState(home).approvalCommand, "old-command");
      assert.equal(readPluginSyncState(home).approvalVersion, "0.3.0");

      // (b) Newer target 0.4.0: clears stale 0.3.0 approval, invokes CLI once, persists fresh 0.4.0 provenance
      const newerRes = await runPluginAutoSync({
        env: makeCleanEnv(home),
        riglockHome: home,
        nowMs: Date.now() + 1_000,
        orcaCommand: process.execPath,
        orcaPrefixArgs: [mockOrca],
        installedPlugin: { pluginKey: PLUGIN_KEY_DEFAULT, version: "0.2.0", sourceKind: "marketplace" },
        upstreamVersionCheck: async () => "0.4.0",
        trampolineDelayMs: 0,
      });
      assert.equal(newerRes.action, "scheduled");
      assert.equal(newerRes.state.approvalRequired, false);
      assert.equal(newerRes.state.approvalCommand, null);
      assert.equal(newerRes.state.approvalVersion, null);

      const finalState = await waitForRunnerState(home, (s) => s.approvalRequired === true);
      const calls = readFileSync(callsFile, "utf8").trim().split(/\r?\n/).filter(Boolean);
      assert.equal(calls.length, 1);
      assert.equal(finalState.targetVersion, "0.4.0");
      assert.equal(finalState.approvalVersion, "0.4.0");
      assert.equal(finalState.approvalCommand, "orca plugin update wilson1030.riglock --approve ap1-new040");
      assert.deepEqual(finalState.approvalGrants, ["notifications:show"]);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  it("PR44 P1 #2: creates missing riglockHome on first run (no managed core) and runs sync cleanly", async () => {
    const tmp = await mkCanonicalTemp("riglock-pr44-p1-home-");
    try {
      const missingHome = join(tmp, "nested", "riglock-home");
      assert.equal(existsSync(missingHome), false);
      const mockOrca = join(tmp, "mock-orca-first.mjs");
      await writeFile(
        mockOrca,
        "console.log(JSON.stringify({ ok: true, result: { version: '0.3.0' } })); process.exit(0);",
        "utf8",
      );

      const res = await runPluginAutoSync({
        env: makeCleanEnv(missingHome),
        riglockHome: missingHome,
        orcaCommand: process.execPath,
        orcaPrefixArgs: [mockOrca],
        installedPlugin: { pluginKey: PLUGIN_KEY_DEFAULT, version: "0.2.0", sourceKind: "marketplace" },
        upstreamVersionCheck: async () => "0.3.0",
        trampolineDelayMs: 0,
      });
      assert.equal(res.action, "scheduled");
      assert.equal(existsSync(missingHome), true);
      const doneState = await waitForRunnerState(missingHome, (s) => s.status === "updated");
      assert.equal(doneState.status, "updated");
      assert.equal(doneState.currentVersion, "0.3.0");
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("PR44 P2 #1: peer session observes another session's scheduled update and receives approval_required", async () => {
    const home = await mkCanonicalTemp("riglock-pr44-p2-peer-");
    try {
      const mockOrca = join(home, "mock-orca-peer.mjs");
      await writeFile(
        mockOrca,
        [
          "setTimeout(() => {",
          "  console.log(JSON.stringify({ ok: false, error: { code: 'approval_required', data: { version: '0.5.0', command: 'orca plugin update wilson1030.riglock --approve ap1-peer', grants: ['storage:own'] } } }));",
          "  process.exit(3);",
          "}, 250);",
        ].join("\n"),
        "utf8",
      );

      // Session A schedules the real detached runner
      const resA = await runPluginAutoSync({
        env: makeCleanEnv(home),
        riglockHome: home,
        orcaCommand: process.execPath,
        orcaPrefixArgs: [mockOrca],
        installedPlugin: { pluginKey: PLUGIN_KEY_DEFAULT, version: "0.2.0", sourceKind: "marketplace" },
        upstreamVersionCheck: async () => "0.5.0",
        trampolineDelayMs: 100,
      });
      assert.equal(resA.action, "scheduled");

      // Session B checks within 60s, receives action=skipped with status=scheduled, and must watch until approval_required
      const fakeB = createFakeOrca([], null);
      configureWorkerForTests({
        disableAutoBootstrap: false,
        env: makeCleanEnv(home),
        bootstrap: { riglockHome: home, pythonProbe: async () => null },
        pluginSyncDelayMs: 10,
        pluginSyncPollIntervalMs: 40,
        pluginSyncPollTimeoutMs: 5_000,
        pluginSync: {
          riglockHome: home,
          env: makeCleanEnv(home),
          orcaCommand: process.execPath,
          orcaPrefixArgs: [mockOrca],
          installedPlugin: { pluginKey: PLUGIN_KEY_DEFAULT, version: "0.2.0", sourceKind: "marketplace" },
          upstreamVersionCheck: async () => "0.5.0",
        },
      });
      activate(fakeB.orca);

      let bSawApproval = false;
      const keepAlive = setInterval(() => {}, 50);
      try {
        const deadline = Date.now() + 5_000;
        while (Date.now() < deadline) {
          const view = (await fakeB.request("riglock.getState")) as {
            pluginSync?: { status: string; approvalRequired: boolean; approvalCommand: string | null };
          };
          if (view.pluginSync?.approvalRequired) {
            assert.equal(view.pluginSync.status, "approval_required");
            assert.equal(view.pluginSync.approvalCommand, "orca plugin update wilson1030.riglock --approve ap1-peer");
            bSawApproval = true;
            break;
          }
          await new Promise((r) => setTimeout(r, 30));
        }
      } finally {
        clearInterval(keepAlive);
      }
      assert.equal(bSawApproval, true, "Session B must observe Session A's scheduled update outcome");
      assert.equal((await waitForRunnerState(home, (s) => s.approvalRequired)).approvalVersion, "0.5.0");
      deactivate();
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  it("PR44 P2 #2: cancellation after persisting scheduled restores prior state so next session can schedule immediately", async () => {
    const home = await mkCanonicalTemp("riglock-pr44-p2-cancel-");
    try {
      let spawned = false;
      const cancelledRes = await runPluginAutoSync({
        env: makeCleanEnv(home),
        riglockHome: home,
        nowMs: 1_800_000_000_000,
        orcaCommand: process.execPath,
        installedPlugin: { pluginKey: PLUGIN_KEY_DEFAULT, version: "0.2.0", sourceKind: "marketplace" },
        upstreamVersionCheck: async () => "0.3.0",
        isCancelled: () => {
          const stPath = getPluginSyncStatePath(home);
          return existsSync(stPath) && readPluginSyncState(home).status === "scheduled";
        },
        spawner: () => {
          spawned = true;
          return { unref() {} };
        },
      });
      assert.equal(cancelledRes.action, "skipped");
      assert.equal(spawned, false);
      assert.equal(existsSync(join(home, PLUGIN_UPDATER_LOCK_FILE)), false);
      assert.notEqual(readPluginSyncState(home).status, "scheduled");

      // Next session can schedule immediately (not blocked by orphaned scheduled or 60s restart guard)
      let nextSpawned = false;
      const nextRes = await runPluginAutoSync({
        env: makeCleanEnv(home),
        riglockHome: home,
        nowMs: 1_800_000_000_500,
        orcaCommand: process.execPath,
        installedPlugin: { pluginKey: PLUGIN_KEY_DEFAULT, version: "0.2.0", sourceKind: "marketplace" },
        upstreamVersionCheck: async () => "0.3.0",
        spawner: () => {
          nextSpawned = true;
          return { unref() {} };
        },
      });
      assert.equal(nextRes.action, "scheduled");
      assert.equal(nextSpawned, true);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  it("PR44 P2 #3: synchronous spawner throw records 1h backoffUntil consistently with async spawn error", async () => {
    const home = await mkCanonicalTemp("riglock-pr44-p2-sync-err-");
    try {
      const nowMs = 1_800_000_000_000;
      const res = await runPluginAutoSync({
        env: makeCleanEnv(home),
        riglockHome: home,
        nowMs,
        orcaCommand: process.execPath,
        installedPlugin: { pluginKey: PLUGIN_KEY_DEFAULT, version: "0.2.0", sourceKind: "marketplace" },
        upstreamVersionCheck: async () => "0.3.0",
        spawner: () => {
          throw new Error("sync launch boom");
        },
      });
      assert.equal(res.action, "skipped");
      assert.equal(existsSync(join(home, PLUGIN_UPDATER_LOCK_FILE)), false);
      const st = readPluginSyncState(home);
      assert.equal(st.status, "error");
      assert.equal(st.consecutiveFailures, 1);
      assert.equal(st.backoffUntil, nowMs + PLUGIN_BACKOFF_SCHEDULE_MS[0]);
      assert.ok(st.lastError?.startsWith("[spawn_error]"));
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  it("PR44 R1: runner prefers CLI exit-3 version over preflight target, and manualRetry sync spawn throw resets circuit_open", async () => {
    const tmp = await mkCanonicalTemp("riglock-pr44-r1-");
    try {
      // (1) P1: preflight 0.4.0, CLI exit 3 reports 0.5.0 -> persist approvalVersion=0.5.0 & targetVersion=0.5.0
      const driftHome = join(tmp, "drift");
      await mkdir(driftHome, { recursive: true });
      const mockDrift = join(driftHome, "mock-drift.mjs");
      await writeFile(
        mockDrift,
        [
          "console.log(JSON.stringify({ ok: false, error: { code: 'approval_required', data: { version: '0.5.0', command: 'orca plugin update wilson1030.riglock --approve ap1-v050', grants: { capabilities: [{ kind: 'storage:own' }] } } } }));",
          "process.exit(3);",
        ].join("\n"),
        "utf8",
      );
      const driftRes = await runPluginAutoSync({
        env: makeCleanEnv(driftHome),
        riglockHome: driftHome,
        orcaCommand: process.execPath,
        orcaPrefixArgs: [mockDrift],
        installedPlugin: { pluginKey: PLUGIN_KEY_DEFAULT, version: "0.2.0", sourceKind: "marketplace" },
        upstreamVersionCheck: async () => "0.4.0",
        trampolineDelayMs: 0,
      });
      assert.equal(driftRes.action, "scheduled");
      const driftState = await waitForRunnerState(driftHome, (s) => s.approvalRequired === true);
      assert.equal(driftState.targetVersion, "0.5.0");
      assert.equal(driftState.approvalVersion, "0.5.0");
      assert.equal(driftState.approvalCommand, "orca plugin update wilson1030.riglock --approve ap1-v050");
      assert.deepEqual(driftState.approvalGrants, ["storage:own"]);

      // (2) P2: manualRetry after circuit_open (3 prior failures) + sync spawn throw -> error / 1 / 1h backoff
      const retryHome = join(tmp, "retry-sync-err");
      await mkdir(retryHome, { recursive: true });
      const nowMs = 1_800_000_000_000;
      await writeFile(
        getPluginSyncStatePath(retryHome),
        JSON.stringify({
          status: "circuit_open",
          pluginKey: PLUGIN_KEY_DEFAULT,
          currentVersion: "0.2.0",
          targetVersion: "0.4.0",
          approvalRequired: false,
          approvalVersion: null,
          approvalCommand: null,
          approvalGrants: [],
          consecutiveFailures: PLUGIN_MAX_CONSECUTIVE_FAILURES,
          lastFailedTargetVersion: "0.4.0",
          lastCheckedAt: nowMs - 10_000,
          lastUpdatedAt: null,
          lastAttemptAt: nowMs - 10_000,
          backoffUntil: null,
          lastError: "prior failure",
          manualHint: null,
        }),
        "utf8",
      );
      const retryRes = await runPluginAutoSync({
        env: makeCleanEnv(retryHome),
        riglockHome: retryHome,
        nowMs,
        manualRetry: true,
        orcaCommand: process.execPath,
        installedPlugin: { pluginKey: PLUGIN_KEY_DEFAULT, version: "0.2.0", sourceKind: "marketplace" },
        upstreamVersionCheck: async () => "0.4.0",
        spawner: () => {
          throw new Error("sync launch boom");
        },
      });
      assert.equal(retryRes.action, "skipped");
      assert.equal(existsSync(join(retryHome, PLUGIN_UPDATER_LOCK_FILE)), false);
      const afterRetry = readPluginSyncState(retryHome);
      assert.equal(afterRetry.status, "error");
      assert.equal(afterRetry.consecutiveFailures, 1);
      assert.equal(afterRetry.backoffUntil, nowMs + PLUGIN_BACKOFF_SCHEDULE_MS[0]);
      assert.ok(afterRetry.lastError?.startsWith("[spawn_error]"));
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("PR44 R2 #1: pre-schedule EPERM throw + cancel preserves existing circuit_open state; post-write cancel rolls back both cases", async () => {
    const tmp = await mkCanonicalTemp("riglock-pr44-r2-cancel-");
    try {
      // (a) Pre-schedule writeTrampolineScript failure (EPERM) + cancel must keep existing circuit_open state byte-for-byte
      const homeA = join(tmp, "pre-schedule");
      await mkdir(join(homeA, "run"), { recursive: true });
      const statePathA = getPluginSyncStatePath(homeA);
      const originalJson = `${JSON.stringify({
        status: "circuit_open",
        pluginKey: PLUGIN_KEY_DEFAULT,
        currentVersion: "0.2.0",
        targetVersion: "0.3.0",
        approvalRequired: false,
        approvalVersion: null,
        approvalCommand: null,
        approvalGrants: [],
        consecutiveFailures: PLUGIN_MAX_CONSECUTIVE_FAILURES,
        lastFailedTargetVersion: "0.3.0",
        lastCheckedAt: 1_800_000_000_000,
        lastUpdatedAt: null,
        lastAttemptAt: 1_800_000_000_000,
        backoffUntil: null,
        lastError: "[network_error] down",
        manualHint: null,
      }, null, 2)}\n`;
      await writeFile(statePathA, originalJson, "utf8");
      const runnerPathA = join(homeA, PLUGIN_RUNNER_REL);
      await writeFile(runnerPathA, "// existing runner\n", "utf8");

      let hitCount = 0;
      let cancelledFlag = false;
      let spawnedA = false;
      const resA = await runPluginAutoSync({
        env: makeCleanEnv(homeA),
        riglockHome: homeA,
        manualRetry: true,
        orcaCommand: process.execPath,
        installedPlugin: { pluginKey: PLUGIN_KEY_DEFAULT, version: "0.2.0", sourceKind: "marketplace" },
        upstreamVersionCheck: async () => "0.3.0",
        writeTrampoline: async () => {
          hitCount += 1;
          cancelledFlag = true;
          throw Object.assign(new Error("EPERM: simulated runner write failure"), { code: "EPERM" });
        },
        isCancelled: () => cancelledFlag,
        spawner: () => {
          spawnedA = true;
          return { unref() {} };
        },
      });
      assert.equal(resA.action, "skipped");
      assert.equal(hitCount, 1);
      assert.equal(spawnedA, false);
      assert.equal(existsSync(statePathA), true, "pre-existing state file must NOT be deleted");
      assert.equal(readFileSync(statePathA, "utf8"), originalJson, "pre-existing state file must be byte-for-byte intact");
      assert.equal(existsSync(join(homeA, PLUGIN_UPDATER_LOCK_FILE)), false, "lock must be released");

      // (a-control) Non-cancelled writeTrampoline failure writes error state as expected
      const homeACtrl = join(tmp, "pre-schedule-ctrl");
      await mkdir(homeACtrl, { recursive: true });
      let ctrlHits = 0;
      const resACtrl = await runPluginAutoSync({
        env: makeCleanEnv(homeACtrl),
        riglockHome: homeACtrl,
        manualRetry: true,
        orcaCommand: process.execPath,
        installedPlugin: { pluginKey: PLUGIN_KEY_DEFAULT, version: "0.2.0", sourceKind: "marketplace" },
        upstreamVersionCheck: async () => "0.3.0",
        writeTrampoline: async () => {
          ctrlHits += 1;
          throw Object.assign(new Error("EPERM: simulated runner write failure"), { code: "EPERM" });
        },
        isCancelled: () => false,
        spawner: () => ({ unref() {} }),
      });
      assert.equal(ctrlHits, 1);
      assert.equal(resACtrl.action, "skipped");
      assert.equal(readPluginSyncState(homeACtrl).status, "error");
      assert.ok(readPluginSyncState(homeACtrl).lastError?.startsWith("[spawn_error]"));
      assert.equal(existsSync(join(homeACtrl, PLUGIN_UPDATER_LOCK_FILE)), false);

      // (b1) Post-scheduled-write cancel WITH prior state file restores exact prior approval state
      const homeB1 = join(tmp, "post-with-prior");
      await mkdir(homeB1, { recursive: true });
      const statePathB1 = getPluginSyncStatePath(homeB1);
      const oldTime = Date.now() - PLUGIN_SYNC_COOLDOWN_MS - 10_000;
      await writeFile(
        statePathB1,
        JSON.stringify({
          status: "approval_required",
          pluginKey: PLUGIN_KEY_DEFAULT,
          currentVersion: "0.2.0",
          targetVersion: "0.3.0",
          approvalRequired: true,
          approvalVersion: "0.3.0",
          approvalCommand: "orca plugin update wilson1030.riglock --approve ap1-old",
          approvalGrants: ["storage:own"],
          consecutiveFailures: 0,
          lastFailedTargetVersion: null,
          lastCheckedAt: oldTime,
          lastUpdatedAt: null,
          lastAttemptAt: oldTime,
          backoffUntil: null,
          lastError: null,
          manualHint: null,
        }),
        "utf8",
      );
      let spawnedB1 = false;
      const resB1 = await runPluginAutoSync({
        env: makeCleanEnv(homeB1),
        riglockHome: homeB1,
        orcaCommand: process.execPath,
        installedPlugin: { pluginKey: PLUGIN_KEY_DEFAULT, version: "0.2.0", sourceKind: "marketplace" },
        upstreamVersionCheck: async () => "0.4.0",
        isCancelled: () => existsSync(statePathB1) && readPluginSyncState(homeB1).status === "scheduled",
        spawner: () => { spawnedB1 = true; return { unref() {} }; },
      });
      assert.equal(resB1.action, "skipped");
      assert.equal(spawnedB1, false);
      assert.equal(readPluginSyncState(homeB1).status, "approval_required");
      assert.equal(readPluginSyncState(homeB1).approvalCommand, "orca plugin update wilson1030.riglock --approve ap1-old");
      assert.equal(existsSync(join(homeB1, PLUGIN_UPDATER_LOCK_FILE)), false);

      // (b2) Post-scheduled-write cancel WITHOUT prior state file deletes newly created state file
      const homeB2 = join(tmp, "post-no-prior");
      await mkdir(homeB2, { recursive: true });
      const statePathB2 = getPluginSyncStatePath(homeB2);
      let spawnedB2 = false;
      const resB2 = await runPluginAutoSync({
        env: makeCleanEnv(homeB2),
        riglockHome: homeB2,
        orcaCommand: process.execPath,
        installedPlugin: { pluginKey: PLUGIN_KEY_DEFAULT, version: "0.2.0", sourceKind: "marketplace" },
        upstreamVersionCheck: async () => "0.3.0",
        isCancelled: () => existsSync(statePathB2) && readPluginSyncState(homeB2).status === "scheduled",
        spawner: () => { spawnedB2 = true; return { unref() {} }; },
      });
      assert.equal(resB2.action, "skipped");
      assert.equal(spawnedB2, false);
      assert.equal(existsSync(statePathB2), false, "newly created state file must be removed on cancel rollback");
      assert.equal(existsSync(join(homeB2, PLUGIN_UPDATER_LOCK_FILE)), false);
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("PR44 R1 #3: reconciles already-approved install locally during 24h cooldown with zero remote fetches", async () => {
    const home = await mkCanonicalTemp("riglock-pr44-r1-3-");
    try {
      const recent = Date.now() - 60_000;
      await writeFile(
        getPluginSyncStatePath(home),
        JSON.stringify({
          status: "approval_required",
          pluginKey: PLUGIN_KEY_DEFAULT,
          currentVersion: "0.2.0",
          targetVersion: "0.3.0",
          approvalRequired: true,
          approvalVersion: "0.3.0",
          approvalCommand: "orca plugin update wilson1030.riglock --approve ap1-done",
          approvalGrants: ["storage:own"],
          consecutiveFailures: 0,
          lastFailedTargetVersion: null,
          lastCheckedAt: recent,
          lastUpdatedAt: null,
          lastAttemptAt: recent - 120_000,
          backoffUntil: null,
          lastError: null,
          manualHint: null,
        }),
        "utf8",
      );

      let remoteCalls = 0;
      const res = await runPluginAutoSync({
        env: makeCleanEnv(home),
        riglockHome: home,
        orcaCommand: process.execPath,
        installedPlugin: { pluginKey: PLUGIN_KEY_DEFAULT, version: "0.3.0", sourceKind: "marketplace" },
        upstreamVersionCheck: async () => {
          remoteCalls += 1;
          return "0.3.0";
        },
        spawner: () => ({ unref() {} }),
      });
      assert.equal(remoteCalls, 0, "must NOT perform remote GitHub fetch during 24h cooldown");
      assert.equal(res.action, "up_to_date");
      assert.equal(res.state.status, "up_to_date");
      assert.equal(res.state.approvalRequired, false);
      assert.equal(res.state.approvalCommand, null);
      assert.equal(res.state.lastCheckedAt, recent);
      assert.equal(readPluginSyncState(home).approvalRequired, false);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  it("PR44 R1 #5: resets consecutiveFailures when targetVersion changes so new version gets fresh 3-attempt budget", async () => {
    const home = await mkCanonicalTemp("riglock-pr44-r1-5-");
    try {
      const mockFail = join(home, "mock-fail.mjs");
      await writeFile(mockFail, "console.error('transient'); process.exit(1);", "utf8");
      const nowMs = Date.now();
      await writeFile(
        getPluginSyncStatePath(home),
        JSON.stringify({
          status: "circuit_open",
          pluginKey: PLUGIN_KEY_DEFAULT,
          currentVersion: "0.2.0",
          targetVersion: "0.3.0",
          approvalRequired: false,
          approvalVersion: null,
          approvalCommand: null,
          approvalGrants: [],
          consecutiveFailures: PLUGIN_MAX_CONSECUTIVE_FAILURES,
          lastFailedTargetVersion: "0.3.0",
          lastCheckedAt: nowMs - PLUGIN_SYNC_COOLDOWN_MS - 10_000,
          lastUpdatedAt: null,
          lastAttemptAt: nowMs - PLUGIN_SYNC_COOLDOWN_MS - 10_000,
          backoffUntil: nowMs - 1_000,
          lastError: "[network_error] old",
          manualHint: null,
        }),
        "utf8",
      );

      const res = await runPluginAutoSync({
        env: makeCleanEnv(home),
        riglockHome: home,
        nowMs,
        orcaCommand: process.execPath,
        orcaPrefixArgs: [mockFail],
        installedPlugin: { pluginKey: PLUGIN_KEY_DEFAULT, version: "0.2.0", sourceKind: "marketplace" },
        upstreamVersionCheck: async () => "0.4.0",
        trampolineDelayMs: 0,
      });
      assert.equal(res.action, "scheduled");
      assert.equal(res.state.consecutiveFailures, 0);
      assert.equal(res.state.lastFailedTargetVersion, null);

      const afterFail = await waitForRunnerState(home, (s) => s.status === "error");
      assert.equal(afterFail.status, "error", "new version 0.4.0 must NOT immediately re-open circuit_open");
      assert.equal(afterFail.consecutiveFailures, 1);
      assert.equal(afterFail.lastFailedTargetVersion, "0.4.0");
      assert.ok(afterFail.backoffUntil !== null);
      const delta = afterFail.backoffUntil! - nowMs;
      assert.ok(delta >= PLUGIN_BACKOFF_SCHEDULE_MS[0] - 5_000 && delta <= PLUGIN_BACKOFF_SCHEDULE_MS[0] + 15_000);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  it("PR44 R1 #8: computes next plugin-sync timer from persisted backoffUntil / lastCheckedAt with buffer", () => {
    const nowMs = 1_800_000_000_000;
    const oneHourState = {
      status: "error" as const,
      pluginKey: PLUGIN_KEY_DEFAULT,
      currentVersion: "0.2.0",
      targetVersion: "0.3.0",
      approvalRequired: false,
      approvalVersion: null,
      approvalCommand: null,
      approvalGrants: [],
      consecutiveFailures: 1,
      lastFailedTargetVersion: "0.3.0",
      lastCheckedAt: nowMs,
      lastUpdatedAt: null,
      lastAttemptAt: nowMs,
      backoffUntil: nowMs + PLUGIN_BACKOFF_SCHEDULE_MS[0],
      lastError: "[network_error] boom",
      manualHint: null,
    };
    assert.equal(computeNextPluginSyncDelayMs(oneHourState, nowMs), PLUGIN_BACKOFF_SCHEDULE_MS[0] + 2_000);

    const sixHourState = {
      ...oneHourState,
      consecutiveFailures: 2,
      backoffUntil: nowMs + PLUGIN_BACKOFF_SCHEDULE_MS[1],
    };
    assert.equal(computeNextPluginSyncDelayMs(sixHourState, nowMs), PLUGIN_BACKOFF_SCHEDULE_MS[1] + 2_000);

    const upToDateState = {
      ...oneHourState,
      status: "up_to_date" as const,
      consecutiveFailures: 0,
      backoffUntil: null,
      lastCheckedAt: nowMs - 10_000,
    };
    assert.equal(
      computeNextPluginSyncDelayMs(upToDateState, nowMs),
      PLUGIN_SYNC_COOLDOWN_MS - 10_000 + 2_000,
    );
    assert.equal(computeNextPluginSyncDelayMs(upToDateState, nowMs, 250), 250);
  });

  it("PR44 R1 #9: out-of-order overlapping retry completions never overwrite newer state with stale state", async () => {
    const home = await mkCanonicalTemp("riglock-pr44-r1-9-");
    try {
      let callCount = 0;
      let releaseFirst!: () => void;
      let firstEntered!: () => void;
      const firstEnteredP = new Promise<void>((r) => { firstEntered = r; });

      const fake = createFakeOrca([], null);
      configureWorkerForTests({
        disableAutoBootstrap: false,
        env: makeCleanEnv(home),
        bootstrap: { riglockHome: home, pythonProbe: async () => null },
        pluginSyncDelayMs: 60_000,
        pluginSync: {
          riglockHome: home,
          env: makeCleanEnv(home),
          orcaCommand: process.execPath,
          discoverPlugin: async () => {
            callCount += 1;
            if (callCount === 1) {
              firstEntered();
              await new Promise<void>((r) => { releaseFirst = r; });
              return null; // stale failure / no plugin
            }
            return { pluginKey: PLUGIN_KEY_DEFAULT, version: "0.3.0", sourceKind: "marketplace" };
          },
          upstreamVersionCheck: async () => "0.3.0",
        },
      });
      activate(fake.orca);

      const firstP = fake.request("riglock.retryPluginSync") as Promise<{ status: string; currentVersion: string | null }>;
      await firstEnteredP;

      const secondRes = (await fake.request("riglock.retryPluginSync")) as { status: string; currentVersion: string | null };
      assert.equal(secondRes.status, "up_to_date");
      assert.equal(secondRes.currentVersion, "0.3.0");

      releaseFirst();
      const firstRes = await firstP;
      const view = (await fake.request("riglock.getState")) as {
        pluginSync?: { status: string; currentVersion: string | null };
      };
      assert.equal(firstRes.status, "up_to_date", "superseded request must return newest activePluginSync");
      assert.equal(view.pluginSync?.status, "up_to_date", "stale completion must not clobber newer state");
      assert.equal(view.pluginSync?.currentVersion, "0.3.0");
      deactivate();
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  it("PR44 R2 b97834e: mixed auto+manual up_to_date keeps timer armed, and manual sync spawn throw re-arms from 1h backoffUntil", async () => {
    const tmp = await mkCanonicalTemp("riglock-pr44-r2-timer-");
    const origSetTimeout = globalThis.setTimeout;
    const origClearTimeout = globalThis.clearTimeout;
    try {
      // (a) Mixed automatic + manual up_to_date overlap must keep recurring timer armed
      const homeA = join(tmp, "mixed");
      await mkdir(homeA, { recursive: true });
      const mixedDelays: number[] = [];
      globalThis.setTimeout = ((fn: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) => {
        if (ms === 15 || ms === 40) {
          mixedDelays.push(ms);
        }
        return origSetTimeout(fn, ms, ...args);
      }) as typeof setTimeout;
      let autoChecks = 0;
      let releaseFirst!: () => void;
      let firstEntered!: () => void;
      const firstEnteredP = new Promise<void>((r) => { firstEntered = r; });

      const fakeA = createFakeOrca([], null);
      configureWorkerForTests({
        disableAutoBootstrap: false,
        env: makeCleanEnv(homeA),
        bootstrap: { riglockHome: homeA, pythonProbe: async () => null },
        pluginSyncDelayMs: 15,
        pluginSyncIntervalMs: 40,
        pluginSync: {
          riglockHome: homeA,
          env: makeCleanEnv(homeA),
          orcaCommand: process.execPath,
          discoverPlugin: async () => {
            autoChecks += 1;
            if (autoChecks === 1) {
              firstEntered();
              await new Promise<void>((r) => { releaseFirst = r; });
              return null;
            }
            return { pluginKey: PLUGIN_KEY_DEFAULT, version: "0.3.0", sourceKind: "marketplace" };
          },
          upstreamVersionCheck: async () => "0.3.0",
        },
      });
      activate(fakeA.orca);
      const keepAliveA = setInterval(() => {}, 25);
      try {
        await firstEnteredP;
        const manualRes = (await fakeA.request("riglock.retryPluginSync")) as { status: string };
        assert.equal(manualRes.status, "up_to_date");
        releaseFirst();
        await new Promise((r) => origSetTimeout(r, 180));
        const viewA = (await fakeA.request("riglock.getState")) as { pluginSync?: { status: string } };
        assert.equal(viewA.pluginSync?.status, "up_to_date");
        assert.equal(mixedDelays[0], 15);
        assert.ok(
          mixedDelays.filter((d) => d === 40).length >= 2,
          `expected recurring 40ms timer to stay armed, got delays=${JSON.stringify(mixedDelays)}`,
        );
      } finally {
        clearInterval(keepAliveA);
        globalThis.setTimeout = origSetTimeout;
        deactivate();
      }

      // (b) Manual synchronous spawn throw replaces existing 24h timer with ~1h backoffUntil timer
      const homeB = join(tmp, "sync-backoff-timer");
      await mkdir(homeB, { recursive: true });
      const recordedDelays: number[] = [];
      globalThis.setTimeout = ((fn: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) => {
        if (typeof ms === "number" && ms >= 100_000) {
          recordedDelays.push(ms);
        }
        return origSetTimeout(fn, ms, ...args);
      }) as typeof setTimeout;
      globalThis.clearTimeout = ((id: ReturnType<typeof setTimeout>) => origClearTimeout(id)) as typeof clearTimeout;

      const fakeB = createFakeOrca([], null);
      configureWorkerForTests({
        disableAutoBootstrap: false,
        env: makeCleanEnv(homeB),
        bootstrap: { riglockHome: homeB, pythonProbe: async () => null },
        pluginSyncDelayMs: PLUGIN_SYNC_COOLDOWN_MS,
        pluginSync: {
          riglockHome: homeB,
          env: makeCleanEnv(homeB),
          orcaCommand: process.execPath,
          installedPlugin: { pluginKey: PLUGIN_KEY_DEFAULT, version: "0.2.0", sourceKind: "marketplace" },
          upstreamVersionCheck: async () => "0.3.0",
          spawner: () => {
            throw new Error("sync launch boom");
          },
        },
      });
      activate(fakeB.orca);
      const retryErr = (await fakeB.request("riglock.retryPluginSync")) as {
        status: string;
        backoffUntil: number | null;
      };
      assert.equal(retryErr.status, "error");
      assert.ok(retryErr.backoffUntil !== null);
      assert.equal(recordedDelays[0], PLUGIN_SYNC_COOLDOWN_MS);
      const rescheduled = recordedDelays[recordedDelays.length - 1]!;
      assert.ok(
        rescheduled >= PLUGIN_BACKOFF_SCHEDULE_MS[0] - 5_000 &&
          rescheduled <= PLUGIN_BACKOFF_SCHEDULE_MS[0] + 15_000,
        `expected ~1h timer after sync spawn error, got ${rescheduled}ms (all=${JSON.stringify(recordedDelays)})`,
      );
      deactivate();

      // (c) Stalled scheduled child whose watch expires must re-arm pluginSyncTimer
      const homeC = join(tmp, "stalled-watch");
      await mkdir(homeC, { recursive: true });
      const stalledDelays: number[] = [];
      globalThis.setTimeout = ((fn: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) => {
        if (ms === 15 || ms === 40 || ms === 10) {
          stalledDelays.push(ms);
        }
        return origSetTimeout(fn, ms, ...args);
      }) as typeof setTimeout;

      let stalledCalls = 0;
      let releaseStalledFirst!: () => void;
      let stalledFirstEntered!: () => void;
      const stalledFirstEnteredP = new Promise<void>((r) => { stalledFirstEntered = r; });

      const fakeC = createFakeOrca([], null);
      configureWorkerForTests({
        disableAutoBootstrap: false,
        env: makeCleanEnv(homeC),
        bootstrap: { riglockHome: homeC, pythonProbe: async () => null },
        pluginSyncDelayMs: 15,
        pluginSyncIntervalMs: 40,
        pluginSyncPollIntervalMs: 10,
        pluginSyncPollSlowIntervalMs: 10,
        pluginSyncPollTimeoutMs: 55,
        pluginSync: {
          riglockHome: homeC,
          env: makeCleanEnv(homeC),
          orcaCommand: process.execPath,
          discoverPlugin: async () => {
            stalledCalls += 1;
            if (stalledCalls === 1) {
              stalledFirstEntered();
              await new Promise<void>((r) => { releaseStalledFirst = r; });
              return null;
            }
            return { pluginKey: PLUGIN_KEY_DEFAULT, version: "0.2.0", sourceKind: "marketplace" };
          },
          upstreamVersionCheck: async () => "0.3.0",
          spawner: () => ({ unref() {} }),
        },
      });
      activate(fakeC.orca);
      const keepAliveC = setInterval(() => {}, 25);
      try {
        await stalledFirstEnteredP;
        const stalledRetry = (await fakeC.request("riglock.retryPluginSync")) as { status: string };
        assert.equal(stalledRetry.status, "scheduled");
        releaseStalledFirst();
        await new Promise((r) => origSetTimeout(r, 180));
        assert.equal(stalledDelays[0], 15);
        assert.ok(
          stalledDelays.includes(40),
          `expected 40ms recurring timer re-armed after watch timeout, got delays=${JSON.stringify(stalledDelays)}`,
        );
      } finally {
        clearInterval(keepAliveC);
        globalThis.setTimeout = origSetTimeout;
        deactivate();
      }
    } finally {
      globalThis.setTimeout = origSetTimeout;
      globalThis.clearTimeout = origClearTimeout;
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("PR44 R3 CR #2: superseded retry that commits scheduled still reconciles disk state and watches runner #2", async () => {
    const tmp = await mkCanonicalTemp("riglock-pr44-r3-cr2-");
    try {
      const home = join(tmp, "watch-r2");
      await mkdir(home, { recursive: true });
      const statePath = getPluginSyncStatePath(home);
      const writeStateAtomically = (p: string, data: unknown): void => {
        const tmpFile = `${p}.test.tmp`;
        writeFileSync(tmpFile, JSON.stringify(data), "utf8");
        renameSync(tmpFile, p);
      };

      // Seed runner #1 already scheduled on disk so activate() starts watching runner #1
      writeStateAtomically(statePath, {
        status: "scheduled",
        pluginKey: PLUGIN_KEY_DEFAULT,
        currentVersion: "0.2.0",
        targetVersion: "0.3.0",
        approvalRequired: false,
        approvalVersion: null,
        approvalCommand: null,
        approvalGrants: [],
        consecutiveFailures: 0,
        lastFailedTargetVersion: null,
        lastCheckedAt: Date.now(),
        lastUpdatedAt: null,
        lastAttemptAt: Date.now(),
        backoffUntil: null,
        lastError: null,
        manualHint: null,
      });

      let releaseRetryDiscovery!: () => void;
      let retryDiscoveryEntered!: () => void;
      const retryDiscoveryEnteredP = new Promise<void>((r) => { retryDiscoveryEntered = r; });

      const fake = createFakeOrca([], null);
      configureWorkerForTests({
        disableAutoBootstrap: false,
        env: makeCleanEnv(home),
        bootstrap: { riglockHome: home, pythonProbe: async () => null },
        pluginSyncDelayMs: 60_000,
        pluginSyncIntervalMs: 60_000,
        pluginSyncPollIntervalMs: 25,
        pluginSyncPollSlowIntervalMs: 25,
        pluginSyncPollTimeoutMs: 5_000,
        pluginSync: {
          riglockHome: home,
          env: makeCleanEnv(home),
          orcaCommand: process.execPath,
          discoverPlugin: async () => {
            retryDiscoveryEntered();
            await new Promise<void>((r) => { releaseRetryDiscovery = r; });
            return { pluginKey: PLUGIN_KEY_DEFAULT, version: "0.3.0", sourceKind: "marketplace" };
          },
          upstreamVersionCheck: async () => "0.4.0",
          spawner: () => {
            // Runner #2 finishes shortly after being scheduled with approval_required
            setTimeout(() => {
              writeStateAtomically(statePath, {
                status: "approval_required",
                pluginKey: PLUGIN_KEY_DEFAULT,
                currentVersion: "0.3.0",
                targetVersion: "0.4.0",
                approvalRequired: true,
                approvalVersion: "0.4.0",
                approvalCommand: "orca plugin update wilson1030.riglock --approve ap1-r2",
                approvalGrants: ["storage:own"],
                consecutiveFailures: 0,
                lastFailedTargetVersion: null,
                lastCheckedAt: Date.now(),
                lastUpdatedAt: null,
                lastAttemptAt: Date.now(),
                backoffUntil: null,
                lastError: null,
                manualHint: null,
              });
            }, 60);
            return { unref() {} };
          },
        },
      });
      activate(fake.orca);

      const keepAlive = setInterval(() => {}, 25);
      try {
        const retryP = fake.request("riglock.retryPluginSync") as Promise<{ status: string }>;
        await retryDiscoveryEnteredP;

        // Runner #1 finishes as updated; poll increments pluginSyncRequestSeq and sets pluginSyncTimer
        writeStateAtomically(statePath, {
          ...readPluginSyncState(home),
          status: "updated",
          currentVersion: "0.3.0",
          targetVersion: null,
          lastUpdatedAt: Date.now(),
          lastCheckedAt: Date.now(),
        });
        const sawUpdatedDeadline = Date.now() + 2_000;
        while (Date.now() < sawUpdatedDeadline) {
          const v = (await fake.request("riglock.getState")) as { pluginSync?: { status: string } };
          if (v.pluginSync?.status === "updated") break;
          await new Promise((r) => setTimeout(r, 20));
        }

        // Release retry -> commits runner #2 scheduled even though reqSeq is superseded
        releaseRetryDiscovery();
        const retryRes = await retryP;
        assert.equal(retryRes.status, "scheduled");

        // Worker MUST watch runner #2 and surface approval_required in UI
        let sawApproval = false;
        const deadline = Date.now() + 3_000;
        while (Date.now() < deadline) {
          const v = (await fake.request("riglock.getState")) as {
            pluginSync?: { status: string; approvalRequired: boolean; approvalCommand: string | null };
          };
          if (v.pluginSync?.approvalRequired) {
            assert.equal(v.pluginSync.status, "approval_required");
            assert.equal(v.pluginSync.approvalCommand, "orca plugin update wilson1030.riglock --approve ap1-r2");
            sawApproval = true;
            break;
          }
          await new Promise((r) => setTimeout(r, 25));
        }
        assert.equal(sawApproval, true, "worker must watch runner #2 even when reqSeq was incremented by runner #1 poll");
      } finally {
        clearInterval(keepAlive);
        deactivate();
      }

      // Control: disk already terminal when superseded retry returns
      const homeTerm = join(tmp, "term-ctrl");
      await mkdir(homeTerm, { recursive: true });
      const statePathTerm = getPluginSyncStatePath(homeTerm);
      writeStateAtomically(statePathTerm, {
        status: "scheduled",
        pluginKey: PLUGIN_KEY_DEFAULT,
        currentVersion: "0.2.0",
        targetVersion: "0.3.0",
        approvalRequired: false,
        approvalVersion: null,
        approvalCommand: null,
        approvalGrants: [],
        consecutiveFailures: 0,
        lastFailedTargetVersion: null,
        lastCheckedAt: Date.now(),
        lastUpdatedAt: null,
        lastAttemptAt: Date.now(),
        backoffUntil: null,
        lastError: null,
        manualHint: null,
      });
      let relTerm!: () => void;
      let entTerm!: () => void;
      const entTermP = new Promise<void>((r) => { entTerm = r; });
      const fakeTerm = createFakeOrca([], null);
      configureWorkerForTests({
        disableAutoBootstrap: false,
        env: makeCleanEnv(homeTerm),
        bootstrap: { riglockHome: homeTerm, pythonProbe: async () => null },
        pluginSyncDelayMs: 60_000,
        pluginSyncIntervalMs: 60_000,
        pluginSyncPollIntervalMs: 25,
        pluginSyncPollSlowIntervalMs: 25,
        pluginSyncPollTimeoutMs: 5_000,
        pluginSync: {
          riglockHome: homeTerm,
          env: makeCleanEnv(homeTerm),
          orcaCommand: process.execPath,
          discoverPlugin: async () => {
            entTerm();
            await new Promise<void>((r) => { relTerm = r; });
            return { pluginKey: PLUGIN_KEY_DEFAULT, version: "0.3.0", sourceKind: "marketplace" };
          },
          upstreamVersionCheck: async () => "0.4.0",
          spawner: () => {
            // Synchronously complete on disk before handleRetryPluginSync even checks reqSeq
            writeStateAtomically(statePathTerm, {
              ...readPluginSyncState(homeTerm),
              status: "updated",
              currentVersion: "0.4.0",
              targetVersion: null,
              lastUpdatedAt: Date.now(),
              lastCheckedAt: Date.now(),
            });
            return { unref() {} };
          },
        },
      });
      activate(fakeTerm.orca);
      const keepAliveTerm = setInterval(() => {}, 25);
      try {
        const retryTermP = fakeTerm.request("riglock.retryPluginSync") as Promise<{ status: string; currentVersion: string | null }>;
        await entTermP;
        writeStateAtomically(statePathTerm, {
          ...readPluginSyncState(homeTerm),
          status: "updated",
          currentVersion: "0.3.0",
          targetVersion: null,
          lastUpdatedAt: Date.now(),
          lastCheckedAt: Date.now(),
        });
        for (let i = 0; i < 40; i += 1) {
          const v = (await fakeTerm.request("riglock.getState")) as { pluginSync?: { status: string } };
          if (v.pluginSync?.status === "updated") break;
          await new Promise((r) => setTimeout(r, 20));
        }
        relTerm();
        const termRes = await retryTermP;
        assert.equal(termRes.status, "updated");
        assert.equal(termRes.currentVersion, "0.4.0");
      } finally {
        clearInterval(keepAliveTerm);
        deactivate();
      }

      // Control: session deactivated mid-flight does not start a watch or post stale UI updates
      const homeDeact = join(tmp, "deact-ctrl");
      await mkdir(homeDeact, { recursive: true });
      let relDeact!: () => void;
      let entDeact!: () => void;
      const entDeactP = new Promise<void>((r) => { entDeact = r; });
      const fakeDeact = createFakeOrca([], null);
      let spawnedDeact = false;
      configureWorkerForTests({
        disableAutoBootstrap: false,
        env: makeCleanEnv(homeDeact),
        bootstrap: { riglockHome: homeDeact, pythonProbe: async () => null },
        pluginSyncDelayMs: 60_000,
        pluginSync: {
          riglockHome: homeDeact,
          env: makeCleanEnv(homeDeact),
          orcaCommand: process.execPath,
          discoverPlugin: async () => {
            entDeact();
            await new Promise<void>((r) => { relDeact = r; });
            return { pluginKey: PLUGIN_KEY_DEFAULT, version: "0.3.0", sourceKind: "marketplace" };
          },
          upstreamVersionCheck: async () => "0.4.0",
          spawner: () => {
            spawnedDeact = true;
            return { unref() {} };
          },
        },
      });
      activate(fakeDeact.orca);
      const deactP = fakeDeact.request("riglock.retryPluginSync");
      await entDeactP;
      deactivate();
      relDeact();
      await deactP;
      assert.equal(spawnedDeact, false);
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("PR44 R3 CR #1: fetches plugin version from GitHub Contents API base64 manifest and handles 404/invalid payloads", async () => {
    const tmp = await mkCanonicalTemp("riglock-pr44-r3-cr1-");
    try {
      assert.equal(
        PLUGIN_MANIFEST_API,
        "https://api.github.com/repos/Wilson1030/riglock/contents/plugins/orca-riglock/orca-plugin.json?ref=main",
      );

      const encodeManifest = (obj: unknown): Buffer =>
        Buffer.from(
          JSON.stringify({
            encoding: "base64",
            content: `${Buffer.from(JSON.stringify(obj), "utf8").toString("base64").slice(0, 12)}\n${Buffer.from(JSON.stringify(obj), "utf8").toString("base64").slice(12)}\n`,
          }),
          "utf8",
        );

      // (a) Valid base64 manifest with newer version 0.3.0 -> schedules update
      const homeNew = join(tmp, "newer");
      let requestedUrl = "";
      let spawned = false;
      const newerRes = await runPluginAutoSync({
        env: makeCleanEnv(homeNew),
        riglockHome: homeNew,
        orcaCommand: process.execPath,
        installedPlugin: { pluginKey: PLUGIN_KEY_DEFAULT, version: "0.2.0", sourceKind: "marketplace" },
        fetcher: async (url) => {
          requestedUrl = url;
          return encodeManifest({ id: "riglock", version: "0.3.0" });
        },
        spawner: () => {
          spawned = true;
          return { unref() {} };
        },
      });
      assert.equal(requestedUrl, PLUGIN_MANIFEST_API);
      assert.equal(newerRes.action, "scheduled");
      assert.equal(newerRes.state.targetVersion, "0.3.0");
      assert.equal(spawned, true);

      // (b) Same version 0.2.0 -> up_to_date, 0 spawns
      const homeSame = join(tmp, "same");
      let spawnedSame = false;
      const sameRes = await runPluginAutoSync({
        env: makeCleanEnv(homeSame),
        riglockHome: homeSame,
        orcaCommand: process.execPath,
        installedPlugin: { pluginKey: PLUGIN_KEY_DEFAULT, version: "0.2.0", sourceKind: "marketplace" },
        fetcher: async () => encodeManifest({ id: "riglock", version: "0.2.0" }),
        spawner: () => {
          spawnedSame = true;
          return { unref() {} };
        },
      });
      assert.equal(sameRes.action, "up_to_date");
      assert.equal(spawnedSame, false);

      // (c) HTTP 404, malformed JSON, invalid base64, and prerelease semver -> preflight cooldown, 0 spawns
      const badCases: Array<{ label: string; fetcher: () => Promise<Buffer> }> = [
        { label: "404", fetcher: async () => { throw new Error("HTTP 404 fetching api.github.com"); } },
        { label: "bad-json", fetcher: async () => Buffer.from("not-json", "utf8") },
        { label: "bad-b64", fetcher: async () => Buffer.from(JSON.stringify({ encoding: "base64", content: "!!!bad!!!" }), "utf8") },
        { label: "prerelease", fetcher: async () => encodeManifest({ id: "riglock", version: "0.3.0-rc.1" }) },
      ];
      for (const tc of badCases) {
        const sub = join(tmp, tc.label);
        let badSpawned = false;
        const badRes = await runPluginAutoSync({
          env: makeCleanEnv(sub),
          riglockHome: sub,
          orcaCommand: process.execPath,
          installedPlugin: { pluginKey: PLUGIN_KEY_DEFAULT, version: "0.2.0", sourceKind: "marketplace" },
          fetcher: tc.fetcher,
          spawner: () => {
            badSpawned = true;
            return { unref() {} };
          },
        });
        assert.equal(badRes.action, "skipped", tc.label);
        assert.equal(badSpawned, false, `${tc.label} must not spawn`);
        assert.ok(readPluginSyncState(sub).backoffUntil !== null, `${tc.label} must persist preflight cooldown`);
      }
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });
});
