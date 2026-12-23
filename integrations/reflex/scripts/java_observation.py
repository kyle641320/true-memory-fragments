"""Track a Java consumer's verified use of previously observed library declarations."""
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import tempfile
from functools import lru_cache

from tmf.java_extract import extract_java_methods


def digest(data):
    return hashlib.sha256(data).hexdigest()


def snapshot_path(state, rel):
    return state / 'java-consumers' / (digest(rel.encode()) + '.json')


def save(path, value):
    path.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(mode='w', dir=path.parent, delete=False) as out:
        json.dump(value, out, sort_keys=True)
    os.replace(out.name, path)


def classpath(repo):
    configured = os.environ.get('TMF_JAVA_CLASSPATH', '')
    return os.pathsep.join(str((repo / part).resolve()) for part in configured.split(os.pathsep) if part)


def command(args):
    result = subprocess.run(args, capture_output=True, text=True, timeout=20)
    return result.stdout if result.returncode == 0 else ''


class AttributionUnavailable(ValueError):
    pass


def source_root(repo, rel, source):
    # Use the package root of this source only, never a repo-wide name search.
    directory = (repo / rel).parent.resolve()
    for part in reversed(package_name(source).rstrip('.').split('.')):
        if not part:
            break
        if directory.name != part:
            return None
        directory = directory.parent
    return directory if directory.is_relative_to(repo.resolve()) else None


def typed_calls(repo, rel, source, state):
    cp = classpath(repo)
    if not cp:
        return []
    root = source_root(repo, rel, source)
    if root is not None and (state / 'java-consumers').is_dir():
        cp += os.pathsep + str(root)
    helper = Path(__file__).resolve().parents[3] / 'tools/javac-helper/TmfJavacFacts.java'
    with tempfile.TemporaryDirectory() as tmp:
        staged = Path(tmp) / Path(rel).name
        staged.write_text(source)
        cache = state / 'java-compiler' / digest(helper.read_bytes())[:16]
        cache.mkdir(parents=True, exist_ok=True)
        if not (cache / 'TmfJavacFacts.class').exists():
            with tempfile.TemporaryDirectory(dir=cache) as build:
                command(['javac', '-proc:none', '-d', build, str(helper)])
                for item in sorted(Path(build).glob('*.class'), key=lambda f:f.name=='TmfJavacFacts.class'):
                    os.replace(item,cache/item.name)
        output = command(['java','-cp',str(cache),'TmfJavacFacts',tmp,cp,staged.name])
    if not output:
        raise AttributionUnavailable('No verified javac attribution for this input')
    result = json.loads(output)['documents'][0]
    if result['content_sha256'] != digest(source.encode()):
        raise ValueError('javac returned facts for another input')
    return [x for x in result['facts'] if x['kind']=='call']


def postimage(tool, args, rel, repo, cwd=None):
    if tool == 'write':
        return args.get('content')
    module = Path(__file__).resolve().parents[1] / 'openclaw-plugin/postimage.mjs'
    script = ("import {pathToFileURL} from 'node:url'; import fs from 'node:fs';"
              "const {projectedContent}=await import(pathToFileURL(process.argv[1]));"
              "const args=JSON.parse(fs.readFileSync(0,'utf8'));"
              "process.stdout.write(JSON.stringify(projectedContent(...args)))")
    payload = [tool, args, str(repo), str(cwd or repo), str(repo/rel)]
    result = subprocess.run([os.environ.get('TMF_REFLEX_NODE','node'),'--input-type=module','-e',script,str(module)],
                            input=json.dumps(payload), capture_output=True, text=True, timeout=10, check=True)
    return json.loads(result.stdout)


def package_name(source):
    m=re.search(r'(?m)^\s*package\s+([\w.]+)\s*;',source)
    return m[1]+'.' if m else ''


def method_table(rel, source):
    lines=source.splitlines()
    return [(n,'\n'.join(lines[n.line_start-1:n.line_end])) for n in extract_java_methods(rel, source)]


def source_method_name(symbol):
    name = method_name(symbol)
    if name == '<init>':
        return owner(symbol).rsplit('.', 1)[-1].split('$')[-1]
    return name


def method_name(q):
    return q.partition('#')[2].partition('(')[0]


def owner(q):
    return q.partition('#')[0].removeprefix('java:')


def classpath_stamp(cp):
    entries = []
    for entry in cp.split(os.pathsep):
        try:
            st = Path(entry).stat()
            entries.append((st.st_ino, st.st_size, st.st_mtime_ns, st.st_ctime_ns))
        except OSError:
            entries.append(None)
    return tuple(entries)


@lru_cache(maxsize=48)
def _javap(cp, cls, verbose, stamp):
    return command(['javap', '-v' if verbose else '-c', '-l', '-p', '-s', '-classpath', cp, cls])


def javap(cp, cls, verbose=False):
    if not re.fullmatch(r'[\w.$]+', cls):
        return ''
    return _javap(cp, cls, verbose, classpath_stamp(cp))


@lru_cache(maxsize=48)
def binary_index(cp, cls, stamp):
    methods, locations = {}, {}
    header = current = None
    for line in javap(cp, cls).splitlines():
        if line.startswith('  ') and not line.startswith('   '):
            header, current = line.strip(), None
        elif line.strip().startswith('descriptor: (') and header and '(' in header:
            member = header.split('(')[0].split()[-1]
            name = '<init>' if member == cls else member.rsplit('.', 1)[-1]
            current = (name, line.strip().split(' ', 1)[1])
            methods[current], locations[current] = [], []
        elif current:
            if re.match(r'^\s*\d+:', line):
                methods[current].append(line.strip())
            else:
                point = re.fullmatch(r'\s*line (\d+): \d+', line)
                if point:
                    locations[current].append(int(point[1]))
    return methods, locations


def binary_methods(cp, cls):
    return binary_index(cp, cls, classpath_stamp(cp))[0]


def source_binding(table, cls, member, descriptor, locations):
    simple = cls.rsplit('.', 1)[-1].split('$')[-1]
    name = simple if member == '<init>' else member
    candidates = [node for node, _ in table if node.qualname == simple + '.' + name]
    if len(candidates) == 1 and sum(key[0] == member for key in locations) == 1:
        return candidates[0]
    # JVM descriptors distinguish overloads; the bytecode entry line selects the source declaration.
    lines = locations.get((member, descriptor), ())
    if lines:
        exact = [n for n in candidates if n.line_start <= lines[0] <= n.line_end]
        if len(exact) == 1:
            return exact[0]
    return None


def same_class_calls(methods,key,cls):
    pending=[key]; seen=set()
    while pending:
        item=pending.pop()
        if item in seen or item not in methods: continue
        seen.add(item)
        for line in methods[item]:
            m=re.search(r'// (?:InterfaceMethod|Method) ([^:]+):(\(\S+)',line)
            if m:
                ref=m[1]; target=ref.rsplit('.',1)[-1].strip(chr(34))
                if '.' not in ref or ref.rsplit('.',1)[0].replace('/','.')==cls:
                    pending.append((target,m[2]))
    return seen


def observation_file(state): return state/'java-observed.json'


def observed_sha(record):
    return record.get('sha') if isinstance(record,dict) else record


def observe(repo,state,rel,expected,ranges=None):
    path=repo/rel; source=path.read_bytes()
    if digest(source)!=expected: return
    from tmf.store import Store
    # A page proves only declarations whose entire source span was returned.
    seen=None
    if ranges is not None:
        seen={(node.qualname,node.line_start,node.line_end)
              for node,_ in method_table(rel,source.decode('utf-8'))
              if any(lo<=node.line_start<=node.line_end<=hi for lo,hi in ranges)}
        if not seen: return
    file=observation_file(state)
    with Store(state.parent).write_lock():
        if digest(path.read_bytes()) != expected:
            return
        entries=json.loads(file.read_text()) if file.exists() else {}
        previous=entries.get(rel)
        if seen is None:
            entries[rel]=expected  # preserve the existing whole-file format
        else:
            if previous==expected: return
            if observed_sha(previous)==expected:
                seen.update(tuple(row) for row in previous['seen'])
            entries[rel]={'sha':expected,'seen':sorted(seen)}
        save(file,entries)


def make_edges(repo,state,rel,source,task,calls=None):
    observed=observation_file(state)
    if not observed.exists(): return []
    calls=typed_calls(repo,rel,source,state) if calls is None else calls
    cp=classpath(repo);edges=[]
    for ref,record in json.loads(observed.read_text()).items():
        old_digest=observed_sha(record)
        seen=record.get('seen',[]) if isinstance(record,dict) else None
        if ref==rel: continue
        dep=repo/ref
        if not dep.is_file() or digest(dep.read_bytes())!=old_digest: continue
        old=dep.read_text(); cls=package_name(old)+dep.stem; table=method_table(ref,old)
        methods=binary_methods(cp,cls); byname={}
        for node,body in table: byname.setdefault(node.qualname.split('.')[-1],[]).append((node,body))
        def add(call,name,reason,desc=None,shape=None,binding=None,jvm_member=None):
            if binding is None and name is not None and len(byname.get(name,[]))!=1: return
            node=binding or (byname[name][0][0] if name is not None else None)
            if seen is not None and (node is None or [node.qualname,node.line_start,node.line_end] not in seen):
                return
            e=dict(consumer=call['source_symbol'],api=call['target_symbol'],path=ref,owner=cls,
                   name=name,descriptor=desc,rule=reason,shape=shape,old=node.class_hash if node else None)
            if binding is not None:
                e['source_identity']=binding.identity_key
                e['jvm_member']=jvm_member
            if e not in edges:edges.append(e)
        for call in calls:
            target=call['target_symbol'];name=method_name(target); desc=call['target_descriptor']; receiver=call.get('receiver_type')
            if owner(target)==cls or receiver==cls:
                for callee,sig in sorted(same_class_calls(methods,(name,desc),cls)):
                    locations = binary_index(cp, cls, classpath_stamp(cp))[1]
                    binding = source_binding(table, cls, callee, sig, locations)
                    if binding is not None:
                        add(call, binding.qualname.rsplit('.', 1)[-1], 'typed call', sig, binding=binding, jvm_member=callee)
                    elif (callee, sig) in methods:
                        add(call, None, 'typed call source file', sig, {'blob': old_digest, 'member': callee})
                if receiver==cls and owner(target)!=cls and (name,desc) not in methods:
                    add(call,None,'inherited virtual slot',desc,{'method':name})
        from java_framework_observations import framework_edges
        framework_edges(source,task,cls,old,table,calls,cp,add,javap,binary_methods)
    return edges


def live_path(repo, edge):
    for name, expected in edge.get('via', []):
        path = repo / name
        if (not path.resolve().is_relative_to(repo.resolve()) or not path.is_file()
                or digest(path.read_bytes()) != expected):
            return False
    return True


def through_helpers(repo, state, rel, source, calls):
    # Carry an observed dependency across a verified call, including the full
    # JVM descriptor. Never infer it from a simple method name or a read alone.
    root = source_root(repo, rel, source)
    if root is None:
        return
    snapshots = {}
    for call in calls:
        target = call['target_symbol']
        cls = owner(target).split('$', 1)[0]
        if not all(part.isidentifier() for part in cls.split('.')):
            continue
        helper = root.joinpath(*cls.split('.')).with_suffix('.java')
        name = helper.relative_to(repo.resolve()).as_posix()
        if name == rel or not helper.resolve().is_relative_to(root):
            continue
        if name not in snapshots:
            path = snapshot_path(state, name)
            if not path.is_file() or not helper.is_file():
                snapshots[name] = {}
            else:
                record = json.loads(path.read_text())
                snapshots[name] = record if digest(helper.read_bytes()) == record['source'] else {}
        record = snapshots[name]
        for edge in record.get('edges', []):
            if edge['consumer'] != target or edge['rule'] != 'typed call':
                continue
            via = edge.get('via', [])
            if any(p == rel for p, _ in via) or not live_path(repo, edge):
                continue
            yield dict(edge, consumer=call['source_symbol'], api=target,
                       via=[[name, record['source']], *via])


def remember(repo,state,rel,expected,task):
    data=(repo/rel).read_bytes()
    if digest(data)!=expected or not classpath(repo):return
    source = data.decode()
    try:
        calls = typed_calls(repo, rel, source, state)
    except AttributionUnavailable:
        return  # An incomplete compile cannot invalidate the last verified observation.
    file = snapshot_path(state,rel)
    edges = make_edges(repo,state,rel,source,task,calls)
    for edge in through_helpers(repo, state, rel, source, calls):
        if edge not in edges:
            edges.append(edge)
    previous = json.loads(file.read_text())['edges'] if file.exists() else []
    observed = observation_file(state)
    versions = json.loads(observed.read_text()) if observed.exists() else {}
    uses = {(call['source_symbol'],call['target_symbol']) for call in calls}
    # A new observation of a sibling cannot retire an existing, still-used binding.
    def edge_key(e):
        return tuple(e.get(k) for k in ('consumer','api','path','name','descriptor','source_identity'))
    renewed={edge_key(e) for e in edges}
    for edge in previous:
        if not live_path(repo, edge):
            continue
        if (edge['consumer'],edge['api']) not in uses or edge_key(edge) in renewed:
            continue
        dep=repo/edge['path']
        record=versions.get(edge['path'])
        if isinstance(record,dict) or not dep.is_file() or record!=digest(dep.read_bytes()):
            edges.append(edge)
    if edges or previous:
        from tmf.store import Store
        with Store(state.parent).write_lock():
            if digest((repo/rel).read_bytes()) == expected:
                save(file,dict(source=expected,edges=edges))


def reachable_symbols(calls,changed):
    queue=[x for x in calls if x['source_symbol'] in changed]; reached=set(changed)
    while queue:
        item=queue.pop();sym=item['target_symbol']
        if sym in reached: continue
        reached.add(sym);queue.extend(x for x in calls if x['source_symbol']==sym)
    return reached


def relevant(edges, reached):
    def covers(edge):
        if edge['api'] in reached: return True
        if edge['rule']=='inherited virtual slot':
            override='java:'+edge['owner']+'#'+edge['shape']['method']+edge['descriptor']
            return override in reached
        return False
    return [edge for edge in edges if covers(edge)]


def modified_methods(rel, before, after):
    prior = {n.identity_key: n.class_hash for n, _ in method_table(rel, before)}
    return [n for n, _ in method_table(rel, after) if prior.get(n.identity_key) != n.class_hash]


def edited_path(calls, modified):
    changed = {c['source_symbol'] for c in calls if any(
        n.line_start <= c['range']['start_line'] + 1 <= n.line_end and
        n.qualname.rsplit('.', 1)[-1] == source_method_name(c['source_symbol'])
        for n in modified)}
    return changed, reachable_symbols(calls, changed)


def dependency_uses(calls, entries, consumer, api):
    # Bind a use in the edited call path to the original, typed consumer of this overload.
    # Re-reading a library declaration refreshes its claim but does not alter either use.
    origin = next((c for c in calls if c['source_symbol'] == consumer and c['target_symbol'] == api), None)
    if origin is None:
        return set()
    # Bind the retry to the actual edited entry. A helper may still exist
    # verbatim even after the new implementation stops calling it.
    uses = set()
    for entry in entries:
        reached = reachable_symbols(calls, {entry})
        for call in calls:
            if call['source_symbol'] in reached and call['target_symbol'] == api:
                uses.add((consumer, origin['consumer_hash'], api, entry, call['expression_hash']))
    return uses


def retained_uses(repo, state, rel, request):
    after = postimage(request['tool'],request['args'],rel,repo,request.get('cwd'))
    if after is None and request['expected'] == 'absent':
        return False
    if not isinstance(after, str) or digest(after.encode()) != request['expected']:
        raise ValueError('Cannot verify proposed Java source')
    if not classpath(repo):
        raise AttributionUnavailable('Cannot verify a recorded Java call without its classpath')
    calls = typed_calls(repo, rel, after, state)
    # Follow each blocked caller into local helpers. Surrounding method edits do
    # not retire a use; removal of that call path or a changed invocation can.
    for _, _, api, caller, expression in request['uses']:
        reached = reachable_symbols(calls, {caller})
        if any(c['source_symbol'] in reached and c['target_symbol'] == api and
               c['expression_hash'] == expression for c in calls):
            return True
    return False


def check(repo,state,rel,tool,args,*,cwd=None,verified_reads=None):
    file=snapshot_path(state,rel)
    if not file.exists():return []
    before=(repo/rel).read_text() if (repo/rel).is_file() else ''
    after=postimage(tool,args,rel,repo,cwd)
    if after is None or after==before:return []
    edges=[e for e in json.loads(file.read_text())['edges'] if live_path(repo, e)]
    modified = modified_methods(rel, before, after)
    if not modified or not edges:
        return []
    calls, entries = [], set()
    try:
        calls=typed_calls(repo,rel,after,state)
    except AttributionUnavailable:
        # Preserve a known dependency when a changed consumer fails to type-check.
        matched=[e for e in edges if any(n.qualname.rsplit('.',1)[-1]==source_method_name(e['consumer']) for n in modified)]
    else:
        entries, reached = edited_path(calls, modified)
        matched = relevant(edges, reached)
    result=[];cp=classpath(repo)
    from tmf.store import Store
    from tmf.git import GitRepo
    from claim_selection import select_file_claims
    store=Store(state.parent); git=GitRepo(str(repo))
    for ref in sorted({e['path'] for e in matched}):
        data=(repo/ref).read_bytes()
        current=data.decode('utf-8').replace('\r\n','\n').replace('\r','\n')
        nodes=method_table(ref,current); blob=git.blob_sha(ref)
        # The OpenClaw caller supplies intervals only after matching the before
        # and after events, content and version. A shared re-warm alone proves
        # nothing about this reader. None preserves the standalone hook contract.
        whole_read = verified_reads is None
        pages = []
        if verified_reads is not None:
            receipt = verified_reads.get(ref, {})
            if receipt.get('sha') == digest(data):
                pages = receipt['pages']
                lines = current.count('\n') + int(not current.endswith('\n'))
                whole_read = any(lo == 1 and hi >= lines for lo, hi in pages)
        claims=select_file_claims(store.iter_claims(),ref)
        if whole_read and claims and all(x.bindings[0].file_blob==blob for x in claims):continue
        refreshed = {(b.qualname, b.line_start, b.line_end, b.fn_hash)
                     for claim in claims for b in claim.bindings if b.file_blob == blob}
        for edge in [e for e in matched if e['path']==ref]:
            name=edge['name']; cls=edge['owner']; reason=edge['rule']; shape=edge.get('shape'); candidates=[]
            if reason=='inherited virtual slot':
                name=shape['method']; slot=(name,edge['descriptor'])
                if slot not in binary_methods(cp,cls):continue
                candidates=[(n,b) for n,b in nodes if n.qualname.split('.')[-1]==name]
                if len(candidates)>1:
                    params=re.findall(r'(?:\[*(?:L[^;]+;|[BCDFIJSZ]))',slot[1].split(')')[0][1:]);type_names=[p.strip('L;').split('/')[-1] for p in params if p.startswith('L')]
                    candidates=[(n,b) for n,b in candidates if all(re.search(r'\b'+re.escape(t)+r'\b',b.split('{')[0]) for t in type_names)]
            elif reason=='typed call source file':
                if digest((repo/ref).read_bytes()) == shape['blob']:
                    continue
                candidates=[(None,None)]
                name=shape['member']
            elif edge.get('source_identity'):
                found=[(n,b) for n,b in nodes if n.identity_key==edge['source_identity']]
                if not found:
                    member = edge.get('jvm_member', name)
                    methods, locations = binary_index(cp, cls, classpath_stamp(cp))
                    binding = source_binding(nodes, cls, member, edge['descriptor'], locations) if (member,edge['descriptor']) in methods else None
                    found=[(n,b) for n,b in nodes if n==binding]
                if len(found)==1 and found[0][0].class_hash==edge['old']:
                    continue
                candidates=found or [(None,None)]
            elif reason=='serialized bean getter surface':
                from java_framework_observations import getters
                added=set(getters(binary_methods(cp,cls)))-set(shape['getters']); removed=set(shape['getters'])-set(getters(binary_methods(cp,cls)))
                if added:candidates=[(n,b) for n,b in nodes if n.qualname.split('.')[-1] in {a.split('(')[0] for a in added} and re.search(r'\bpublic\b',b.split('{')[0])];
                if removed and not candidates:candidates=[(None,None)]
            else:
                found=[(n,b) for n,b in nodes if n.qualname.split('.')[-1]==name]
                if len(found)==1 and found[0][0].class_hash==edge['old']:continue
                candidates=found or [(None,None)]
            for n,b in candidates:
                if n and (n.qualname, n.line_start, n.line_end, n.class_hash) in refreshed:
                    if whole_read or any(lo <= n.line_start <= n.line_end <= hi for lo, hi in pages):
                        continue
                item=dict(path=ref,qualname=n.qualname if n else cls+'.'+str(name or 'getters'),line_start=n.line_start if n else None,line_end=n.line_end if n else None,detail=reason)
                existing = next((v for v in result if all(v.get(k)==value for k,value in item.items())), None)
                if existing is None:
                    existing = item
                    result.append(existing)
                if edge['rule'] == 'typed call' and edge.get('source_identity') and n:
                    uses = dependency_uses(calls, entries,edge['consumer'],edge['api'])
                    if uses:
                        previous = {tuple(u) for u in existing.get('java_uses', [])}
                        existing['java_uses'] = sorted(previous | uses)

    return result


def main():
    import sys
    req=json.load(sys.stdin); repo=Path(req['repo']).resolve();state=Path(req['state']).resolve();rel=req['path']; file=(repo/rel).resolve()
    if not file.is_relative_to(repo) or file.suffix!='.java':raise ValueError('expected Java source inside repository')
    action=req['action']
    if action=='retry_uses':
        print(json.dumps({'retained': retained_uses(repo,state,rel,req)}));return
    if action=='preview':
        text=postimage(req['tool'],req['args'],rel,repo,req.get('cwd'))
        print(json.dumps({'expected':None if text is None else digest(text.encode())}));return
    if action=='read':observe(repo,state,rel,req['sha'],req.get('ranges'))
    elif action=='write':
        if digest(file.read_bytes())!=req['sha']:return
        remember(repo,state,rel,req['sha'],req.get('task',''))
        from local_warm import local_warm
        local_warm(str(repo),rel,str(state))
    else:raise ValueError('unknown Java observation operation')
    print('{}')

if __name__=='__main__':main()
