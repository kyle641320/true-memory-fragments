import json
import unittest
from unittest.mock import patch

from tmf.locator_server import McpService as Locator
from tmf.mcp_server import McpService as Default


def size(obj):
    return len(json.dumps(obj, ensure_ascii=False, sort_keys=True))


def example():
    return {"question": "计价 rate", "max_chars": 1200, "coverage": "partial",
            "view": "thin_context", "truncated": False, "relations": [],
            "claims": [{"id": kind, "scope": kind, "qualname": "rate",
                        "anchors": [{"path": "price.py", "line_start": 4, "line_end": 9}],
                        "claim": "价" * 1200} for kind in ("contract", "function")]}


class ContextAnchors(unittest.TestCase):
    def response(self, cls, payload, budget):
        service = object.__new__(cls)
        with patch.object(cls, "_context_payload", return_value={**payload, "max_chars": budget}):
            out = service.tmf_context(payload["question"], budget)
        self.assertLessEqual(size(out), budget)
        return out

    def test_more_room_does_not_drop_the_function(self):
        for cls in (Locator, Default):
            with self.subTest(service=cls.__module__):
                payload = example()
                for budget in (1200, 1600, 2000, 3000):
                    out = self.response(cls, payload, budget)
                    self.assertEqual([c["scope"] for c in out["claims"]], ["contract", "function"], budget)
                    for c in out["claims"]:
                        self.assertEqual(c.get("anchor") or c["anchors"][0], payload["claims"][0]["anchors"][0])
                        if c.get("stub"):
                            self.assertEqual(c["expand"], "tmf_explain")
                            self.assertEqual(c["claim_id"], c["scope"])
                    if budget == 2000:
                        self.assertNotIn("stub", out["claims"][0])
                self.assertEqual(out, {**example(), "max_chars": 3000})
                self.assertEqual(payload, example())

    def test_notice_and_index_position_warning_survive(self):
        payload = example()
        payload.update(source_notices=[{"status": "source_changed", "path": "price.py"}],
                       position_hint="Indexed position only")
        for cls in (Locator, Default):
            for budget in (180, 600, 1200, 1600):
                out = self.response(cls, payload, budget)
                self.assertEqual(out["source_notices"][0]["status"], "source_changed")
                if out["claims"]:
                    self.assertEqual(out["position_hint"], payload["position_hint"])

    def test_full_row_shorter_than_stub_is_not_lost(self):
        payload = example()
        payload["claims"].insert(0, {"id": "tiny", "scope": "file"})
        for cls in (Locator, Default):
            out = self.response(cls, payload, 260)
            self.assertEqual(out["claims"], [payload["claims"][0]])

    def test_richer_first_hit_or_relations_cannot_displace_top_pair(self):
        payload = example()
        payload["relations"] = [{"kind": "calls", "edge_id": str(i), "endpoint_hints": {"note": "x" * 450}}
                                for i in range(3)]
        payload["claims"].append({"id": "other", "scope": "class", "claim": "c" * 800})
        for cls in (Default, Locator):
            service = object.__new__(cls)
            with patch.object(cls, "_context_payload", side_effect=lambda q, b: {**payload, "max_chars": b}):
                for budget in range(700, 4201):
                    out = service.tmf_context(payload["question"], budget)
                    self.assertLessEqual(size(out), budget)
                    self.assertEqual([r["scope"] for r in out["claims"][:2]], ["contract", "function"])

    def test_lower_ranks_do_not_replace_useful_details(self):
        payload = example()
        payload["claims"].extend({"id": str(i), "claim": "z" * 1000} for i in range(6))
        for cls in (Default, Locator):
            out = self.response(cls, payload, 3000)
            self.assertEqual(out["claims"][:2], payload["claims"][:2])
