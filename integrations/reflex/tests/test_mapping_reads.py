"""Direct use of an imported dictionary must be backed by the reader's own source."""
import hashlib
from pathlib import Path
import sys
import tempfile
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'scripts'))
from implicit_dependencies import _current, observe, stale


SOURCE = """# do not import this module
LABELS = {
    "fr": "fr_FR",  # old
    "pt": "pt_PT",
}

def helper(): return 7
"""
CLIENT = """from lib import LABELS as codes

def preferred(key):
    return codes.get(key)
"""
DRAFT = CLIENT + '\ndef supported(keys):\n    return [preferred(k) for k in keys]\n'


class MappingReads(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name).resolve()
        self.table = self.root / 'lib.py'
        self.table.write_text(SOURCE, encoding='utf-8')

    def observe(self, body=CLIENT, *, pages=((2, 5),), previous=(), protocols=True,
                basis='source-v1', digest=None):
        data = body.encode()
        (self.root / 'client.py').write_bytes(data)
        reads = {'lib.py': {'sha': digest or hashlib.sha256(self.table.read_bytes()).hexdigest(),
                            'pages': pages}} if pages else {}
        return observe(self.root, 'client.py', hashlib.sha256(data).hexdigest(), reads, list(previous),
                       protocols=protocols, basis=basis)

    def test_alias_used_through_helper_tracks_the_declaration_not_the_whole_file(self):
        edge, = self.observe()
        self.assertEqual(edge['path'], 'lib.py')
        self.assertEqual(edge['basis'], 'source-v1')
        self.assertEqual(edge['digest'], hashlib.sha256(
            ''.join(SOURCE.splitlines(keepends=True)[1:5]).encode()).hexdigest())
        self.assertNotIn('fr_FR', str(edge))
        for changed in ('# moved\n' + SOURCE, SOURCE.replace('return 7', 'return 8')):
            self.table.write_text(changed, encoding='utf-8')
            self.assertFalse(stale(self.root, 'client.py', DRAFT, [edge]))
        for changed in (SOURCE.replace('# old', '# new'), SOURCE.replace('fr_FR', 'fr_CA')):
            self.table.write_text(changed, encoding='utf-8')
            hit, = stale(self.root, 'client.py', DRAFT, [edge])
            self.assertEqual(hit['path'], 'lib.py')
            self.assertEqual(hit['implicit']['current'], _current(self.root, edge))
            self.assertNotEqual(edge['digest'], hit['implicit']['current'])
        for draft in (CLIENT + '\ndef unrelated(): return 0\n',
                      CLIENT.replace('codes.get(key)', 'None'),
                      CLIENT.replace('preferred(key)', 'preferred(key, codes)')):
            self.assertFalse(stale(self.root, 'client.py', draft, [edge]))

    def test_no_unread_partial_mixed_or_untagged_binding(self):
        for pages in ((), ((2, 4),), ((3, 5),), ((2, 2), (4, 6)), ((7, 7),)):
            self.assertFalse(self.observe(pages=pages))
        self.assertFalse(self.observe(digest='0'*64))
        self.assertFalse(self.observe(basis=None))
        self.assertFalse(self.observe(protocols=False))
        edge, = self.observe()
        self.assertEqual(self.observe(protocols=False, previous=[edge], pages=()), [edge])
        self.assertEqual(self.observe(protocols=False, previous=[edge], body='x = 1\n'), [])

    def test_only_read_positions_of_a_direct_unambiguous_import(self):
        for body in (CLIENT.replace('codes.get(key)', 'codes[key]'),
                     'from lib import LABELS\nvalue = LABELS.get("pt")\n',
                     'def read(key):\n    from lib import LABELS\n    return LABELS[key]\n'):
            self.assertEqual(len(self.observe(body)), 1)
        for body in ('from lib import LABELS\n',
                     'from lib import LABELS\nLABELS["pt"] = "x"\n',
                     'from lib import LABELS\nLABELS.update({})\n',
                     CLIENT.replace('preferred(key)', 'preferred(key, codes)'),
                     CLIENT.replace('return codes', 'codes = {}\n    return codes'),
                     'import lib\nx = lib.LABELS["pt"]\n',
                     'import lib.LABELS as codes\nx = codes["pt"]\n',
                     'from lib import *\nx = LABELS["pt"]\n',
                     'from lib import LABELS as codes\ncodes = {}\nx = codes["pt"]\n'):
            self.assertFalse(self.observe(body), body)

    def test_no_ambiguous_or_dynamic_target(self):
        for body in (SOURCE + 'LABELS = {}\n', SOURCE + 'from another import *\n',
                     'LABELS = dict(pt="pt_PT")\n', 'if condition:\n    LABELS = {}\n',
                     'LABELS = other = {}\n', 'from real import LABELS\n'):
            self.table.write_text(body, encoding='utf-8')
            self.assertFalse(self.observe(pages=((1, 10),)), body)

    def test_first_use_requires_a_whole_file_witness_and_the_call(self):
        data = self.table.read_bytes()
        before = hashlib.sha1(b'blob %d\0'%len(data) + data).hexdigest()
        self.table.write_text(SOURCE.replace('# old', '# new'), encoding='utf-8')
        self.assertFalse(stale(self.root, 'client.py', CLIENT, [], read_blobs={}))
        self.assertFalse(stale(self.root, 'client.py', 'from lib import LABELS\n', [],
                               read_blobs={'lib.py': before}))
        hit, = stale(self.root, 'client.py', CLIENT, [], read_blobs={'lib.py': before})
        self.assertEqual((hit['path'], hit['qualname'], hit['stored_blob']), ('lib.py', None, before))
