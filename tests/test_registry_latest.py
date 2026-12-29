"""Offline cases: publishing a version is not proof it became latest."""
import copy
import io
import unittest
from contextlib import redirect_stderr
from unittest.mock import Mock

from scripts.verify_registry_latest import check_manifest, verify_latest


class RegistryLatestTest(unittest.TestCase):
    def setUp(self):
        self.version = "0.1.0rc17"
        self.manifest = {
            "name": "io.github.kyle641320/true-memory-fragments",
            "version": "0.1.0-release-candidate.17",
            "packages": [{
                "registryType": "pypi", "identifier": "true-memory-fragments",
                "version": self.version, "runtimeHint": "uvx",
                "runtimeArguments": [
                    {"type": "named", "name": "--with", "value": "true-memory-fragments[java]==0.1.0rc17"},
                    {"type": "positional", "value": "--from"},
                ],
            }],
        }
        self.meta = {"status": "active", "isLatest": True}
        self.response = {"server": copy.deepcopy(self.manifest),
                         "_meta": {"io.modelcontextprotocol.registry/official": self.meta}}

    def test_misaligned_local_pins_stop_before_network(self):
        fetch = Mock()
        with self.assertRaises(ValueError):
            verify_latest(self.manifest, "0.1.0rc18", fetch=fetch)
        self.manifest["version"] = "0.1.0-rc17"
        with self.assertRaises(ValueError):
            verify_latest(self.manifest, self.version, fetch=fetch)
        fetch.assert_not_called()

    def test_stable_version(self):
        self.manifest["version"] = "0.1.0"
        package = self.manifest["packages"][0]
        package["version"] = "0.1.0"
        package["runtimeArguments"][0]["value"] = "true-memory-fragments[java]==0.1.0"
        check_manifest(self.manifest, "0.1.0")

    def test_delayed_visibility(self):
        old = copy.deepcopy(self.response)
        old["server"]["version"] = "0.1.0-rc6"
        sleep = Mock()
        with redirect_stderr(io.StringIO()):
            verify_latest(self.manifest, self.version,
                          fetch=Mock(side_effect=[TimeoutError(), old, self.response]), sleep=sleep)
        self.assertEqual(sleep.call_count, 2)

    def assert_rejected(self):
        fetch = Mock(return_value=self.response)
        sleep = Mock()
        with redirect_stderr(io.StringIO()), self.assertRaises(SystemExit) as stop:
            verify_latest(self.manifest, self.version, fetch=fetch, sleep=sleep)
        self.assertTrue(stop.exception.code)
        self.assertEqual(fetch.call_count, 6)
        self.assertEqual(sleep.call_count, 5)

    def test_previous_latest(self):
        self.response["server"]["version"] = "0.1.0-rc6"
        self.assert_rejected()

    def test_wrong_package(self):
        self.response["server"]["packages"][0]["version"] = "0.1.0rc6"
        self.assert_rejected()

    def test_wrong_extra(self):
        self.response["server"]["packages"][0]["runtimeArguments"][0]["value"] = "true-memory-fragments[java]==0.1.0rc6"
        self.assert_rejected()

    def test_changed_command(self):
        self.response["server"]["packages"][0]["packageArguments"] = []
        self.assert_rejected()

    def test_inactive_or_unconfirmed(self):
        for state in ({"status": "deleted", "isLatest": True}, {"status": "active"},
                      {"status": "active", "isLatest": False}, {"status": "active", "isLatest": "true"}):
            with self.subTest(state=state):
                self.meta.clear()
                self.meta.update(state)
                self.assert_rejected()
