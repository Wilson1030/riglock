# orca-riglock (v0.2.0)

Slim, read-only Orca plugin for RigLock (`riglock-snapshot-v1`), zero runtime npm dependencies.

## Breaking Changes (v0.1.0 -> v0.2.0)
- Removed `src/index.ts`, legacy `OrcaHostApi`, and `package.json` `dist/index.js` exports.
- Removed `src/stateReader.ts` Windows path-hashing and JSONL tailing (only `buildScrubbedEnv` remains in `src/cliRunner.ts`).
- Removed `src/cards.ts`, `src/hooks.ts` 6-way fan-out, and legacy `stats`/`hotspots`/`pack`/`claim`/`land` subprocess runners.
- Added `workspace:write` (strictly for safe `editor.open` on validated repo-relative paths) and `notifications:show` (strictly for opt-in single-session same-worktree `done` recheck transitions from known `idle|pass` to `fail`).
- Zero `contributes.hooks`, zero `terminal:send`, zero `storage:own`.

## Capabilities
- `workspace:read`: focus tracking and local workspace lookup
- `workspace:write`: `editor.open` only (plugin performs zero file writes)
- `agent:read`: opt-in single-session same-worktree `agent.status.changed` (`state === "done"`)
- `notifications:show`: one-time alert on opt-in `idle|pass -> fail` transition

## Behavior
- **Zero CLI on idle, focus switch, panel open, or same-workspace terminal changes.**
- **Explicit Refresh** runs `riglock snapshot --repo <root> --json` (5s timeout, 2 MiB cap, `shell: false`, scrubbed env).
- **Collaboration & Ledger** (collapsible) passes `--details` on first expand and displays independent `observed_at` and `source_status` values.
- **Local HTML Report** runs `riglock stats --repo <root> --json --html <private-temp-file>` only on click, accepts only exit `0` + `ledger_verified: true`, deletes temp files immediately, and reveals a separate **Save HTML…** button calling `files.saveAs`.
- **Fixed HTTPS links** (user click only): Star RigLock on GitHub and Install Full RigLock release page (`v0.6.0`).
