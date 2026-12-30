# `orca-riglock`

First-party thin shell plugin for [Orca](https://github.com/stablyai/orca-community-plugins) implementing **RigLock Stage 3 Step 3.2**.

## Thin-Shell Contract

`orca-riglock` contains **zero duplicated gate or verification logic**. It is a pure read-only presentation and lifecycle shell that consumes:

- `riglock check --repo <repo> --format json` (`riglock-envelope-v1`)
- `riglock stats --repo <repo> --json` (`ledger_verified`, 4 verifiable KPIs)
- `riglock hotspots --repo <repo> --limit 5 --json` (`riglock-hotspots-v1`)
- `riglock pack list --repo <repo> --json` (Failure Packs / Shadow Gate mode)
- `riglock claim list --repo <repo> --json` (active repo/issue Scope Claims)
- `riglock land list --repo <repo> --json` (single-writer merge queue entries)
- Bounded read-only tails of `<state_root>/<repo>-<hash>/checks/events.jsonl` and `failures.jsonl`

All status values fail closed to `UNMEASURED` on malformed JSON, schema mismatch, missing envelope, subprocess error, or timeout.

## UI Surface

- **1 Status-Bar Chip** (`src/statusChip.ts`): `PASS`, `FAIL`, `BLOCKED`, `AUDIT_REQUIRED`, or `UNMEASURED` derived strictly from `riglock-envelope-v1`, with click-to-refresh and open-panel actions.
- **4 Right-Panel Cards** (`src/cards.ts`):
  1. **Gate & Acceptance State**: envelope status, coverage summary, active `Oracle-Direct` / Pre-Write capsule or independent audit status, plus active `riglock land` and Scope Claim badges.
  2. **4 Verifiable KPIs**: `ledger_verified`, first-pass rate, recurrence rate, gate catch rate, and median check latency.
  3. **Failure Ratchet & Hotspots Top 5**: `failures.jsonl` `needs_gate: true` alerts and `riglock hotspots --json` Top 5.
  4. **Gate Health & Shadow Incubator**: Failure Pack modes (`shadow` / `enforce`), `events.jsonl` tail summary, and `ledger_verified` integrity badge.
- **Silent Lifecycle Hook** (`src/hooks.ts`): non-blocking async `spawn` runner with bounded timeouts, coalesced overlapping triggers, and strict allowlisted environment scrubbing.

## Permissions

| Permission | Scope | Purpose |
| --- | --- | --- |
| `process:exec` | Read-only `riglock` CLI subcommands | Refresh envelope, KPIs, hotspots, packs, claims, and land queue |
| `fs:read` | RigLock state dir (`events.jsonl`, `failures.jsonl`) | Bounded tail read for Cards 3 and 4 |
| `ui:statusBar` | Single chip | Display live gate/acceptance state |
| `ui:rightPanel` | 4 cards | Display structured RigLock telemetry |
| `hooks:lifecycle` | Silent read-only refresh | Refresh on workspace/git/task lifecycle events |

No network requests, no credential access, no repo writes, and zero external npm runtime dependencies.

## Install & Development

From the repository root (where `typescript` and `@types/node` are installed):

```sh
# Build plugin entry (outputs plugins/orca-riglock/dist/)
npm --prefix plugins/orca-riglock run build

# Strict typecheck (src + tests)
npx tsc -p plugins/orca-riglock/tsconfig.json --noEmit
npx tsc -p plugins/orca-riglock/tsconfig.test.json --noEmit

# Compile and run Node test suite
npx tsc -p plugins/orca-riglock/tsconfig.test.json && node --test plugins/orca-riglock/dist/test-build/test/plugin.test.js
```

To install into Orca locally, point Orca at `plugins/orca-riglock/` after running `build` (ensure `riglock` is available on `PATH` or configured via `cliCommand`).

Note: `riglock check` accepts `--format json` (canonical `riglock-envelope-v1`); `stats`, `hotspots`, `pack list`, `claim list`, and `land list` accept `--json`.
