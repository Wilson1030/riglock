"""Resolve exact host tuples and reject unverified admission."""
from typing import Any
import re


def identity(record: object) -> dict[str,str]:
    fields = ("provider", "agent", "model", "effort")
    if not isinstance(record, dict) or record.get("enabled", True) is not True:
        raise ValueError("Unavailable role or missing receipt")
    if not all(isinstance(record.get(k), str) and record[k].strip() for k in fields):
        raise ValueError("Incomplete routing identity")
    return {k: record[k] for k in fields}


def resolve(role: str, config: dict[str, Any], available: list[Any], override: dict[str, Any] | None = None, project: dict[str, Any] | None = None) -> dict[str, Any]:
    key = "TIER_" + role.upper().removeprefix("TIER_")
    base = config.get("model_tiers", {}).get(key)
    if not isinstance(base, dict) or not base.get("role") or base.get("enabled", True) is not True:
        raise ValueError("Disabled or unknown role")
    source = "manifest"
    primary = base
    if override is None and project and key in project:
        primary = project[key]
        if primary != config.get("authorized_project_routes", {}).get(key):
            raise ValueError("Unauthorized project route")
        source = "project"
    reason: str | None = ""
    if override is not None:
        reason = override.get("reason") if isinstance(override, dict) else None
        if not isinstance(reason, str) or not reason.strip():
            raise ValueError("Explicit override needs a reason")
        choices = [("override", override)]
    else:
        choices = [(source, primary)]
        if source == "project":
            choices.append(("manifest", base))
        choices.extend(("fallback", item) for item in config.get("authorized_fallbacks", {}).get(key, []))
    catalog = [identity(item) for item in available]
    for source, item in choices:
        route = identity(item)
        if route in catalog:
            return dict(route, tier=key, role=base["role"], source=source, reason=reason)
    raise ValueError("No authorized available tuple")


def admit(expected: dict[str, Any], actual: dict[str, Any], dispatch_id: str | None = None) -> None:
    if identity(expected) != identity(actual) or not expected.get("tier") or expected["tier"] != actual.get("tier"):
        raise ValueError("Routing mismatch")
    if dispatch_id is not None and (not dispatch_id.strip() or actual.get("dispatchId") != dispatch_id):
        raise ValueError("Missing or stale admission receipt")


def check_pins(pins: dict[str, Any], routes: dict[str, Any]) -> None:
    for key, pin in pins.items():
        admit(routes.get(key, {}), pin)


def inspect_instructions(raw: bytes, enabled: bool) -> tuple[bytes,list[int]]:
    start, end = b"<!-- riglock:begin -->", b"<!-- riglock:end -->"
    fenced = False
    for line in raw.splitlines():
        if line.lstrip().startswith((b"```", b"~~~")):
            fenced = not fenced
        if fenced and (start in line or end in line):
            enabled = False
    if enabled and (start in raw or end in raw):
        if raw.count(start) != 1 or raw.count(end) != 1 or raw.index(end) < raw.index(start):
            raise ValueError("Ambiguous managed boundaries")
        newline = b"\r\n" if b"\r\n" in raw else b"\n"
        workflow = (b"Classify routine review as VERIFY and high risk or escalation as AUDIT. "
                    b"Run python -m riglock.harnesses.ped_dispatch --role ROLE before dispatch.")
        raw = raw[:raw.index(start)+len(start)] + newline + workflow + newline + raw[raw.index(end):]
    pattern = rb"(?i)(?:--(?:agent|model|effort)\b|(?:agent|provider|model|effort)\s*[:=]|gpt-\d|claude-|gemini-)"
    return raw, [i for i,line in enumerate(raw.splitlines(),1) if re.search(pattern,line)]
