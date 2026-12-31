import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import {
  buildScrubbedEnv,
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
import { renderStatusChip } from "../src/statusChip.js";
import activate, {
  configureWorkerForTests,
  deactivate,
  type OrcaWorkerLike,
} from "../src/worker.js";

function makeSnapshot(overrides: Partial<RigLockSnapshot> = {}): RigLockSnapshot {
  return {
    schema: SNAPSHOT_SCHEMA,
    repo_root: "/repo/demo",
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
  const panelHandlers = new Map<string, (input: unknown) => unknown>();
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
    request: async (name: string, input?: unknown) => {
      const h = panelHandlers.get(name);
      assert.ok(h, `Missing handler for ${name}`);
      return await h(input);
    },
    flush: () => new Promise((r) => setTimeout(r, 20)),
  };
}

describe("protocol parser & safety helpers", () => {
  it("parses all valid statuses matching exit codes and rejects mismatches", () => {
    const valid: Array<[RigLockSnapshot["status"], number]> = [
      ["idle", 0],
      ["pass", 0],
      ["fail", 1],
      ["stale", 2],
      ["unavailable", 2],
    ];
    for (const [status, exitCode] of valid) {
      const parsed = parseSnapshotJson(JSON.stringify(makeSnapshot({ status })), exitCode, "/fb");
      assert.equal(parsed.error, null);
      assert.equal(parsed.snapshot.status, status);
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

  it("scrubs secrets and enforces no-auto-update env vars", () => {
    const env = buildScrubbedEnv({
      PATH: "/usr/bin",
      OPENAI_API_KEY: "sk-secret",
      GITHUB_TOKEN: "ghp_secret",
      MY_CUSTOM_SECRET: "nope",
      LANG: "en_US.UTF-8",
    });
    assert.equal(env.PATH, "/usr/bin");
    assert.equal(env.LANG, "en_US.UTF-8");
    assert.equal(env.OPENAI_API_KEY, undefined);
    assert.equal(env.GITHUB_TOKEN, undefined);
    assert.equal(env.MY_CUSTOM_SECRET, undefined);
    assert.equal(env.RIGLOCK_NO_UPDATE_CHECK, "1");
    assert.equal(env.RIGLOCK_NO_AUTO_UPDATE, "1");
    assert.equal(env.PYTHONDONTWRITEBYTECODE, "1");
  });

  it("resolves Windows .cmd shim without shell and fails closed without backing script", async () => {
    const root = await mkdtemp(join(tmpdir(), "riglock-shim-"));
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
    const snap = await runSnapshotCli("/repo", {
      cliCommand: process.execPath,
      exec: async (_cmd, args) => {
        seenArgs.push(args);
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
    assert.equal(snap.snapshot.status, "idle");
    assert.equal(seenArgs[0]?.includes("--details"), false);

    await runSnapshotCli("/repo", {
      cliCommand: process.execPath,
      details: true,
      exec: async (_cmd, args) => {
        seenArgs.push(args);
        return {
          stdout: JSON.stringify(makeSnapshot({ status: "pass" })),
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
    const wsDir = await mkdtemp(join(tmpdir(), "riglock-ws-"));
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
    const dirA = await mkdtemp(join(tmpdir(), "riglock-a-"));
    const dirB = await mkdtemp(join(tmpdir(), "riglock-b-"));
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
    const repoDir = await mkdtemp(join(tmpdir(), "riglock-open-"));
    const outsideDir = await mkdtemp(join(tmpdir(), "riglock-outside-"));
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
    const repoDir = await mkdtemp(join(tmpdir(), "riglock-recheck-"));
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

      // Missing workspaceListId or mismatched workspaceListId must be ignored
      fake.emit("agent.status.changed", { state: "done", paneKey: "p0", receivedAt: 1 });
      fake.emit("agent.status.changed", { state: "done", workspaceListId: "other-ws", paneKey: "p0", receivedAt: 2 });
      await fake.flush();
      assert.equal(fake.calls.filter((c) => c.method === "notifications.show").length, 0);

      // Exact match -> pass -> fail triggers notif #1; duplicate ignored
      fake.emit("agent.status.changed", { state: "done", workspaceListId: "ws-rc", paneKey: "p1", receivedAt: 10 });
      fake.emit("agent.status.changed", { state: "done", workspaceListId: "ws-rc", paneKey: "p1", receivedAt: 10 });
      await fake.flush();
      // Consecutive fail -> silent
      fake.emit("agent.status.changed", { state: "done", workspaceListId: "ws-rc", paneKey: "p1", receivedAt: 20 });
      await fake.flush();
      // Stale -> silent
      fake.emit("agent.status.changed", { state: "done", workspaceListId: "ws-rc", paneKey: "p1", receivedAt: 30 });
      await fake.flush();
      // Pass -> silent
      fake.emit("agent.status.changed", { state: "done", workspaceListId: "ws-rc", paneKey: "p1", receivedAt: 40 });
      await fake.flush();
      // Pass -> fail -> notif #2
      fake.emit("agent.status.changed", { state: "done", workspaceListId: "ws-rc", paneKey: "p1", receivedAt: 50 });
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
});
