"""Only bind a concrete use to a verified, repository-local Python method."""
import hashlib
from pathlib import Path
import sys
import tempfile
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'scripts'))
from implicit_dependencies import observe, stale


SOURCE = '''class Records:
    def __len__(self):
        return 10

    def label(self):
        return "blue"

class Irrelevant:
    def __len__(self):
        return 99
'''
CLIENT = '''from lib import Records as R

def count():
    values = R()
    return len(values)
'''
USED = CLIENT + '\ndef summary():\n    return count() + 1\n'


class ProtocolReads(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name).resolve()
        self.reads = {}

    def save(self, rel, code, pages=None):
        path = self.root / rel
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(code.encode())
        digest = hashlib.sha256(path.read_bytes()).hexdigest()
        if pages:
            self.reads[rel] = {'sha': digest, 'pages': pages}
        return digest

    def confirm(self, body=CLIENT, previous=()):
        sha = self.save('client.py', body)
        return observe(self.root, 'client.py', sha, self.reads, list(previous))

    def test_bind_protocols_without_executing_source(self):
        for use, name in [('len(obj)', '__len__'), ('str(obj)', '__str__'),
                          ('item in obj', '__contains__'), ('item not in obj', '__contains__'),
                          ('obj[item]', '__getitem__'), ('obj + item', '__add__'),
                          ('list(obj)', '__iter__'), ('iter(obj)', '__iter__'),
                          ('sorted(obj)', '__iter__'), ('tuple(obj)', '__iter__'),
                          ('[x for x in obj]', '__iter__')]:
            with self.subTest(use=use):
                src = ('raise RuntimeError("never execute")\nclass Index:\n'
                       f'    def {name}(self, *args):\n        return 3\n')
                body = ('import lib as api\ndef query(item):\n'
                        f'    obj = api.Index(item)\n    return {use}\n')
                self.save('lib.py', src, [[3, 4]])
                record, = self.confirm(body)
                self.assertEqual((record['path'], record['qualname']), ('lib.py', 'Index.' + name))
                self.save('lib.py', src.replace('return 3', 'return 8'))
                hits = stale(self.root, 'client.py', body + '\ndef f(): return query(3)\n', [record])
                self.assertEqual([x['qualname'] for x in hits], ['Index.' + name])

    def test_same_class_and_reachable_change_only(self):
        self.save('lib.py', SOURCE, [[2, 3]])
        record, = self.confirm()
        self.assertEqual(record['qualname'], 'Records.__len__')
        for after in (SOURCE.replace('99', '100'), SOURCE.replace('blue', 'green'),
                      '# moved\n' + SOURCE, SOURCE.replace('10', '10  # comment')):
            self.save('lib.py', after)
            self.assertFalse(stale(self.root, 'client.py', USED, [record]))
        self.save('lib.py', SOURCE.replace('10', '11'))
        for new in (CLIENT + '\ndef unrelated(): return 1\n',
                    CLIENT + '\ndef other(count): return count()\n',
                    CLIENT + '\ndef other(): return "count"\n',
                    CLIENT.replace('len(values)', 'str(values)')):
            self.assertFalse(stale(self.root, 'client.py', new, [record]))
        hit, = stale(self.root, 'client.py', USED, [record])
        self.assertNotEqual(hit['implicit']['current'], record['digest'])
        self.assertEqual(self.confirm(CLIENT, [record]), [record])
        self.assertEqual(self.confirm('def unrelated(): return 0\n', [record]), [])

    def test_unseen_or_different_version_cannot_create_a_record(self):
        self.save('lib.py', SOURCE)
        self.assertFalse(self.confirm())
        for pages in ([[2, 2]], [[5, 6]], [[8, 10]], [[1, 1], [3, 10]]):
            self.save('lib.py', SOURCE, pages)
            self.assertFalse(self.confirm())
        self.save('lib.py', SOURCE, [[2, 3]])
        self.save('lib.py', SOURCE.replace('10', '14'))
        self.assertFalse(self.confirm())

    def test_constructors_and_builtins_are_not_guessed(self):
        self.save('lib.py', SOURCE, [[1, 10]])
        for text in (CLIENT.replace('count()', 'count(len)'),
                     CLIENT.replace('count()', 'count(R)'),
                     CLIENT.replace('values = R()', 'values = R'),
                     CLIENT.replace('values = R()', 'values = R()\n    values = other()'),
                     CLIENT.replace('values = R()', 'if flag:\n        values = R()'),
                     CLIENT.replace('values = R()', 'values = other(R())'),
                     CLIENT.replace('len(values)', 'values.title'),
                     CLIENT.replace('len(values)', 'len(values, 1)'),
                     CLIENT.replace('len(values)', 'len(values) if False else (lambda: R())()').replace('len(values)', '0'),
                     CLIENT + '\nlen = other\n', CLIENT + '\nR = other\n',
                     CLIENT + '\nfrom dynamic import *\n'):
            with self.subTest(text=text):
                self.assertFalse(self.confirm(text))

    def test_reexport_aliases_only_follow_unique_definitions(self):
        self.save('lib/__init__.py', 'from .items import Records\n')
        self.save('lib/items.py', SOURCE, [[2, 3]])
        one, = self.confirm()
        self.assertEqual(one['path'], 'lib/items.py')
        self.save('lib/__init__.py', 'from .items import Records\nRecords = factory()\n')
        self.assertFalse(self.confirm())
        self.save('lib/__init__.py', 'from .items import Records\n')
        self.save('lib.py', SOURCE, [[2, 3]])
        self.assertFalse(self.confirm())

    def test_dynamic_or_ambiguous_method_is_not_an_anchor(self):
        for data in (SOURCE + '\nRecords = other\n',
                     SOURCE.replace('    def __len__', '    @decorator\n    def __len__'),
                     '@rewrite\n' + SOURCE, SOURCE.replace('class Records:', 'class Records(metaclass=M):'),
                     SOURCE.replace('    def label', '    def __len__'),
                     SOURCE.replace('    def label', '    __len__ = x\n    def label'),
                     SOURCE.replace('    def label', '    async def __len__')):
            with self.subTest(data=data):
                self.save('lib.py', data, [[1, 20]])
                self.assertFalse(self.confirm())

    def test_explicit_direct_parent_and_override(self):
        self.save('lib.py', 'from base import Container\nclass Records(Container): pass\n')
        self.save('base.py', SOURCE.replace('Records', 'Container'), [[2, 3]])
        record, = self.confirm()
        self.assertEqual((record['path'], record['qualname']), ('base.py', 'Container.__len__'))
        self.save('lib.py', 'from base import Container\nclass Records(Container):\n    def __len__(self): return 2\n')
        self.assertFalse(self.confirm())
        self.assertFalse(stale(self.root, 'client.py', USED, [record]))
        self.save('lib.py', 'from base import Container\nclass Records(Unknown, Container): pass\n')
        self.assertFalse(self.confirm())

    def test_subscript_store_is_not_a_read(self):
        self.save('lib.py', SOURCE.replace('__len__', '__getitem__'), [[1, 10]])
        self.assertFalse(self.confirm(CLIENT.replace('return len(values)', 'values[1] = 12')))


    def test_syntax_error_in_another_module_does_not_hide_known_change(self):
        self.save('bad.py', 'class Broken(')
        self.save('lib.py', SOURCE, [[2, 3]])
        module = 'from bad import Broken\ndef broken(): return len(Broken())\n'
        record, = self.confirm(module + CLIENT)
        self.save('lib.py', SOURCE.replace('10', '12'))
        got = stale(self.root, 'client.py', module + USED, [record])
        self.assertEqual([r['qualname'] for r in got], ['Records.__len__'])

    def test_no_old_method_notice_after_alias_points_to_another_class(self):
        self.save('lib/__init__.py', 'from .items import Records\n')
        self.save('lib/items.py', SOURCE, [[2, 3]])
        record, = self.confirm()
        self.save('lib/items.py', SOURCE.replace('10', '11'))
        self.save('lib/__init__.py', 'from .items import Irrelevant as Records\n')
        self.assertFalse(stale(self.root, 'client.py', USED, [record]))
        self.assertFalse(self.confirm(CLIENT, [record]))

    def test_original_version_restored_and_no_user_source_is_kept(self):
        import json
        self.save('lib.py', SOURCE, [[2, 3]])
        record, = self.confirm()
        self.assertEqual(set(record), {'path', 'qualname', 'digest', 'use'})
        persisted = json.loads(json.dumps([record]))
        self.save('lib.py', SOURCE.replace('10', '88'))
        self.assertTrue(stale(self.root, 'client.py', USED, persisted))
        self.save('lib.py', SOURCE)
        self.assertFalse(stale(self.root, 'client.py', USED, persisted))

    def test_unrelated_decorated_calls_and_shadowed_import_do_not_create_claims(self):
        self.save('lib.py', SOURCE, [[2, 3]])
        self.assertFalse(self.confirm(CLIENT.replace('def count', '@unrelated\ndef count')))
        self.assertFalse(self.confirm(CLIENT.replace('    values', '    R = lambda: []\n    values')))
        self.assertFalse(self.confirm(CLIENT.replace('    values', '    len = lambda x: 0\n    values')))


    def test_new_arguments_do_not_hide_the_same_method(self):
        self.save('lib.py', SOURCE, [[2, 3]])
        record, = self.confirm()
        self.save('lib.py', SOURCE.replace('10', '13'))
        other = CLIENT.replace('R()', 'R(page=3)')
        self.assertEqual(len(stale(self.root, 'client.py', other, [record])), 1)

    def test_constructor_dispatch_and_class_writes(self):
        for statement in ['Records.__len__ = replacement', 'del Records.__len__',
                          'setattr(Records, "__len__", replacement)']:
            self.save('lib.py', SOURCE + statement + '\n', [[1, 12]])
            self.assertFalse(self.confirm())
        self.save('lib.py', SOURCE, [[1, 12]])
        self.assertFalse(self.confirm(CLIENT + 'R.__len__ = replacement\n'))
        for impl in ['return Other()', 'return chosen', 'return object.__new__(Other)']:
            src = SOURCE.replace('    def label', '    def __new__(cls): ' + impl + '\n    def label')
            self.save('lib.py', src, [[1, 12]])
            self.assertFalse(self.confirm())
        src = SOURCE.replace('    def label', '''    def __new__(cls, name, variant=None):
        if variant is None:
            return object.__new__(cls)
        else:
            return object.__new__(Other)
    def label''')
        self.save('lib.py', src, [[1, 20]])
        default = CLIENT.replace('R()', 'R("crate")')
        record, = self.confirm(default)
        for args in ['"crate", 3', '"crate", variant=1', '*args', '**options']:
            self.assertFalse(self.confirm(CLIENT.replace('R()', 'R(' + args + ')')))
        # confirm() writes its test source. Restore the initial caller after
        # testing alternate factory invocations, before diffing the draft.
        self.save('client.py', default)
        self.assertEqual((self.root / 'client.py').read_text(), default)
        self.save('lib.py', src.replace('10', '11'))
        with_both = default + '\ndef alt(): return len(R("crate", 1))\n'
        self.assertTrue(stale(self.root, 'client.py', with_both.replace('crate', 'box'), [record]))
        self.assertFalse(stale(self.root, 'client.py', with_both, [record]))


if __name__ == '__main__':
    unittest.main()
