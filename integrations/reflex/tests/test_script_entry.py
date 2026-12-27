"""Script-entry witnesses and source-v1 edges use the same static binding."""
from contextlib import redirect_stderr, redirect_stdout
import hashlib
from io import StringIO
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

REFLEX = Path(__file__).resolve().parents[1]
sys.path[:0] = [str(REFLEX / 'scripts'), str(REFLEX / 'hooks')]
import implicit_dependencies as dependencies
from implicit_dependencies import observe, stale
import pre_tool_use


APP = 'scripts/app.py'
PRICE = 'scripts/price.py'
BASE = 'def rate():\n    return 7  # original\n\ndef other():\n    return 1\n'
CHANGED = BASE.replace('# original', '# revised')
CALLS = ('import price\nprice.rate()', 'import price as p\np.rate()',
         'from price import rate as bill\nbill()')


def sha(text):
    return hashlib.sha256(text.encode()).hexdigest()


def blob(text):
    data = text.encode()
    return hashlib.sha1(b'blob %d\0' % len(data) + data).hexdigest()


class ScriptEntry(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name).resolve()
        self.save(APP, 'total = 0\n')
        self.save(PRICE, BASE)
        self.reads = {PRICE: {'sha': sha(BASE), 'pages': [[1, 5]]}}

    def save(self, rel, text):
        path = self.root / rel
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text, encoding='utf-8')

    def observe(self, source, previous=(), **options):
        self.save(APP, source)
        return observe(self.root, APP, sha(source), self.reads, list(previous),
                       basis='source-v1', **options)

    def stale(self, source, previous=(), **options):
        return stale(self.root, APP, source, list(previous), **options)

    def test_old_root_relation_does_not_hide_the_newly_read_sibling(self):
        self.save('price.py', BASE)
        self.reads['price.py'] = self.reads[PRICE]
        old, = self.observe(CALLS[0])
        (self.root / 'price.py').unlink()
        del self.reads['price.py']
        self.save(APP, 'total = 0\n')
        self.save(PRICE, CHANGED)
        hit, = self.stale(CALLS[0], [old], read_blobs={PRICE: blob(BASE)}, script_entry=APP)
        self.assertEqual((hit['path'], hit['qualname']), (PRICE, None))
        self.save(PRICE, BASE)
        new, = self.observe(CALLS[0], [old], script_entry=APP)
        self.assertEqual(new['path'], PRICE)

    def test_bound_from_import_keeps_the_function_after_module_attribute_reassignment(self):
        use = 'from price import rate\nimport price\nprice.rate = lambda: 9\nrate()'
        self.assertEqual([x['path'] for x in self.observe(use, script_entry=APP)], [PRICE])
        self.assertFalse(self.observe('import price\nprice.rate = lambda: 9\nfrom price import rate\nrate()',
                                      script_entry=APP))

    def test_module_new_does_not_rebind_ordinary_functions(self):
        use = 'import price\nprice.__new__ = lambda: 9\nprice.rate()'
        self.assertEqual([x['path'] for x in self.observe(use, script_entry=APP)], [PRICE])
        (self.root / PRICE).unlink()
        self.save('price.py', BASE)
        self.reads['price.py'] = self.reads.pop(PRICE)
        self.assertEqual(self.observe(use, script_entry=APP), self.observe(use))
        self.assertTrue(self.observe(use))

    def test_same_line_import_must_precede_invocation(self):
        for call in ('from price import rate; return rate()', 'import price as p; return p.rate()'):
            use = 'def run():\n    ' + call
            self.assertEqual([x['path'] for x in self.observe(use, script_entry=APP)], [PRICE])
        self.assertFalse(self.observe('def run():\n    rate(); from price import rate', script_entry=APP))

    def test_directly_called_local_helper_that_changes_module_attributes(self):
        for action in ('price.rate = lambda: 9', 'setattr(price, "rate", None)'):
            helper = 'import price\ndef replace():\n    ' + action + '\n'
            self.assertFalse(self.observe(helper + 'replace()\nprice.rate()', script_entry=APP))
            self.assertTrue(self.observe(helper + 'price.rate()', script_entry=APP))

    def test_first_write_changed_and_unchanged(self):
        for source in CALLS:
            with self.subTest(source=source):
                self.save(PRICE, BASE)
                opts = {'read_blobs': {PRICE: blob(BASE)}, 'script_entry': APP}
                self.assertFalse(self.stale(source, **opts))
                self.save(PRICE, CHANGED)
                self.assertEqual([(x['path'], x['qualname']) for x in self.stale(source, **opts)],
                                 [(PRICE, None)])

    def test_existing_source_edge_fingerprints_and_aliases(self):
        # The pre-existing record uses the same public signature and digest.
        self.save('price.py', BASE)
        self.reads['price.py'] = self.reads[PRICE]
        old, = self.observe(CALLS[0])
        (self.root / 'price.py').unlink()
        del self.reads['price.py']
        prior = dict(old, path=PRICE)
        for source in CALLS:
            with self.subTest(source=source):
                self.save(PRICE, BASE)
                self.save(APP, 'total = 0\n')
                self.assertFalse(self.stale(source, [prior], script_entry=APP))
                self.save(PRICE, CHANGED)
                self.assertFalse(self.stale(source, [prior]))
                hit, = self.stale(source, [prior], script_entry=APP, read_blobs={PRICE: blob(CHANGED)})
                self.assertEqual((hit['path'], hit['qualname']), (PRICE, 'rate'))
                self.assertEqual(hit['implicit']['digest'], old['digest'])
                expected = sha('def rate():\n    return 7  # revised\n')
                self.assertEqual(hit['implicit']['current'], expected)
                self.assertEqual(self.observe(source, [prior], script_entry=APP), [prior])

    def test_discover_then_validate_without_renewing(self):
        for source in CALLS:
            with self.subTest(source=source):
                self.save(PRICE, BASE)
                record, = self.observe(source, script_entry=APP)
                self.assertEqual((record['path'], record['qualname'], record['basis']),
                                 (PRICE, 'rate', 'source-v1'))
                self.assertEqual(set(record), {'use', 'path', 'qualname', 'basis', 'digest'})
                proposal = source + ' + 1\n'
                self.assertFalse(self.stale(proposal, [record], script_entry=APP))
                self.save(PRICE, CHANGED)
                prior = json.loads(json.dumps([record]))
                self.assertTrue(self.stale(proposal, prior, script_entry=APP))
                self.assertEqual(self.observe(source, prior, protocols=False, script_entry=APP), prior)
                self.assertFalse(self.observe(source, protocols=False, script_entry=APP))

    def test_opt_in_path_must_match_exactly(self):
        source = CALLS[1]
        for entry in (None, '', 'other/app.py', 'scripts/other.py', './' + APP, 'scripts//app.py',
                      'scripts/../' + APP, str(self.root / APP), APP.replace('/', chr(92)), [APP]):
            with self.subTest(entry=entry):
                self.save(PRICE, BASE)
                self.assertFalse(self.observe(source, script_entry=entry))
                self.save(APP, 'total = 0\n')
                self.save(PRICE, CHANGED)
                self.assertFalse(self.stale(source, script_entry=entry, read_blobs={PRICE: blob(BASE)}))

    def test_requires_a_read_of_the_correct_current_definition(self):
        source = CALLS[2]
        for receipts in ({}, {'price.py': self.reads[PRICE]},
                         {PRICE: {'sha': sha(BASE), 'pages': [[1, 1]]}},
                         {PRICE: {'sha': sha(CHANGED), 'pages': [[1, 5]]}}):
            self.reads = receipts
            self.assertFalse(self.observe(source, script_entry=APP))
        self.save(APP, 'total = 0\n')
        self.save(PRICE, CHANGED)
        self.assertFalse(self.stale(source, script_entry=APP))
        self.assertFalse(self.stale(source, script_entry=APP, read_blobs={'price.py': blob(BASE)}))

    def test_competing_module_or_package_is_unchecked_not_bound(self):
        source = CALLS[1]
        old, = self.observe(source, script_entry=APP)
        for conflict in ('price.py', 'price/__init__.py', 'scripts/price/__init__.py', 'scripts/price.so'):
            with self.subTest(conflict=conflict):
                self.save(conflict, BASE)
                self.reads[conflict] = self.reads[PRICE]
                self.save(PRICE, BASE)
                report = {}
                self.assertFalse(self.observe(source, script_entry=APP, coverage=report))
                self.assertEqual(report, {'script_imports': 1, 'examples': [PRICE]})
                self.save(APP, 'total = 0\n')
                self.save(PRICE, CHANGED)
                self.save(conflict, CHANGED)
                report = {}
                self.assertFalse(self.stale(source, [old], script_entry=APP, coverage=report,
                                            read_blobs={PRICE: blob(BASE), conflict: blob(BASE)}))
                self.assertEqual(report, {'script_imports': 1, 'examples': [PRICE]})
                path = self.root / conflict
                path.unlink()
                if path.name == '__init__.py':
                    path.parent.rmdir()
                del self.reads[conflict]

    def test_root_only_imports_keep_the_previous_behavior(self):
        self.save('market.py', BASE)
        self.reads['market.py'] = self.reads[PRICE]
        source = 'from market import rate as bill\nbill()\n'
        old, = self.observe(source)
        self.assertEqual(self.observe(source, script_entry=APP), [old])
        self.save('market.py', CHANGED)
        self.assertTrue(self.stale(source + 'bill()\n', [old], script_entry=APP))

    def test_does_not_expand_stdlib_packages_or_links(self):
        self.save('scripts/json.py', BASE)
        self.reads['scripts/json.py'] = self.reads[PRICE]
        self.save('scripts/depot/__init__.py', BASE)
        self.reads['scripts/depot/__init__.py'] = self.reads[PRICE]
        self.save('real.py', BASE)
        (self.root / 'scripts/link.py').symlink_to(self.root / 'real.py')
        self.reads['scripts/link.py'] = self.reads[PRICE]
        for source in ('import json\njson.rate()\n', 'import depot\ndepot.rate()\n',
                       'import link\nlink.rate()\n', 'import price.sub\nprice.rate()\n'):
            with self.subTest(source=source):
                self.assertFalse(self.observe(source, script_entry=APP))

        (self.root / 'linked').symlink_to(self.root / 'scripts', target_is_directory=True)
        self.assertIsNone(dependencies._script_directory(self.root, 'linked/app.py', 'linked/app.py'))

    def test_does_not_follow_sibling_reexports(self):
        self.save(PRICE, 'from market import rate\n')
        self.save('market.py', BASE)
        self.reads['market.py'] = self.reads[PRICE]
        self.reads[PRICE] = {'sha': sha('from market import rate\n'), 'pages': [[1, 1]]}
        self.assertFalse(self.observe(CALLS[2], script_entry=APP))

    def test_changed_scope_deletion_shadowing_and_rebound_attributes(self):
        source = 'import price as p\n\ndef buy():\n    return p.rate()\n\ndef other():\n    return 3\n'
        old, = self.observe(source, script_entry=APP)
        self.save(PRICE, CHANGED)
        for proposal in (source.replace('return 3', 'return 4'), source.replace('p.rate()', '0'),
                         source.replace('def buy():', 'def buy(p):'),
                         source.replace('def buy():', 'p = None\ndef buy():'),
                         source.replace('def buy():', 'p.rate = replacement\ndef buy():'),
                         source.replace('def buy():', 'import price as q\nq.rate = replacement\ndef buy():'),
                         source.replace('def buy():', 'def buy():\n    p.rate = replacement'),
                         source.replace('def buy():', 'def buy():\n    delattr(p, "rate")'),
                         source.replace('def buy():\n    return p.rate()\n\n', '')):
            with self.subTest(proposal=proposal):
                self.assertFalse(self.stale(proposal, [old], script_entry=APP))
        self.assertTrue(self.stale(source.replace('p.rate()', 'p.rate() + 1'), [old], script_entry=APP))

    def test_existing_span_ignores_changes_outside_definition(self):
        source = CALLS[1]
        old, = self.observe(source, script_entry=APP)
        self.save(PRICE, '# moved\n' + BASE.replace('return 1', 'return 2'))
        self.assertFalse(self.stale(source + ' + 1\n', [old], script_entry=APP))

    def test_read_sibling_is_prioritized_within_existing_budgets(self):
        imports = ['from price import rate']
        calls = ['rate()']
        for i in range(70):
            imports.append(f'from other{i} import work as work{i}')
            calls.append(f'work{i}()')
            self.save(f'other{i}.py', 'def work():\n    return 0\n')
        source = '\n'.join(imports + calls) + '\n'
        report = {}
        with patch.object(dependencies, '_read', wraps=dependencies._read) as reader:
            records = self.observe(source, script_entry=APP, coverage=report)
        self.assertLessEqual(reader.call_count, 17)
        self.assertEqual([r['path'] for r in records], [PRICE])
        self.assertTrue(report['candidates'])
        self.assertTrue(report['modules'])
        self.save(APP, '')
        self.save(PRICE, CHANGED)
        with patch.object(dependencies, '_read', wraps=dependencies._read) as reader:
            hits = self.stale(source, script_entry=APP, read_blobs={PRICE: blob(BASE)})
        self.assertLessEqual(reader.call_count, 16)
        self.assertEqual([h['path'] for h in hits], [PRICE])

    def test_python_json_requests_only_use_the_top_level_field(self):
        source = CALLS[2]
        self.save(APP, source)
        request = dict(root=str(self.root), rel=APP, expected=sha(source), reads=self.reads,
                       previous=[], basis='source-v1', tool_input={'python_script_entry': APP})
        inspect = [sys.executable, '-B', str(REFLEX / 'scripts' / 'implicit_dependencies.py')]
        nested = subprocess.check_output(inspect, input=json.dumps(request), text=True)
        self.assertEqual(json.loads(nested), [])
        request['python_script_entry'] = APP
        result = subprocess.check_output(inspect, input=json.dumps(request), text=True)
        self.assertEqual([r['path'] for r in json.loads(result)], [PRICE])

    def test_hook_only_uses_the_top_level_field(self):
        self.save(PRICE, CHANGED)
        state = self.root / '.tmf'
        (state / 'claims').mkdir(parents=True)
        request = dict(tool_name='write', cwd=str(self.root), python_target_blob=blob('total = 0\n'),
                       python_read_blobs={PRICE: blob(BASE)}, tool_input={
                           'path': APP, 'content': CALLS[0], 'python_script_entry': APP})
        clean = {'stale_calls': [], 'fresh': True, 'error': None}
        with (patch.object(pre_tool_use, 'find_repo_root', return_value=str(self.root)),
              patch.object(pre_tool_use, 'resolve_state_root', return_value=state),
              patch.object(pre_tool_use, 'source_blob', return_value=blob(CHANGED)),
              patch.object(pre_tool_use, 'check_called_symbol_freshness', side_effect=lambda *_: clean.copy())):
            with redirect_stdout(StringIO()), self.assertRaises(SystemExit) as allowed:
                pre_tool_use.check_hook(request)
            self.assertEqual(allowed.exception.code, pre_tool_use.EXIT_ALLOW)
            with redirect_stderr(StringIO()) as stream, self.assertRaises(SystemExit) as blocked:
                pre_tool_use.check_hook(dict(request, python_script_entry=APP))
            self.assertEqual(blocked.exception.code, pre_tool_use.EXIT_BLOCK)
            self.assertEqual([p['path'] for p in json.loads(stream.getvalue())['stale_paths']], [PRICE])


if __name__ == '__main__':
    unittest.main()
