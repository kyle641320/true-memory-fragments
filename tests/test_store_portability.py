"""Cross-platform regression tests for the public refresh and store paths."""

import hashlib
import multiprocessing
import os
from pathlib import Path
import socket
import subprocess
import tempfile
import unittest

from tmf.retrieve import refresh_path
from tmf.store import Store, _machine_hash


def _competing_writer(root, ready, acquired):
    store = Store(root)
    ready.set()
    with store.write_lock():
        acquired.set()


class StorePortabilityTests(unittest.TestCase):
    @unittest.skipUnless(os.name == "posix", "Preserve existing Unix cache identities")
    def test_existing_identity_is_unchanged(self):
        old = f"{socket.gethostname()}|{os.getuid()}"
        self.assertEqual(_machine_hash(), hashlib.sha256(old.encode()).hexdigest())

    def test_refresh_and_reopen(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            subprocess.run(["git", "init", "-b", "main", "-q"], cwd=root, check=True)
            path = root / "keys.py"
            path.write_text("def normalize(key):\n    return key.strip().lower()\n", encoding="utf-8")
            subprocess.run(["git", "add", "keys.py"], cwd=root, check=True)
            before = refresh_path(root, "keys.py")
            self.assertTrue(before.claims)
            path.write_text("def normalize(key):\n    return key.strip()\n", encoding="utf-8")
            after = refresh_path(root, "keys.py")
            self.assertTrue(after.claims)
            self.assertTrue(all(item.fresh for item in after.claims))
            self.assertFalse(Store(root).is_foreign_store())

    def test_contending_writer_waits_and_exception_releases_lock(self):
        ctx = multiprocessing.get_context("spawn")
        ready, acquired = ctx.Event(), ctx.Event()
        with tempfile.TemporaryDirectory() as tmp:
            store = Store(tmp)
            store.init()
            lock = store.root / ".lock"
            lock.write_bytes(b"keep")
            child = ctx.Process(target=_competing_writer, args=(tmp, ready, acquired))
            try:
                with self.assertRaisesRegex(RuntimeError, "writer failed"):
                    with store.write_lock():
                        child.start()
                        self.assertTrue(ready.wait(20), "child did not start")
                        self.assertFalse(acquired.wait(0.5), "overlapping writers")
                        raise RuntimeError("writer failed")
                self.assertTrue(acquired.wait(20), "lock was not released")
                child.join(10)
                self.assertEqual(child.exitcode, 0)
                self.assertEqual(lock.read_bytes(), b"keep")
            finally:
                if child.is_alive():
                    child.terminate()
                    child.join(10)
                child.close()


if __name__ == "__main__":
    unittest.main()
