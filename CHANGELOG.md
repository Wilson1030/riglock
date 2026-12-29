# Changelog

## 0.5.1

- Forward `pack`, `hotspots`, `policy`, and `detect` subcommands in the Node CLI wrapper (`src/index.ts`, `src/python.ts`, PR #33 by `@y0ungsavage`).
- Stream `pack` and `hotspots` via inherited stdio to avoid `ENOBUFS` on large JSON reports.
- Preserve `RIGLOCK_HMAC_KEY_FILE` / `PED_HMAC_KEY_FILE` overrides for `policy authorize` and secret-free API-key presence detection for `detect`.
- Escape `%` in `pack --help` (`FP == 0%%`) so help output renders cleanly (`riglock/cli.py`).
- Add Node CLI parity tests in `tests/test_node_cli_parity.py`.

## 0.5.0

- Pre-Write Contract Capsule in `riglock/tasks/contract_capsule.py` for Oracle-Direct proof chains.
- Shadow Gate historical replay incubator in `riglock/tasks/shadow_gate.py` with four built-in Failure Packs in `riglock/tasks/failure_packs.py`.
- Zero-token Project DNA cold-start in `riglock/tasks/project_dna.py`, `riglock hotspots`, and a 3-layer progressive CLI layout in `riglock/cli.py`.
- Orthogonal dispatch policy in `riglock/dispatch_policy.py` with 429 cooldown circuit breaker, KV-cache prefix alignment, and vendor-neutral `handoff_capsule.json` export.
- Fail-closed `auto_update=False` default in `riglock/selfupdate.py` and `riglock/updater.py`, with Stage 2 coverage in `tests/test_stage2.py`.

## 0.4.0

- Sub-second incremental checks via `riglock/harnesses/symbol_graph.py` and `riglock/harnesses/tree_index.py`, reusing unchanged check results with an index generation guard and pinned staged paths/blobs.
- Three-state mutation testing in `riglock/harnesses/mutation_probe.py` with isolated probes and discovered mutation target verification, plus `check --fix` for removing staged Python narration comments and rechecking.
- Hash-chained signed event ledger in `riglock/events.py` (`events.jsonl`), exposed via `riglock stats --json`.
- `riglock invariant draft --from-failure` command to draft invariants from recorded failures.
- Slimmed worker prompts in `riglock/tasks/prompt.py` and added cross-OS adversarial coverage in `tests/test_stage1.py`.

## 0.3.3

- CI runs strict mypy across the full Python repository, including scripts and tests.
- Doctor reports missing ruff, mypy, pytest and tsc with installation commands. Missing optional tools are marked as skipped. Policy-required tools fail doctor and the gate when missing.
- RigLock still runs on the Python standard library.
