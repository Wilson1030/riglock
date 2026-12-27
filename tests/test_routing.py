import pytest
from riglock.routing import resolve, admit, check_pins, inspect_instructions

A = dict(provider="p",agent="host", model="a", effort="medium")
B = dict(A, model="b")
CFG = {"model_tiers":{"TIER_VERIFY":dict(A,role="review"),"TIER_AUDIT":dict(A,role="audit",effort="high")}}


def test_resolution() -> None:
    assert resolve("verify", CFG, [A,B])["model"] == "a"
    assert resolve("verify", CFG, [A,B], dict(B,reason="user"))["reason"] == "user"
    with pytest.raises(ValueError):
        resolve("verify", CFG, [B])
    allowed = dict(CFG, authorized_fallbacks={"TIER_VERIFY":[B]})
    assert resolve("verify", allowed, [B])["source"] == "fallback"
    for override in [B,dict(A,reason="user")]:
        with pytest.raises(ValueError):
            resolve("verify", allowed, [B], override)
    project = {"TIER_VERIFY":B}
    with pytest.raises(ValueError):
        resolve("verify", CFG, [A,B], project=project)
    trusted = dict(CFG,authorized_project_routes=project)
    assert resolve("verify", trusted, [A,B], project=project)["model"] == "b"
    assert resolve("verify", trusted, [A,B], dict(A,reason="current"),project)["model"] == "a"


def test_admission_and_upgrade() -> None:
    route = resolve("verify",CFG,[A])
    audit = resolve("audit",CFG,[dict(A,effort="high")])
    assert audit["effort"] == "high" and route["effort"] == "medium"
    for actual in [{}, dict(route,dispatchId="old"),dict(route,provider="x",dispatchId="d"),
                   dict(route,effort="high",dispatchId="d"),dict(route,tier="TIER_AUDIT",dispatchId="d")]:
        with pytest.raises(ValueError):
            admit(route, actual, "d")
    with pytest.raises(ValueError):
        admit(route, None, "d")  # type: ignore[arg-type]
    admit(route,dict(route,dispatchId="d"),"d")
    updated = resolve("verify",dict(model_tiers={"TIER_VERIFY":dict(B,role="review")}),[A,B])
    with pytest.raises(ValueError):
        admit(updated,route)
    with pytest.raises(ValueError):
        check_pins({"TIER_VERIFY":route},{"TIER_VERIFY":updated})


def test_owned_block() -> None:
    prefix = b"outside gpt-6.2-sol high\r\n"
    block = b"<!-- riglock:begin -->\r\nmodel: stale\r\n<!-- riglock:end -->"
    raw = prefix + block + b"\r\nuser"
    assert inspect_instructions(raw,False)[0] == raw
    result, conflicts = inspect_instructions(raw,True)
    assert result.startswith(prefix) and result.endswith(b"\r\nuser") and b"stale" not in result
    assert conflicts == [1]
    assert inspect_instructions(result,True)[0] == result
