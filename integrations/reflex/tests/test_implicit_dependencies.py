"""Real receipt predicates and conservative static binding, without project imports."""
import hashlib
from pathlib import Path
import sys
import tempfile
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'scripts'))
from implicit_dependencies import observe, stale


GEN = '''def make_method():
    return generate("__lt__", "self.n < other.n")

def instrument(cls):
    cls.__lt__ = make_method()
    return cls
'''
CALL = '''from lib import instrument as wrap
@wrap
class Box:
    n: int

def earlier(a: Box, b: Box):
    return a < b
'''
READER = '''import os
def choose(k):
    return load(k)

def load(k):
    name = os.path.join(os.path.dirname(__file__), "assets", k)
    return open(name, "rb")
'''
CLIENT = '''import lib as package
P = package.choose("eu/base")
def calculate():
    return P.read()
'''


class Observations(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name).resolve()
        self.reads = {}

    def save(self, path, text, pages=None):
        file = self.root / path
        file.parent.mkdir(parents=True, exist_ok=True)
        file.write_text(text)
        sha = hashlib.sha256(file.read_bytes()).hexdigest()
        if pages:
            self.reads[path] = dict(sha=sha, pages=pages)
        return sha

    def remember(self, content, prior=None):
        sha = self.save('main.py', content)
        return observe(self.root, 'main.py', sha, self.reads, prior or [])

    def test_generated_rich_comparison_and_connected_changes(self):
        self.save('lib.py', GEN, [[1, 2]])
        record, = self.remember(CALL)
        self.assertEqual(record['qualname'], 'make_method')
        used = CALL + 'def select(a,b): return earlier(a,b)\n'
        self.save('lib.py', '# moved\n'+GEN)
        self.assertFalse(stale(self.root, 'main.py', used, [record]))
        self.save('lib.py', GEN.replace(' < ', ' > '))
        self.assertEqual(len(stale(self.root, 'main.py', used, [record])), 1)
        self.assertFalse(stale(self.root, 'main.py', CALL+'def other(): return 1\n', [record]))
        self.assertFalse(stale(self.root, 'main.py', used.replace('a < b','a > b'), [record]))

    def test_missing_incomplete_and_outdated_read(self):
        self.save('lib.py', GEN)
        self.assertFalse(self.remember(CALL))
        self.save('lib.py', GEN, [[1, 1]])
        self.assertFalse(self.remember(CALL))
        self.save('lib.py', GEN, [[1, 2]])
        self.save('lib.py', GEN+'# later')
        self.assertFalse(self.remember(CALL))

    def test_no_unproven_operators(self):
        self.save('lib.py', GEN, [[1, 6]])
        for change in [CALL.replace('b: Box','b: int'), CALL.replace('@wrap','@wrap(order=False)'),
                       CALL.replace('n: int','def __lt__(self, b): return False'),
                       CALL.replace('return a < b','b = 1\n    return a < b'),
                       CALL.replace('@wrap', 'wrap = other\n@wrap'), CALL.replace('a < b','a <= b')]:
            with self.subTest(change=change):
                self.assertFalse(self.remember(change))

    def test_resource_scope_and_partial_reads(self):
        self.save('lib/assets/eu/base','old')
        self.save('lib/__init__.py', READER, [[1, 3]])
        self.assertFalse(self.remember(CLIENT))
        self.save('lib/__init__.py', READER, [[1, 7]])
        record, = self.remember(CLIENT)
        self.assertEqual(record['resource'],'lib/assets/eu/base')
        self.save('lib/assets/eu/other','changed')
        self.save('lib/__init__.py', READER+'\n# changed\n')
        use = CLIENT+'def more(): return calculate()\n'
        self.assertFalse(stale(self.root,'main.py',use,[record]))
        self.save('lib/assets/eu/base','changed')
        self.assertTrue(stale(self.root,'main.py',use,[record]))
        self.assertFalse(stale(self.root,'main.py',use.replace('eu/base','eu/other'),[record]))
        self.assertFalse(stale(self.root,'main.py',CLIENT+'def f(): return 0\n',[record]))

    def test_no_guessing_for_unsafe_or_indirect_paths(self):
        self.save('lib/__init__.py',READER,[[1, 7]])
        self.save('lib/assets/eu/base', 'abc')
        self.save('lib/other','abc')
        for arg in ['"../other"', 'dynamic', 'prefix + "base"', '"/etc/absent"']:
            self.assertFalse(self.remember(CLIENT.replace('"eu/base"',arg)))
        (self.root/'lib/assets/eu/link').symlink_to(self.root/'lib/other')
        self.assertFalse(self.remember(CLIENT.replace('eu/base','eu/link')))
        self.save('lib/__init__.py',READER.replace('return load(k)', 'k = alias(k)\n    return load(k)'),[[1, 8]])
        self.assertFalse(self.remember(CLIENT))

    def test_ignore_non_loaders_and_ambiguous_paths(self):
        self.save('lib/assets/eu/base','data')
        readers = [READER.replace('open(name, "rb")','open(name, mode="wb")'),
                   READER.replace('import os','import os\nos = replacement'),
                   READER.replace('import os','import os\nopen = fake'),
                   READER.replace('return open', 'name = other()\n    return open'),
                   READER.replace('name = os.', 'k = remap(k)\n    name = os.')]
        for source in readers:
            self.save('lib/__init__.py', source, [[1, 20]])
            with self.subTest(source=source):
                self.assertFalse(self.remember(CLIENT))

    def test_catalog_lookup_and_override(self):
        from unittest.mock import patch
        self.save('lib/assets/eu/base','data')
        source = '''import os
labels = ["us/base", "eu/base"]
def canon(word):
    table = {label.casefold(): label for label in labels}
    return table.get(word.casefold()) or word
def choose(value):
    value = canon(value)
    return load(value)
def load(value):
    prefix = os.getenv('ASSET_DIR')
    if prefix is not None:
        loc = os.path.join(prefix, value)
    else:
        loc = os.path.join(os.path.dirname(__file__), 'assets', value)
    return open(loc, 'rb')
'''
        self.save('lib/__init__.py',source,[[1, 15]])
        with patch.dict('os.environ',{},clear=True):
            self.assertEqual(len(self.remember(CLIENT)),1)
        with patch.dict('os.environ',{'ASSET_DIR':'/other'}):
            self.assertFalse(self.remember(CLIENT))
        self.save('lib/__init__.py',source.replace('us/base','EU/BASE'),[[1, 15]])
        self.assertFalse(self.remember(CLIENT))

    def test_competing_constructor_and_disabled_default(self):
        self.save('lib.py', GEN.replace('instrument(cls)', 'instrument(cls, order=False)'), [[1, 6]])
        self.assertFalse(self.remember(CALL))
        self.save('lib.py', GEN, [[1, 6]])
        self.assertFalse(self.remember(CALL.replace('@wrap', '@wrap(**options)')))


if __name__ == '__main__':
    unittest.main()
