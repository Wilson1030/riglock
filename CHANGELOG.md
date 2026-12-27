# Changelog

## 0.3.3

- CI runs strict mypy across the full Python repository, including scripts and tests.
- Doctor reports missing ruff, mypy, pytest and tsc with installation commands. Missing optional tools are marked as skipped. Policy-required tools fail doctor and the gate when missing.
- RigLock still runs on the Python standard library.
