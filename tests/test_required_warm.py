import contextlib
import io
import json
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from tmf.cli import main
from tmf.derive import derive_claims_for_path
from tmf.extract import FunctionInterfaces, extract_functions, function_interface
from tmf.git import GitRepo
from tmf.ids import stable_file_claim_id
from tmf.store import Store
from tmf.warm import WarmFileTimeoutError, required_path_failures, warm_repo


class RequiredWarmTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        subprocess.run(["git", "init", "-q", "-b", "master", str(self.root)], check=True)
        self.code = "def example(a):\n    x = a\n    y = x\n    z = y\n    return z\n"
        (self.root / "a.py").write_text(self.code)
        (self.root / "b.py").write_text(self.code)
        subprocess.run(["git", "add", "."], cwd=self.root, check=True)
        subprocess.run(["git", "-c", "user.name=Test", "-c", "user.email=test@example.invalid",
                        "commit", "-qm", "fixture"], cwd=self.root, check=True)

    def run_warm(self, *paths):
        args = ["warm", "--repo", str(self.root)]
        for path in paths:
            args.extend(["--require-path", path])
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            code = main(args)
        return code, json.loads(out.getvalue())

    def test_timeout_does_not_count_as_warmed_and_can_resume(self):
        def derive(repo, path):
            if path == "b.py":
                raise WarmFileTimeoutError("timeout")
            return derive_claims_for_path(repo, path)

        with mock.patch("tmf.warm._derive_claims_with_timeout", side_effect=derive):
            code, result = self.run_warm()
            self.assertEqual(code, 0)
            self.assertEqual(result["coverage"], "partial")
            self.assertNotIn("required_path_failures", result)
            code, result = self.run_warm("a.py")
            self.assertEqual(code, 0)
            self.assertIn("b.py", result["failed_files"])
            code, result = self.run_warm("a.py", "b.py")
            self.assertEqual(code, 1)
            self.assertEqual(result["required_path_failures"], {"b.py": "timeout"})
            self.assertIn("retry", result)
        code, result = self.run_warm("a.py", "b.py")
        self.assertEqual((code, result["coverage"], result["derived"]), (0, "complete", 1))
        self.assertEqual(self.run_warm("a.py", "b.py")[1]["derived"], 0)

    def test_unknown_file_even_with_complete_coverage(self):
        code, result = self.run_warm("missing.py")
        self.assertEqual((code, result["coverage"]), (1, "complete"))
        self.assertIn("missing.py", result["required_path_failures"])

    def test_missing_claim_and_changed_source(self):
        result = warm_repo(self.root)
        Store(self.root).claim_path(stable_file_claim_id("a.py")).unlink()
        (self.root / "b.py").write_text(self.code + "# new\n")
        errors = required_path_failures(self.root, ["a.py", "b.py"], result)
        self.assertIn("claim", errors["a.py"])
        self.assertIn("changed", errors["b.py"])

    def test_single_interface_index_per_file_including_contracts(self):
        (self.root / "a.py").write_text(self.code + self.code.replace("example", "next_fn"))
        with mock.patch("tmf.derive.FunctionInterfaces", wraps=FunctionInterfaces) as index, \
                mock.patch("tmf.extract.FunctionInterfaces", side_effect=AssertionError("reparsed")):
            claims = derive_claims_for_path(GitRepo(self.root), "a.py")
            self.assertEqual(index.call_count, 1)
            self.assertEqual(sum(c.scope == "function" for c in claims), 2)
            self.assertEqual(sum(c.scope == "contract" for c in claims), 2)

    def test_nested_async_and_repeated_names_use_exact_source_and_line(self):
        src = ("class A:\n    async def f(self, x):\n        def g(y): return y\n"
               "        return g(x)\n    def f(self, z): return z\n")
        idx = FunctionInterfaces(src)
        f, g, h = extract_functions("a.py", src)
        self.assertTrue(function_interface(src, f, index=idx)["is_async"])
        self.assertIn("g(y)", function_interface(src, g, index=idx)["signature"])
        self.assertIn("z", function_interface(src, h, index=idx)["signature"])
        changed = src.replace("z", "k")
        self.assertIn("k", function_interface(changed, h, index=idx)["signature"])
