"""A scan limit is not evidence that a dependency changed (or stayed fresh)."""
from pathlib import Path
import hashlib
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'scripts'))
import implicit_dependencies as hooks


def blob(raw):
    return hashlib.sha1(b'blob %d\0' % len(raw) + raw).hexdigest()


class PythonBudget(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name).resolve()
        self.target = 'cart.py'

    def fixture(self, count, index, *, modules=False, reverse=False, all_read=False, protocol=False):
        self.reads, self.blobs = {}, {}
        imports, calls, files = [], [], {}
        # _names walks siblings last-to-first. Exercise both orderings.
        for i in (range(count) if reverse else reversed(range(count))):
            name = 'rate' if i == index else f'other{i}'
            module = f'm{i}' if modules or i != index else 'price'
            path = module + '.py'
            imports.append(f'from {module} import {name}\n')
            expr = name + '()'
            if protocol and i == index:
                expr = 'len(rate())'
                body = 'class rate:\n    def __len__(self):\n        return 12  # yuan\n'
            else:
                body = f'def {name}():\n    return 12  # yuan\n'
            files[path] = body
            if i == index:
                self.dep = path
            calls.append(f'    a{i} = {expr}\n')
        self.src = ''.join(imports) + 'def total():\n' + ''.join(calls) + '    return 1\n'
        self.draft = self.src.replace('    return 1\n', '    return 2\n')
        self.put(self.target, self.src)
        for path, body in files.items():
            self.put(path, body, read=all_read or path == self.dep)

    def put(self, path, body, read=False):
        raw = body.encode()
        (self.root / path).write_bytes(raw)
        if read:
            self.reads[path] = {'sha':hashlib.sha256(raw).hexdigest(), 'pages':[[1, len(body.splitlines())]]}
            self.blobs[path] = blob(raw)

    def observe(self, previous=(), **kwargs):
        return hooks.observe(self.root, self.target, hashlib.sha256(self.src.encode()).hexdigest(),
                             self.reads, previous, basis='source-v1', **kwargs)

    def changed(self):
        self.put(self.dep, (self.root / self.dep).read_text().replace('yuan', 'fen'))

    def hits(self, edges=(), **kwargs):
        return hooks.stale(self.root, self.target, self.draft, edges, **kwargs)

    def test_one_witness_among_many_in_both_orders(self):
        for kind in [False, True]:
            for reverse in [False, True]:
                for count, rank in [(20, 15), (20, 16), (20, 17), (70, 63), (70, 64), (70, 65), (70, 70)]:
                    with self.subTest(protocol=kind, reverse=reverse, rank=rank):
                        self.fixture(count, rank-1, reverse=reverse, protocol=kind)
                        with patch.object(hooks, '_read', wraps=hooks._read) as reader:
                            edges = self.observe()
                            self.assertLessEqual(reader.call_count, 17)  # caller plus <=16 modules
                        self.assertEqual([e['path'] for e in edges], [self.dep])
                        self.assertFalse(self.hits(edges))
                        self.assertFalse(self.hits(read_blobs=self.blobs))
                        self.changed()
                        self.assertEqual([e['path'] for e in self.hits(edges)], [self.dep])
                        self.assertEqual([e['path'] for e in self.hits(read_blobs=self.blobs)], [self.dep])

    def test_earlier_partial_page_does_not_witness_an_unseen_definition(self):
        self.fixture(70, 64)
        self.reads[self.dep]['pages'] = [[1, 1]]
        self.assertFalse(self.observe())
        self.reads[self.dep]['pages'] = [[1, 2]]
        self.changed()
        self.assertFalse(self.observe())

    def test_one_verified_page_in_a_crowded_module(self):
        self.fixture(80, 79)
        self.src = self.src.replace('from price import ', 'from prices import ')
        for i in range(80):
            self.src = self.src.replace(f'from m{i} import ', 'from prices import ')
        self.put(self.target, self.src)
        self.draft = self.src.replace('return 1', 'return 2')
        self.dep = 'prices.py'
        self.put(self.dep, 'def rate():\n    return 12  # yuan\n' +
                 ''.join(f'def other{i}():\n    return {i}\n' for i in range(79)), read=True)
        self.reads[self.dep]['pages'] = [[1, 2]]
        edges = self.observe()
        self.assertEqual([e['qualname'] for e in edges], ['rate'])
        self.changed()
        self.assertEqual([e['path'] for e in self.hits(edges)], [self.dep])

    def test_module_budget_is_partial_not_a_collision(self):
        self.fixture(20, 19, modules=True, all_read=True)
        report = {}
        with patch.object(hooks, '_read', wraps=hooks._read) as reader:
            self.assertFalse(self.hits(read_blobs=self.blobs, coverage=report))
            self.assertLessEqual(reader.call_count, 16)
        self.assertEqual(report['modules'], 4)
        self.assertLessEqual(len(report['examples']), 3)
        self.assertTrue(all(n.startswith('m') for n in report['examples']))
        # A *real*, different collision must still be delivered.
        self.put('m0.py', 'def other0():\n    return 12  # fen\n')
        report = {}
        hits = self.hits(read_blobs=self.blobs, coverage=report)
        self.assertEqual([e['path'] for e in hits], ['m0.py'])
        self.assertEqual(report['modules'], 4)

    def test_known_edges_survive_an_exhausted_module_budget(self):
        self.fixture(20, 19, modules=True, all_read=True)
        edges = self.observe()
        self.assertEqual(len(edges), 16)
        self.fixture(20, 19, modules=True, reverse=True, all_read=True)
        edges = self.observe(edges)
        self.assertTrue(any(item['path']=='m0.py' for item in edges))
        self.put('m0.py', 'def other0():\n    return 12  # fen\n')
        self.assertIn('m0.py', [h['path'] for h in self.hits(edges, read_blobs=self.blobs)])

    def test_candidate_budget_is_scoped_and_explicit(self):
        self.fixture(80, 79)
        report = {}
        edges = self.observe(coverage=report)
        self.assertEqual(report['candidates'], 16)
        self.assertLessEqual(len(report['examples']), 3)
        self.assertNotIn('price.rate', report['examples'])
        self.assertTrue(edges)
        self.fixture(1, 0)
        report = {}
        self.assertTrue(self.observe(coverage=report))
        self.assertFalse(report)
        self.assertFalse(self.hits(read_blobs=self.blobs, coverage=report))
        self.assertFalse(report)

    def test_unrelated_edit_does_not_consume_a_budget(self):
        self.fixture(80, 74, all_read=True)
        self.changed()
        self.draft = self.src + '\nother_flag = 1\n'
        report = {}
        self.assertFalse(self.hits(read_blobs=self.blobs, coverage=report))
        self.assertFalse(report)

    def test_invalid_modules_and_repeat_lookups_cannot_expand_parse_budget(self):
        self.fixture(70, 69, all_read=True)
        for path in self.reads:
            self.put(path, 'def broken(:\n', read=True)
        report = {}
        with patch.object(hooks, '_read', wraps=hooks._read) as reader:
            self.assertFalse(self.observe(coverage=report))
            self.assertLessEqual(reader.call_count, 17)
        self.assertTrue(report['modules'])
        report = {}
        with patch.object(hooks, '_read', wraps=hooks._read) as reader:
            self.assertFalse(self.hits(read_blobs=self.blobs, coverage=report))
            self.assertLessEqual(reader.call_count, 16)
        self.assertTrue(report['modules'])
