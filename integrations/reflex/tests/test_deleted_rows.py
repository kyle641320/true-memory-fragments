"""A deletion has an old span, not a new row in the following function."""
import hashlib
from pathlib import Path
import sys
import tempfile
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'scripts'))
from implicit_dependencies import observe, stale
from python_receivers import changed_rows, method_origins


class DeletedRows(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name).resolve()
        self.client = self.root / 'client.py'

    def check_use(self, before, after, expected):
        source = 'def rate(x=1, normalize=False):\n    return x  # yuan\n'
        dep = self.root / 'price.py'
        dep.write_text(source)
        old = 'from price import rate\n' + before
        new = 'from price import rate\n' + after
        self.client.write_text(old)
        reads = {dep.name: {'sha': hashlib.sha256(dep.read_bytes()).hexdigest(), 'pages': [[1, 2]]}}
        edges = observe(self.root, self.client.name, hashlib.sha256(self.client.read_bytes()).hexdigest(),
                        reads, [], basis='source-v1')
        self.assertEqual(len(edges), 1)
        self.assertFalse(stale(self.root, self.client.name, new, edges))
        dep.write_text(source.replace('yuan', 'fen'))
        hits = stale(self.root, self.client.name, new, edges)
        self.assertEqual([(h['path'], h['qualname']) for h in hits], [('price.py', 'rate')] if expected else [])

    def test_parameter_and_standalone_call(self):
        for prefix in ('def run():\n    return ', 'async def run():\n    return ', 'amount = ', ''):
            with self.subTest(prefix=prefix):
                body = prefix + 'rate(\n    x=1,\n    normalize=False,\n)\n'
                self.check_use(body, body.replace('    normalize=False,\n', ''), True)

    def test_delete_last_statement_and_edit_elsewhere(self):
        body = 'def use():\n    x = rate()\n    return x\ndef other():\n    return 0\n'
        after = body.replace('    return x\n', '')
        self.check_use(body, after, True)
        self.check_use(body, after.replace('return 0', 'return 1'), True)

    def test_no_borrowing_from_neighbor(self):
        other = 'def other():\n    x = 1\n    return x\n'
        use = 'def use():\n    return rate()\n'
        self.check_use(other + use, use, False)
        self.check_use(other + use, other.replace('    return x\n', '') + use, False)
        self.check_use(use + other, use, False)
        self.check_use(use, use, False)
        self.check_use(use + '# outside\n', use, False)

    def test_removed_call_is_not_used(self):
        self.check_use('def use():\n    x = rate()\n    return 0\n', 'def use():\n    return 0\n', False)

    def test_deletion_inside_receiver_call(self):
        (self.root / 'price.py').write_text('class Price:\n    def rate(self, x=1): return x\n')
        old = 'from price import Price\ndef use():\n    return Price().rate(\n        x=2,\n    )\n'
        self.client.write_text(old)
        new = old.replace('        x=2,\n', '')
        rows = changed_rows(self.root, self.client.name, new)
        origins = method_origins(self.root, self.client.name, new, {'rate'}, rows)
        self.assertEqual(origins['rate'], {('price.py', 'Price.rate')})

    def test_unparseable_old_file_preserves_new_lines(self):
        self.client.write_text('def broken(:\n    x = 1\n    y = 2\n')
        rows = changed_rows(self.root, self.client.name, 'def fixed():\n    x = 1\n')
        self.assertIn(1, rows)

    def test_shared_tail_does_not_move_a_deleted_function_into_its_neighbor(self):
        functions = [
            f'def f{i}():\n    return rate(\n        x={i},\n        normalize=False,\n    )\n'
            for i in range(3)
        ]
        self.check_use(''.join(functions), functions[0] + functions[2], False)
        self.check_use(''.join(functions), functions[0] + functions[2].replace('        normalize=False,\n', ''), True)
