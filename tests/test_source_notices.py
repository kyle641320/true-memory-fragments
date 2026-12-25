"""Delivery must identify evidence, never replay the stale claim."""
import hashlib
import json
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from tmf.git import GitRepo
from tmf.retrieve import refresh_path, retrieve_text
from tmf.mcp_server import McpService
from tmf.locator_server import McpService as Locator
from tmf.freshness import Freshness

ORIGINAL = '''def normalize_key(s):
    return s.strip().lower()  # previous implementation marker

def sibling(s):
    return s[::-1]
'''


class NoticeTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name).resolve()
        subprocess.run(['git', 'init', '-b', 'main', '-q'], cwd=self.root, check=True)
        self.file = self.root / 'keys.py'
        self.file.write_text(ORIGINAL, encoding='utf-8')
        refresh_path(self.root, 'keys.py')
        self.standard = McpService(self.root)
        self.locator = Locator(self.root, load_assist_provider=False)
        self.addCleanup(self.locator.close)
        self.addCleanup(self.standard.store.index.close)

    def calls(self, query):
        for svc in (self.standard, self.locator):
            yield svc.tmf_retrieve(query)
            yield svc.tmf_context(query)

    def assertNoStale(self, result, name):
        self.assertFalse(any(x.get('qualname') == name for x in result['claims']))
        encoded = json.dumps(result['source_notices'])
        self.assertNotIn('previous implementation marker', encoded)
        self.assertNotIn(str(self.root), encoded)
        self.assertNotIn('.lower()', encoded)
        for item in result['source_notices']:
            self.assertLessEqual(set(item), {'status', 'path', 'qualname'})

    def test_moved_function_reports_index_time_position(self):
        self.file.write_text('def other():\n    return 1\n\n' + ORIGINAL, encoding='utf-8')
        for r in self.calls('normalize_key'):
            self.assertTrue(any(x.get('qualname') == 'normalize_key' for x in r['claims']))
            self.assertIn('index time', r['position_hint'])
            self.assertIn('name', r['position_hint'])
        self.file.write_text(ORIGINAL, encoding='utf-8')
        for r in self.calls('normalize_key'):
            self.assertNotIn('position_hint', r)

    def test_changed_sibling_missing_never_seen_and_reversion(self):
        for r in self.calls('normalize_key'):
            self.assertTrue(any(x.get('qualname') == 'normalize_key' for x in r['claims']))
            self.assertFalse(r.get('source_notices'))
        self.file.write_text(ORIGINAL.replace('.lower()', ''), encoding='utf-8')
        expected = {'status':'source_changed', 'path':'keys.py', 'qualname':'normalize_key'}
        for r in self.calls('normalize_key'):
            self.assertIn(expected, r['source_notices'])
            self.assertNoStale(r,'normalize_key')
            self.assertEqual(r['coverage'], 'partial')
        for r in self.calls('sibling'):
            self.assertTrue(any(x.get('qualname') == 'sibling' for x in r['claims']))
            self.assertFalse(any(x.get('qualname') == 'sibling' for x in r.get('source_notices', [])))
        self.file.unlink()
        for r in self.calls('normalize_key'):
            self.assertIn({**expected,'status':'source_missing_here'},r['source_notices'])
            self.assertNoStale(r,'normalize_key')
        for r in self.calls('never_indexed_unique_xyz'):
            self.assertEqual(r['source_notices'], [{'status':'no_match'}])
        self.file.write_text(ORIGINAL, encoding='utf-8')
        for r in self.calls('normalize_key'):
            self.assertTrue(any(x.get('qualname') == 'normalize_key' for x in r['claims']))
            self.assertFalse(r.get('source_notices'))

    def test_unknown_is_not_a_change_or_a_verified_hit(self):
        with patch('tmf.retrieve.check_freshness',return_value=Freshness(False,['derivation version mismatch: extractor'])):
            for r in self.calls('normalize_key'):
                self.assertNoStale(r,'normalize_key')
                self.assertTrue(r['source_notices'])
                self.assertEqual({item['status'] for item in r['source_notices']},{'not_checked'})
        with patch('tmf.retrieve.check_freshness',side_effect=OSError('simulated read unavailable')):
            for r in self.calls('normalize_key'):
                self.assertNoStale(r,'normalize_key')
                self.assertEqual({item['status'] for item in r['source_notices']},{'not_checked'})
        with patch('tmf.retrieve._is_unverified_foreign',return_value=True):
            for r in self.calls('normalize_key'):
                self.assertEqual(r['source_notices'],[{'status':'not_checked'}])
                self.assertNoStale(r,'normalize_key')

    def test_no_index_must_not_be_no_match(self):
        with patch.object(self.locator.store.index,'lexical_ids',return_value=None):
            r=self.locator.tmf_retrieve('normalize_key')
            self.assertEqual(r['source_notices'],[{'status':'not_checked'}])
            self.assertEqual(r['coverage'],'partial')

    def test_budget_and_read_only_are_preserved(self):
        def files():
            return {p.relative_to(self.root):hashlib.sha256(p.read_bytes()).hexdigest()
                    for p in (self.root/'.tmf').rglob('*') if p.is_file()}
        self.file.unlink()
        before=files()
        for budget in (180,220,290,500,900,3000):
            r=self.locator.tmf_context('normalize_key',budget)
            self.assertLessEqual(len(json.dumps(r,ensure_ascii=False,sort_keys=True)),budget)
            self.assertFalse(r['claims'])
            self.assertEqual(r['source_notices'][0]['status'],'source_missing_here')
        self.assertEqual(before,files())
        for budget in (180,220,290,500,900,3000):
            r=self.standard.tmf_context('normalize_key',budget)
            self.assertLessEqual(len(json.dumps(r,ensure_ascii=False,sort_keys=True)),budget)
            self.assertEqual(r['source_notices'][0]['status'],'source_missing_here')
            self.assertFalse(r['claims'])

    def test_same_name_different_path(self):
        src=self.root/'elsewhere.py'
        src.write_text(ORIGINAL,encoding='utf-8')
        refresh_path(self.root,'elsewhere.py')
        self.file.unlink()
        r=retrieve_text(self.root,'normalize_key',read_only=True)
        self.assertIn({'status':'source_missing_here','path':'keys.py','qualname':'normalize_key'},r.source_notices)
        self.assertTrue(any(x.claim.body.get('qualname')=='normalize_key'
                            and x.claim.bindings[0].path=='elsewhere.py' for x in r.claims))
        self.assertNotIn('elsewhere.py',{x.get('path') for x in r.source_notices})

    def test_candidate_changing_between_rank_and_delivery_is_withheld(self):
        import tmf.retrieve as api
        real=api.check_freshness
        seen=set()
        def check(repo, claim):
            if claim.body.get('qualname')=='normalize_key':
                if claim.id in seen:
                    return Freshness(False,['keys.py:normalize_key: fn_hash mismatch'])
                seen.add(claim.id)
            return real(repo,claim)
        with patch('tmf.retrieve.check_freshness',side_effect=check):
            r=self.locator.tmf_retrieve('normalize_key')
        self.assertNoStale(r,'normalize_key')
        self.assertTrue(any(x.get('qualname')=='normalize_key' for x in r['source_notices']))


if __name__=='__main__':
    unittest.main()
