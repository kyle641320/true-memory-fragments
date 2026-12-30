import json
import subprocess
import tempfile
import unittest
from pathlib import Path

from tmf.explain import render_reviewer_text
from tmf.ids import stable_declaration_claim_id, stable_function_claim_id, stable_java_node_claim_id
from tmf.java_extract import JAVA_DEGRADE_HINT, java_status
from tmf.locator_server import McpService as Locator
from tmf.mcp_server import McpService as Default
from tmf.retrieve import refresh_path
from tmf.store import Store
from tmf.warm import warm_repo


SOURCE = "MS_PER_SECOND = 1000\n\ndef as_seconds(ms):\n    return ms / MS_PER_SECOND\n"
FN = stable_function_claim_id("duration.py", "as_seconds")
DECL = stable_declaration_claim_id("duration.py", "MS_PER_SECOND")


class DirectReadStatus(unittest.TestCase):
    def project(self, text=SOURCE, **extra_files):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.src = self.root / "duration.py"
        self.src.write_text(text)
        for name, body in extra_files.items():
            (self.root / name).write_text(body)
        for args in (["init", "-q", "-b", "main"], ["add", "duration.py", *extra_files]):
            subprocess.run(["git", *args], cwd=self.root, check=True)
        warm_repo(self.root)

    def clients(self):
        locator = Locator(self.root, load_assist_provider=False)
        self.addCleanup(locator.close)
        return (Default(self.root), locator)

    def test_constant_change_and_restore(self):
        self.project()
        for client in self.clients():
            with self.subTest(client=type(client)):
                for value, state in [(1000, "fresh"), (2000, "stale"), (1000, "fresh")]:
                    self.src.write_text(SOURCE.replace("1000", str(value)))
                    view = client.tmf_explain(FN)["claim"]
                    self.assertTrue(view["fresh"])
                    self.assertEqual(view["reads"][0]["target_id"], DECL)
                    self.assertEqual(view["reads"][0]["target_status"], state)
                    self.assertEqual(view["direct_reads_status"], state)
                    if state == "stale":
                        self.assertEqual(view["action_hint"], "recheck_direct_reads_in_source")
                        self.assertEqual(view["reads"][0]["anchor"]["line_start"], 1)
                    else:
                        self.assertEqual(view["action_hint"], "can_use_with_source_anchor_for_precision")

    def test_warning_reaches_retrieve_full_and_budgeted_context(self):
        self.project()
        self.src.write_text(SOURCE.replace("1000", "2000"))
        for client in self.clients():
            with self.subTest(client=type(client)):
                full = client.tmf_explain(FN, full=True)["claim"]
                self.assertEqual(full["graph"]["reads"][0]["target_status"], "stale")
                self.assertNotIn("target_status", full["claim_record"]["body"]["graph"]["reads"][0])
                row = next(c for c in client.tmf_retrieve("as_seconds")["claims"] if c["id"] == FN)
                self.assertEqual(row["direct_reads_status"], "stale")
                for budget in (1200, 1600, 3000):
                    out = client.tmf_context("as_seconds", budget)
                    self.assertLessEqual(len(json.dumps(out, ensure_ascii=False)), budget)
                    row = next(c for c in out["claims"] if c.get("claim_id", c.get("id")) == FN)
                    self.assertEqual(row["direct_reads_status"], "stale")

    def test_missing_declaration_record_is_not_fresh(self):
        self.project()
        Store(self.root).claim_path(DECL).unlink()
        for client in self.clients():
            view = client.tmf_explain(FN)["claim"]
            self.assertTrue(view["fresh"])
            self.assertEqual(view["direct_reads_status"], "unverified")
            self.assertEqual(view["action_hint"], "recheck_direct_reads_in_source")

    def test_stale_edge_without_embedded_preview_is_visible(self):
        self.project()
        store = Store(self.root)
        fn = store.get_claim(FN)
        fn.body["graph"].pop("reads")
        store.put_claim(fn)
        self.src.write_text(SOURCE.replace("1000", "2000"))
        for client in self.clients():
            view = client.tmf_explain(FN)["claim"]
            self.assertEqual(view["direct_reads_status"], "stale")
            self.assertEqual(view["reads"][0]["edge_status"], "stale")
            self.assertEqual(view["reads"][0]["target_qualname"], "MS_PER_SECOND")

    def test_imported_target_refresh_does_not_repair_an_old_read_edge(self):
        self.project(SOURCE.replace("MS_PER_SECOND = 1000", "from units import MS_PER_SECOND"),
                     **{"units.py": "MS_PER_SECOND = 1000\n"})
        (self.root / "units.py").write_text("MS_PER_SECOND = 2000\n")
        for client in self.clients():
            read = client.tmf_explain(FN)["claim"]["reads"][0]
            self.assertEqual(read["target_status"], "stale")
            self.assertEqual(read["anchor"]["path"], "units.py")
            self.assertEqual(read["anchor"]["line_start"], 1)
        refresh_path(self.root, "units.py")
        for client in self.clients():
            view = client.tmf_explain(FN)["claim"]
            self.assertTrue(view["fresh"])
            self.assertEqual(view["reads"][0]["target_status"], "fresh")
            self.assertEqual(view["reads"][0]["edge_status"], "stale")
            self.assertEqual(view["direct_reads_status"], "stale")
            self.assertEqual(view["action_hint"], "recheck_direct_reads_in_source")
        refresh_path(self.root, "duration.py")
        for client in self.clients():
            self.assertEqual(client.tmf_explain(FN)["claim"]["direct_reads_status"], "fresh")

    def test_other_declaration_and_line_move_do_not_report_a_value_change(self):
        self.project("OTHER = 1\n" + SOURCE)
        self.src.write_text("\nOTHER = 2\n" + SOURCE)
        for client in self.clients():
            view = client.tmf_explain(FN)["claim"]
            self.assertTrue(view["fresh"])
            self.assertEqual(view["direct_reads_status"], "fresh")
            self.assertEqual(view["reads"][0]["anchor"]["line_start"], 2)
            self.assertEqual(view["reads"][0]["anchor_basis"], "indexed")

    def test_parameter_shadows_global_without_warning(self):
        text = SOURCE.replace("(ms)", "(ms, MS_PER_SECOND)")
        self.project(text)
        self.src.write_text(text.replace("1000", "2000"))
        for client in self.clients():
            view = client.tmf_explain(FN)["claim"]
            self.assertFalse(view["reads"])
            self.assertNotIn("direct_reads_status", view)
            self.assertEqual(view["action_hint"], "can_use_with_source_anchor_for_precision")

    def test_unresolved_load_is_not_a_checked_declaration(self):
        self.project(SOURCE.replace("ms / MS_PER_SECOND", "ms / UNKNOWN"))
        for client in self.clients():
            view = client.tmf_explain(FN)["claim"]
            self.assertFalse(view["reads"])
            self.assertEqual(view["direct_reads_status"], "unverified")

    def test_untrusted_or_mismatched_target_is_not_fresh(self):
        self.project()
        path = Store(self.root).claim_path(DECL)
        original = path.read_text()
        for case in ("foreign", "wrong_path", "no_hash"):
            data = json.loads(original)
            if case == "foreign":
                data["body"]["source_provenance"] = {"trust": "unverified_foreign"}
            elif case == "wrong_path":
                data["bindings"][0]["path"] = "not_the_right_path.py"
            else:
                data["bindings"][0]["fn_hash"] = None
            path.write_text(json.dumps(data))
            for client in self.clients():
                with self.subTest(case=case, client=type(client)):
                    view = client.tmf_explain(FN)["claim"]
                    self.assertEqual(view["direct_reads_status"], "unverified")
                    self.assertEqual(view["reads"][0]["target_status"], "unverified")

    def test_many_call_edges_do_not_hide_an_old_read_edge(self):
        source = SOURCE.replace("MS_PER_SECOND = 1000", "from units import MS_PER_SECOND")
        callers = "".join(f"\ndef caller_{i}(): return as_seconds(1)\n" for i in range(128))
        self.project(source + callers, **{"units.py": "MS_PER_SECOND = 1000\n"})
        (self.root / "units.py").write_text("MS_PER_SECOND = 2000\n")
        refresh_path(self.root, "units.py")
        store = Store(self.root)
        self.assertEqual(len(store.index.edge_ids(FN, {"calls"}, 130)), 128)
        for client in self.clients():
            view = client.tmf_explain(FN)["claim"]
            self.assertEqual(view["reads"][0]["target_status"], "fresh")
            self.assertEqual(view["direct_reads_status"], "stale")

    def test_changed_import_is_not_proof_of_the_old_link(self):
        text = SOURCE.replace("MS_PER_SECOND = 1000", "from units import MS_PER_SECOND")
        self.project(text, **{"units.py": "MS_PER_SECOND = 1000\n",
                             "other.py": "MS_PER_SECOND = 2000\n"})
        self.src.write_text(text.replace("from units", "from other"))
        for client in self.clients():
            view = client.tmf_explain(FN)["claim"]
            self.assertTrue(view["fresh"])
            self.assertEqual(view["reads"][0]["target_status"], "fresh")
            self.assertEqual(view["direct_reads_status"], "unverified")
            self.assertEqual(view["action_hint"], "recheck_direct_reads_in_source")

    def test_missing_read_edge_does_not_certify_the_link(self):
        self.project()
        store = Store(self.root)
        for key in store.index.edge_ids(FN, {"reads"}, 128):
            store.delete_claim(key)
        for client in self.clients():
            view = client.tmf_explain(FN)["claim"]
            self.assertEqual(view["reads"][0]["target_status"], "fresh")
            self.assertEqual(view["direct_reads_status"], "unverified")

    def test_compact_warning_and_reviewer_text_locate_the_declaration(self):
        self.project()
        self.src.write_text(SOURCE.replace("1000", "2000"))
        for client in self.clients():
            out = client.tmf_context("as_seconds", 1200)
            row = next(c for c in out["claims"] if c.get("claim_id", c.get("id")) == FN)
            self.assertEqual(row["reads"][0]["target_qualname"], "MS_PER_SECOND")
            self.assertEqual(row["reads"][0]["anchor"]["line_start"], 1)
            self.assertEqual(row["action_hint"], "recheck_direct_reads_in_source")
        text = render_reviewer_text(self.clients()[0].tmf_explain(FN, full=True)["claim"])
        self.assertIn("direct_reads_status: stale", text)
        self.assertIn("MS_PER_SECOND", text)
        self.assertIn("duration.py:1", text)

    def test_ordinary_imported_callable_is_not_a_declaration_warning(self):
        self.project("from helpers import convert\n\ndef as_seconds(ms):\n    return convert(ms)\n",
                     **{"helpers.py": "def convert(ms): return ms / 1000\n"})
        for client in self.clients():
            view = client.tmf_explain(FN)["claim"]
            self.assertFalse(view["reads"])
            self.assertNotIn("direct_reads_status", view)
            self.assertEqual(view["action_hint"], "can_use_with_source_anchor_for_precision")

    @unittest.skipUnless(java_status().available, JAVA_DEGRADE_HINT)
    def test_method_reading_a_field_uses_the_same_status(self):
        text = "class Units { int rate = 10; int run() { return this.rate; } }"
        self.project(**{"Units.java": text})
        method = stable_java_node_claim_id("Units.java", "Units.run", "method")
        (self.root / "Units.java").write_text(text.replace("10", "20"))
        for client in self.clients():
            view = client.tmf_explain(method)["claim"]
            self.assertTrue(view["fresh"])
            self.assertEqual(view["direct_reads_status"], "stale")
            self.assertEqual(view["reads"][0]["target_status"], "stale")
            self.assertEqual(view["reads"][0]["target_qualname"], "Units.rate")

    def test_weak_function_trust_is_not_upgraded_by_the_read_hint(self):
        self.project()
        store = Store(self.root)
        fn = store.get_claim(FN)
        fn.evidence = "inferred"
        store.put_claim(fn)
        self.src.write_text(SOURCE.replace("1000", "2000"))
        for client in self.clients():
            view = client.tmf_explain(FN)["claim"]
            self.assertEqual(view["direct_reads_status"], "stale")
            self.assertEqual(view["action_hint"], "treat_as_hint_read_source_before_acting")

    def test_unchecked_tail_cannot_be_reported_as_all_fresh(self):
        names = [f"RATE_{i}" for i in range(129)]
        self.project("".join(f"{name} = 1\n" for name in names)
                     + "def as_seconds(ms):\n    return " + " + ".join(names) + "\n")
        for client in self.clients():
            view = client.tmf_explain(FN)["claim"]
            self.assertEqual(view["direct_reads_status"], "unverified")
            self.assertEqual(view["action_hint"], "recheck_direct_reads_in_source")
            full = client.tmf_explain(FN, full=True)["claim"]
            reads = full["graph"]["reads"]
            self.assertEqual(len(reads), 129)
            self.assertEqual(sum(r["target_status"] == "unverified" for r in reads), 1)

    def test_unbound_edge_does_not_certify_a_fresh_target(self):
        self.project()
        store = Store(self.root)
        edge = store.get_claim(store.index.edge_ids(FN, {"reads"}, 1)[0])
        edge.bindings.clear()
        store.put_claim(edge)
        for client in self.clients():
            view = client.tmf_explain(FN)["claim"]
            self.assertEqual(view["reads"][0]["target_status"], "fresh")
            self.assertEqual(view["direct_reads_status"], "unverified")

    def test_stale_function_keeps_primary_warning(self):
        self.project()
        self.src.write_text(SOURCE.replace("1000", "2000").replace(" / ", " // "))
        for client in self.clients():
            view = client.tmf_explain(FN)["claim"]
            self.assertFalse(view["fresh"])
            self.assertEqual(view["action_hint"], "degrade_to_source_or_rederive")

    def test_sixth_read_visible_even_in_locator_preview(self):
        names = [f"RATE_{i}" for i in range(6)]
        text = "".join(f"{name} = 1\n" for name in names) + "def as_seconds(ms):\n    return " + " + ".join(names) + "\n"
        self.project(text)
        client = self.clients()[1]
        sixth = client.tmf_explain(FN, full=True)["claim"]["graph"]["reads"][5]["target_qualname"]
        self.src.write_text(text.replace(f"{sixth} = 1", f"{sixth} = 2"))
        view = client.tmf_explain(FN)["claim"]
        self.assertEqual(view["reads_count"], 6)
        self.assertEqual(len(view["reads"]), 5)
        self.assertEqual(view["reads"][0]["target_qualname"], sixth)
        self.assertEqual(view["reads"][0]["target_status"], "stale")
