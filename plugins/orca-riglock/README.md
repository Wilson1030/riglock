# riglock (v0.2.0)

Slim, read-only Orca plugin for RigLock (`riglock-snapshot-v1`), install key `wilson1030.riglock` (source directory `plugins/orca-riglock`), zero runtime npm dependencies.

> **Plugin ID rename**: Renamed from the reserved `orca-riglock` prefix to `riglock` for community catalog and direct GitHub install compatibility (`orca-*` is reserved for official Orca catalog plugins).

## Breaking Changes (v0.1.0 -> v0.2.0)
- Removed `src/index.ts`, legacy `OrcaHostApi`, and `package.json` `dist/index.js` exports.
- Removed `src/stateReader.ts` Windows path-hashing and JSONL tailing (only `buildScrubbedEnv` remains in `src/cliRunner.ts`).
- Removed `src/cards.ts`, `src/hooks.ts` 6-way fan-out, and legacy `stats`/`hotspots`/`pack`/`claim`/`land` subprocess runners.
- Added `workspace:write` (strictly for safe `editor.open` on validated repo-relative paths) and `notifications:show` (strictly for opt-in single-session same-worktree `done` recheck transitions from known `idle|pass` to `fail`).
- Zero `contributes.hooks`, zero `terminal:send`, zero `storage:own`.

## Capabilities
- `workspace:read`: focus tracking and local workspace lookup
- `workspace:write`: `editor.open` only (plugin performs zero file writes in user repos)
- `agent:read`: opt-in single-session same-worktree `agent.status.changed` (`state === "done"`)
- `notifications:show`: one-time alert on opt-in `idle|pass -> fail` transition
- `settings:own`: user-configurable `autoUpdateMode` (`"patch"` | `"all"` | `"off"`, default `"patch"`) and `autoSyncPlugin` (boolean, default `true`)

## Auto-Bootstrap & Dual Auto-Sync Disclosure
> Enabling this plugin downloads SHA-256 verified RigLock release archives from `https://github.com/Wilson1030/riglock/releases` into `~/.riglock/app` when no existing RigLock installation is found (`RIGLOCK_APP_DIR`, `~/.riglock/app`, or `PATH`), and keeps the managed core updated per your `autoUpdateMode` setting (`patch` default: silent same `major.minor` patches with 1-click panel upgrade for cross-minor/major; `all`: silent all stable releases; `off`: disabled).
>
> When `autoSyncPlugin` is enabled (default `true`), the worker also schedules a detached trampoline script at `~/.riglock/run/plugin-sync-runner.mjs` (never inside a Git working tree, `cwd: os.homedir()`, `windowsHide: true`, no shell) to run `orca plugin update <pluginKey> --json` on a 24h cooldown with a restart-loop guard and a 3-consecutive-failure circuit breaker. If Orca returns `exit 3` (`approval_required`), the existing plugin continues running untouched and the panel surfaces a non-blocking banner with the exact `--approve` command for user confirmation.
>
> The plugin **never** silently mutates your Git repositories, Git hooks, or system `PATH`, and **never** installs system Python automatically (if Python >= 3.10 is missing, the panel shows an install guide). It strictly honors `RIGLOCK_NO_AUTO_UPDATE=1`, `RIGLOCK_NO_UPDATE_CHECK=1`, `RIGLOCK_NO_AUTO_BOOTSTRAP=1`, `CI=1`, `GITHUB_ACTIONS=1`, and `~/.riglock/update_state.json` `pinned_version` / `update_check: false`.

## Behavior
- **Zero CLI on idle, focus switch, panel open, or same-workspace terminal changes.**
- **Explicit Refresh** runs `riglock snapshot --repo <root> --json` (5s timeout, 2 MiB cap, `shell: false`, scrubbed env).
- **Collaboration & Ledger** (collapsible) passes `--details` on first expand and displays independent `observed_at` and `source_status` values.
- **Local HTML Report** runs `riglock stats --repo <root> --json --html <private-temp-file>` only on click, accepts only exit `0` + `ledger_verified: true`, deletes temp files immediately, and reveals a separate **Save HTML…** button calling `files.saveAs`.
- **Fixed HTTPS links** (user click only): Star RigLock on GitHub and Install Full RigLock release page (`v0.6.0`).
