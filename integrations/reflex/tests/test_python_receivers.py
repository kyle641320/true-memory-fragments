"""No-model tests of statically proven owners across imports and shadowing."""
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'scripts'))
from python_receivers import method_origins


class ReceiverTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name).resolve()
        lib = self.root / 'lib'
        lib.mkdir()
        (lib / '__init__.py').write_text('from .impl import East as First, West\n')
        (lib / 'impl.py').write_text('class East:\n    def rate(self): return 1\n'
                                     'class West:\n    def rate(self): return 2\n')
        (self.root / 'external.py').write_text('class East:\n    def rate(self): return 3\n')

    def origins(self, code, file='caller.py'):
        return method_origins(self.root, file, code, {'rate'}).get('rate', set())

    def test_alias_chains_and_relative_imports(self):
        expected = {('lib/impl.py', 'East.rate')}
        self.assertEqual(self.origins('import lib as data\n'
                                      'def f():\n    a = data.First()\n    b = a\n    return b.rate()'), expected)
        self.assertEqual(self.origins('from .impl import East as E\nE().rate()', 'lib/run.py'), expected)
        self.assertEqual(self.origins('from lib import First as Kind\nKind().rate()'), expected)
        self.assertEqual(self.origins('import lib.impl as x\nx.East().rate()'), expected)

    def test_independent_owners_and_same_class_name(self):
        calls = 'from lib import West\nfrom external import East\nEast().rate()\nWest().rate()'
        self.assertEqual(self.origins(calls), {('lib/impl.py', 'West.rate'), ('external.py', 'East.rate')})

    def test_unprovable_receivers_are_not_guessed(self):
        for body in ['def f(lib): return lib.First().rate()',
                     'def f(a): return a.rate()',
                     'a = lib.First()\nif cond: a = lib.West()\na.rate()',
                     'a = factory()\na.rate()',
                     'a = lib.First()\ndel a\na.rate()',
                     'if cond: a = lib.First()\na.rate()',
                     'a = lib.First()\n[a.rate() for a in others]',
                     'lib.First(.rate()']:
            with self.subTest(code=body):
                self.assertFalse(self.origins('import lib\n'+body))

    def test_no_import_execution_no_escape_and_cycles_terminate(self):
        flag = self.root / 'executed'
        (self.root / 'pkg.py').write_text('open('+repr(str(flag))+',"w").close()\nfrom lib import West')
        self.assertEqual(self.origins('import pkg\npkg.West().rate()'), {('lib/impl.py','West.rate')})
        self.assertFalse(flag.exists())
        (self.root / 'link.py').symlink_to(self.root / 'pkg.py')
        self.assertFalse(self.origins('import link\nlink.West().rate()'))
        (self.root / 'a.py').write_text('from b import Thing')
        (self.root / 'b.py').write_text('from a import Thing')
        self.assertFalse(self.origins('import a\na.Thing().rate()'))
