import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from tmf import freshness as f
from tmf.git import GitRepo


class SpanReuseTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.repo = GitRepo(self.root)
        self.file = self.root / 'a.py'
        self.text = 'X = 1\nclass Cost:\n    pass\ndef one(): return 1\ndef two(): return 2\n'
        self.file.write_text(self.text)

    def test_reads_again_and_reuses_only_matching_source(self):
        with patch.object(f, 'extract_functions', wraps=f.extract_functions) as parse:
            a = f._current_fn_hash(self.repo, 'a.py', 'one')
            self.assertIsNotNone(a)
            self.assertIsNotNone(f._current_fn_hash(self.repo, 'a.py', 'two'))
            self.assertEqual(parse.call_count, 1)
            st = self.file.stat()
            self.file.write_text(self.text.replace('return 1', 'return 3'))
            os.utime(self.file, ns=(st.st_atime_ns, st.st_mtime_ns))
            self.assertNotEqual(a, f._current_fn_hash(self.repo, 'a.py', 'one'))
            self.assertEqual(parse.call_count, 2)
            self.file.write_text(self.text)
            self.assertEqual(a, f._current_fn_hash(self.repo, 'a.py', 'one'))
            self.file.unlink()
            self.assertIsNone(f._current_fn_hash(self.repo, 'a.py', 'one'))

    def test_first_definition_and_kinds_match_the_extractors(self):
        text = self.text + 'def one(): return 7\n'
        self.file.write_text(text)
        for extract, lookup, field in [
            (f.extract_functions, f._current_fn_hash, 'fn_hash'),
            (f.extract_classes, f._current_class_hash, 'class_hash'),
            (f.extract_declarations, f._current_declaration_hash, 'declaration_hash'),
        ]:
            nodes = extract('a.py', text)
            self.assertTrue(nodes)
            for name in {v.qualname for v in nodes}:
                first = next(v for v in nodes if v.qualname == name)
                self.assertEqual(lookup(self.repo, 'a.py', name), getattr(first, field))
            self.assertIsNone(lookup(self.repo, 'a.py', 'absent'))

    def test_not_shared_between_worktrees_or_readers(self):
        with patch.object(f, 'extract_functions', wraps=f.extract_functions) as parse:
            a = f._current_fn_hash(self.repo, 'a.py', 'one')
            self.assertEqual(a, f._current_fn_hash(GitRepo(self.root), 'a.py', 'one'))
            self.assertEqual(parse.call_count, 2)
            other = self.root / 'other'
            other.mkdir()
            (other / 'a.py').write_text('def one(): return 4\n')
            self.assertNotEqual(a, f._current_fn_hash(GitRepo(other), 'a.py', 'one'))
