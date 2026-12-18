import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[3]
sys.path[:0] = [str(ROOT), str(ROOT/'integrations/reflex/scripts')]
import java_observation as obs
from tmf.store import Store


class JavaObservationTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.repo = Path(self.tmp.name)
        self.state = self.repo/'memory/.tmf'
        Store(self.state.parent).init()
        env = patch.dict(os.environ, TMF_JAVA_CLASSPATH='lib.jar')
        env.start()
        self.addCleanup(env.stop)
        self.dep = self.repo/'Lib.java'
        self.dep.write_text('''public class Lib {
    public static class Key {}
    public Lib() { this(new Key()); }
    public Lib(Key key) { int used = 1; }
    public Lib(String unused) { int separate = 1; }
    public static Lib open() { return new Lib(); }
    public static Lib open(String ignored) { return new Lib(ignored); }
}
''')
        self.client = self.repo/'Use.java'
        self.client.write_text('''import java.util.function.Supplier;
public class Use {
    public Lib use() { return Lib.open(); }
    public Lib direct() { return new Lib(new Lib.Key()); }
    public Supplier<Lib> reference() { return Lib::new; }
}
''')
        for args in [['javac','-g','Lib.java'], ['jar','cf','lib.jar','Lib.class','Lib$Key.class'],['git','init','-q']]:
            subprocess.run(args,cwd=self.repo,check=True,capture_output=True)
        obs.observe(self.repo,self.state,'Lib.java',obs.digest(self.dep.read_bytes()))
        self.remember()

    def remember(self):
        obs.remember(self.repo,self.state,'Use.java',obs.digest(self.client.read_bytes()),'')

    def edges(self):
        return json.loads(obs.snapshot_path(self.state,'Use.java').read_text())['edges']

    def test_constructor_nested_descriptor_and_reference(self):
        edges=self.edges()
        def keys(method):
            return {e.get('source_identity') for e in edges if '#'+method+'(' in e['consumer']}
        for method in ['use','direct','reference']:
            self.assertIn('Lib.Lib(Key)',keys(method))
            self.assertNotIn('Lib.Lib(String)',keys(method))
        self.assertIn('Lib.open()',keys('use'))
        self.assertNotIn('Lib.open(String)',keys('use'))
        self.assertTrue(any('LLib$Key;' in e['api'] for e in edges))

    def test_removed_dependency_and_unavailable_attribution(self):
        prior=self.edges()
        self.client.write_text('public class Use { invalid ! }')
        self.remember()
        self.assertEqual(prior,self.edges())
        self.client.write_text('public class Use { public int independent() { return 7; } }')
        self.remember()
        self.assertEqual([],self.edges())

    def test_unused_overload_and_removed_call_do_not_block(self):
        before=self.client.read_text()
        updated=before.replace('return Lib.open();','Lib value=Lib.open(); return value;')
        check=lambda text: obs.check(self.repo,self.state,'Use.java','write',{'content':text})
        self.dep.write_text(self.dep.read_text().replace('separate = 1','separate = 2'))
        self.assertEqual([],check(updated))
        self.dep.write_text(self.dep.read_text().replace('used = 1','used = 2'))
        expected=check(updated)
        self.assertTrue(any(x['qualname']=='Lib.Lib' for x in expected))
        old_line=next(line for line in before.splitlines() if 'return Lib.open();' in line)
        new_line=next(line for line in updated.splitlines() if 'Lib value=' in line)
        patch='\n'.join(['*** Begin Patch','*** Update File: Use.java','@@','-'+old_line,'+'+new_line,'*** End Patch'])
        self.assertEqual(expected,obs.check(self.repo,self.state,'Use.java','apply_patch',{'value':patch}))
        self.assertEqual([],check(before.replace('return Lib.open();','return null;')))

    def test_retry_is_bound_to_original_consumer_and_the_edited_call_path(self):
        original = self.client.read_text()
        self.dep.write_text(self.dep.read_text().replace('used = 1', 'used = 2'))
        def with_method(body):
            return original[:original.rindex('}')] + '    public Lib another() { ' + body + ' }\n}\n'

        first = with_method('return Lib.open();')
        findings = obs.check(self.repo, self.state, 'Use.java', 'write', {'content': first})
        uses = [u for finding in findings for u in finding.get('java_uses', [])]
        self.assertTrue(uses)

        def retained(text):
            request = dict(tool='write', args={'content': text}, expected=obs.digest(text.encode()), uses=uses)
            return obs.retained_uses(self.repo, self.state, 'Use.java', request)

        self.assertTrue(retained(with_method('int other = 17; return Lib./* unchanged */open();')))
        moved = with_method('return helper();').replace('public Lib another()',
            'private Lib helper() { return Lib.open(); }\n    public Lib another()')
        self.assertTrue(retained(moved))
        changed_caller = first.replace('return Lib.open();', 'int counter=0; return Lib.open();')
        self.assertTrue(retained(changed_caller))
        self.assertFalse(retained(with_method('return Lib.open("explicit");')))
        self.assertFalse(retained(with_method('return null;')))
        self.assertFalse(retained(original.replace('public class Use {', 'public class Use {\n    public int unrelated() { return 1; }')))
        with self.assertRaises(obs.AttributionUnavailable):
            retained(with_method('return Lib.missing();'))
        with patch.dict(os.environ, TMF_JAVA_CLASSPATH=''):
            with self.assertRaises(obs.AttributionUnavailable):
                retained(first)


    def test_helper_requires_same_descriptor_and_current_source(self):
        helper = self.repo/'Bridge.java'
        helper.write_text('''final class Bridge {
    static Lib call() { return Lib.open(); }
    static Lib call(int n) { return null; }
}''')
        obs.remember(self.repo, self.state, 'Bridge.java', obs.digest(helper.read_bytes()), '')
        self.client.write_text('''public class Use {
    public Lib run() { return Bridge.call(); }
}''')
        self.remember()
        self.dep.write_text(self.dep.read_text().replace('int used = 1', 'int used = 2'))
        def check(call):
            content = self.client.read_text().replace('return Bridge.call();', 'int i=0; return '+call+';')
            return obs.check(self.repo, self.state, 'Use.java', 'write', {'content': content})
        self.assertTrue(check('Bridge.call()'))
        self.assertFalse(check('Bridge.call(1)'))
        helper.write_text(helper.read_text().replace('Lib.open()', 'null'))
        self.assertFalse(check('Bridge.call()'))

    def test_implicit_ordering_only_for_a_known_natural_order(self):
        source = '''import java.util.TreeSet;
class Rank implements Comparable<Rank> {
    public int compareTo(Rank other) { return 0; }
}
class Use {
    void run(Rank key) {
        TreeSet<Rank> natural = new TreeSet<>();
        TreeSet<Rank> custom = new TreeSet<>((a,b) -> 0);
        natural.add(key);
        custom.add(key);
        natural = custom;
        natural.add(key);
    }
}'''
        calls = obs.typed_calls(self.repo, 'Use.java', source, self.state)
        lines = [c['range']['start_line'] for c in calls if c['target_symbol']=='java:Rank#compareTo(LRank;)I']
        self.assertEqual([source.splitlines().index('        natural.add(key);')], lines)


    def test_retry_tracks_the_edited_entry_not_an_unused_method(self):
        text = '''public class Use {
    static Lib nested() { return Lib.open(); }
    public Lib run() { return nested(); }
}'''
        self.client.write_text(text)
        self.remember()
        self.dep.write_text(self.dep.read_text().replace('int used = 1', 'int used = 2'))
        draft = text.replace('return nested();', 'int i=0; return nested();')
        hits = obs.check(self.repo, self.state, 'Use.java', 'write', {'content':draft})
        uses = [u for h in hits for u in h.get('java_uses', [])]
        self.assertTrue(uses)
        def still_used(code):
            req = dict(tool='write', args={'content':code}, expected=obs.digest(code.encode()), uses=uses)
            return obs.retained_uses(self.repo, self.state, 'Use.java', req)
        self.assertTrue(still_used(draft.replace('i=0', 'i=1')))
        self.assertFalse(still_used(draft.replace('return nested();', 'return null;')))

if __name__=='__main__':
    unittest.main()
