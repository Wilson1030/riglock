# Changelog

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
