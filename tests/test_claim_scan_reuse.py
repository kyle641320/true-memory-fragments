import json
from pathlib import Path
import tempfile
import unittest
from tmf.store import Store
from tmf.schema import Claim


class ClaimScanTests(unittest.TestCase):
    def test_bulk_and_individual_reads_agree_and_objects_are_independent(self):
        with tempfile.TemporaryDirectory() as tmp:
            store = Store(Path(tmp))
            store.init()
            try:
                for i in range(2):
                    claim = Claim(id=f'claim_{i}', claim='same', kind='structure',
                                  scope='file', bindings=[], provenance='source',
                                  evidence='observed', confidence=1.0, endorsed_by=None,
                                  last_verified='test', model='none',
                                  body={'labels': [{'nested': ['中文', None, 7, False]}],
                                        'long': 'x'*256})
                    store.put_claim(claim)
                (store.claims_dir / 'bad.json').write_text('{', encoding='utf-8')
                first, second = list(store.iter_claims())
                self.assertEqual(first, store.get_claim(first.id))
                self.assertEqual(second, store.get_claim(second.id))
                first.body['labels'][0]['nested'].append('edit')
                self.assertEqual(second, store.get_claim(second.id))
                self.assertNotEqual(first, next(store.iter_claims()))
                file = store.claim_path(first.id)
                payload = json.loads(file.read_text(encoding='utf-8'))
                payload['claim'] = 'different'
                file.write_text(json.dumps(payload), encoding='utf-8')
                self.assertEqual(next(store.iter_claims()).claim, 'different')
            finally:
                store.index.close()
