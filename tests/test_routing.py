import unittest

from riglock.routing import admit, check_pins, inspect_instructions, resolve

A = dict(provider="p", agent="host", model="a", effort="medium")
B = dict(A, model="b")
CFG = {"model_tiers": {"TIER_VERIFY": dict(A, role="review"), "TIER_AUDIT": dict(A, role="audit", effort="high")}}


class RoutingTests(unittest.TestCase):
    def test_resolution(self) -> None:
        self.assertEqual(resolve("verify", CFG, [A, B])["model"], "a")
        self.assertEqual(resolve("verify", CFG, [A, B], dict(B, reason="user"))["reason"], "user")
        with self.assertRaises(ValueError):
            resolve("verify", CFG, [B])
        allowed = dict(CFG, authorized_fallbacks={"TIER_VERIFY": [B]})
        self.assertEqual(resolve("verify", allowed, [B])["source"], "fallback")
        for override in [B, dict(A, reason="user")]:
            with self.assertRaises(ValueError):
                resolve("verify", allowed, [B], override)
        project = {"TIER_VERIFY": B}
        with self.assertRaises(ValueError):
            resolve("verify", CFG, [A, B], project=project)
        trusted = dict(CFG, authorized_project_routes=project)
        self.assertEqual(resolve("verify", trusted, [A, B], project=project)["model"], "b")
        self.assertEqual(resolve("verify", trusted, [A, B], dict(A, reason="current"), project)["model"], "a")

    def test_admission_and_upgrade(self) -> None:
        route = resolve("verify", CFG, [A])
        audit = resolve("audit", CFG, [dict(A, effort="high")])
        self.assertEqual(audit["effort"], "high")
        self.assertEqual(route["effort"], "medium")
        for actual in [
            {},
            dict(route, dispatchId="old"),
            dict(route, provider="x", dispatchId="d"),
            dict(route, effort="high", dispatchId="d"),
            dict(route, tier="TIER_AUDIT", dispatchId="d"),
        ]:
            with self.assertRaises(ValueError):
                admit(route, actual, "d")
        with self.assertRaises(ValueError):
            admit(route, None, "d")  # type: ignore[arg-type]
        admit(route, dict(route, dispatchId="d"), "d")
        updated = resolve("verify", dict(model_tiers={"TIER_VERIFY": dict(B, role="review")}), [A, B])
        with self.assertRaises(ValueError):
            admit(updated, route)
        with self.assertRaises(ValueError):
            check_pins({"TIER_VERIFY": route}, {"TIER_VERIFY": updated})

    def test_owned_block(self) -> None:
        prefix = b"outside gpt-6.2-sol high\r\n"
        block = b"<!-- riglock:begin -->\r\nmodel: stale\r\n<!-- riglock:end -->"
        raw = prefix + block + b"\r\nuser"
        self.assertEqual(inspect_instructions(raw, False)[0], raw)
        result, conflicts = inspect_instructions(raw, True)
        self.assertTrue(result.startswith(prefix))
        self.assertTrue(result.endswith(b"\r\nuser"))
        self.assertNotIn(b"stale", result)
        self.assertEqual(conflicts, [1])
        self.assertEqual(inspect_instructions(result, True)[0], result)
