"""Two bounded Python use edges. Never import or execute workspace code.

At confirmed write time join the caller to a fully Read generator or to a
Read loader and the specific on-disk file it selects. Persist no source text.
"""
from __future__ import annotations

import ast
import hashlib
import json
import os
import sys
from pathlib import Path

from python_receivers import _bindings, _names, changed_rows


_PROTOCOLS = {ast.Eq: '__eq__', ast.NotEq: '__ne__', ast.Lt: '__lt__',
              ast.LtE: '__le__', ast.Gt: '__gt__', ast.GtE: '__ge__'}


def _hash(data):
    return hashlib.sha256(data).hexdigest()


def _one(seq):
    it = iter(seq)
    first = next(it, None)
    return first if next(it, None) is None else None


def _read(root, rel, limit=2**20):
    p = Path(rel)
    if p.is_absolute() or set(p.parts) & {'..', '.tmf', '.git', '.venv', 'node_modules'}:
        return None
    file = root / p
    if file.resolve() != file or not file.is_file() or file.stat().st_size > limit:
        return None
    with file.open('rb') as stream:
        data = stream.read(limit + 1)
    return data if len(data) <= limit else None


def _text(n):
    return n.value if isinstance(n, ast.Constant) and isinstance(n.value, str) else None


def _ref(n):
    if isinstance(n, ast.Name):
        return n.id
    if isinstance(n, ast.Attribute):
        return _ref(n.value) + '.' + n.attr
    return ''


def _origin(expr, imports):
    name, _, rest = _ref(expr).partition('.')
    if name in imports and imports[name][1] < expr.lineno:
        return (imports[name][0] + '.' + rest).rstrip('.')


def _relevant(tree, rows):
    # Include callees and their module-level constants, not unrelated edits.
    if rows is None:
        return tree.body
    out, names = set(), set()
    for node in tree.body:
        if any(node.lineno <= line <= node.end_lineno for line in rows):
            out.add(node)
    for _ in range(8):
        prev = len(out)
        names.update(n.id for s in out for n in ast.walk(s)
                     if isinstance(n, ast.Name) and isinstance(n.ctx, ast.Load))
        out.update(n for n in tree.body if getattr(n, 'name', '') in names or
                   (isinstance(n, ast.Assign) and any(_ref(t) in names for t in n.targets)))
        if len(out) == prev:
            break
    return out


def _switches(proto):
    group = 'eq' if proto in ('__eq__', '__ne__') else 'order'
    return {group, 'cmp', proto.strip('_')}


def _uses(tree, rel, rows=None):
    counts, imports, assignments = _bindings(tree, Path(rel))
    classes = {n.name: n for n in tree.body if isinstance(n, ast.ClassDef)
               and counts[n.name] == 1 and len(n.decorator_list) == 1}
    for node in _relevant(tree, rows):
        if isinstance(node, ast.Assign) and len(node.targets) == 1:
            call = node.value
            if not isinstance(call, ast.Call) or len(call.args) != 1 or call.keywords:
                continue
            key, origin = _text(call.args[0]), _origin(call.func, imports)
            if origin and key and _ref(node.targets[0]) in assignments:
                yield ('file', origin, key)
        if not isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)) or not classes:
            continue
        local, _, _ = _bindings(node, Path(rel))
        types = {a.arg: _ref(a.annotation) or _text(a.annotation)
                 for a in node.args.posonlyargs + node.args.args + node.args.kwonlyargs
                 if local[a.arg] == 1}
        for cmp in _names(node):
            if not isinstance(cmp, ast.Compare) or len(cmp.ops) != 1:
                continue
            proto = _PROTOCOLS.get(type(cmp.ops[0]))
            name = types.get(_ref(cmp.left))
            if not proto or name not in classes or types.get(_ref(cmp.comparators[0])) != name:
                continue
            cls = classes[name]
            if _bindings(cls, Path(rel))[0][proto] or cls.bases or cls.keywords:
                continue
            dec, enabled = cls.decorator_list[0], ()
            if isinstance(dec, ast.Call):
                if dec.args or any(k.arg is None or (k.arg in _switches(proto)
                        and not (isinstance(k.value, ast.Constant) and k.value.value is True))
                        for k in dec.keywords):
                    continue
                enabled = tuple(sorted(k.arg for k in dec.keywords if k.arg in _switches(proto)))
                dec = dec.func
            origin = _origin(dec, imports)
            if origin:
                yield ('method', origin, proto, name, enabled)



def _definition(tree, name, kind=ast.FunctionDef):
    return _one(n for n in tree.body if isinstance(n, kind) and n.name == name)


class _Sources:
    """Resolve explicit local re-exports. Only covered definitions can be anchors."""
    def __init__(self, root, reads):
        self.root, self.reads, self.cache = root, reads, {}

    def module(self, rel):
        if rel not in self.cache and len(self.cache) < 16:
            data = _read(self.root, rel)
            if not data:
                return
            tree = ast.parse(data)
            self.cache[rel] = (tree, _bindings(tree, Path(rel)), _hash(data))
        return self.cache.get(rel)

    def covered(self, rel, node):
        seen = self.reads.get(rel)
        return seen and self.cache[rel][2] == seen['sha'] and any(
            lo <= node.lineno and node.end_lineno <= hi for lo, hi in seen['pages'])

    def resolve(self, origin):
        for _ in range(6):
            module, _, name = origin.rpartition('.')
            if not module or not all(x.isidentifier() for x in module.split('.')):
                return
            base = module.replace('.', '/')
            rel = _one(r for r in (base + '.py', base + '/__init__.py') if (self.root/r).is_file())
            item = rel and self.module(rel)
            if not item:
                return
            tree, (counts, imports, _), _ = item
            if counts[name] != 1:
                return
            if name not in imports:
                fn = _definition(tree, name)
                if fn:
                    return rel, tree, fn
                return
            origin = imports[name][0]


def _calls(fn):
    return [c for c in ast.walk(fn) if isinstance(c, ast.Call)]


def _builders(tree, fn):
    # Follow a local instance only when both the constructor and the called
    # method resolve uniquely. Matching a method name in another class is unsafe.
    calls = _calls(fn)
    yield fn
    for n in ast.walk(fn):
        if not isinstance(n, ast.Assign) or not isinstance(n.value, ast.Call) or len(n.targets) != 1:
            continue
        if not isinstance(n.targets[0], ast.Name):
            continue
        cls = _definition(tree, _ref(n.value.func), ast.ClassDef)
        var = n.targets[0].id
        if not cls or sum(isinstance(x, ast.Name) and x.id == var and isinstance(x.ctx, ast.Store)
                          for x in ast.walk(fn)) != 1:
            continue
        for c in calls:
            if isinstance(c.func, ast.Attribute) and _ref(c.func.value) == var and c.lineno > n.lineno:
                method = _definition(cls, c.func.attr)
                if method:
                    yield method


def _generators(src, entry, protocol, enabled=()):
    rel, tree, fn = entry
    args = fn.args
    defaults = list(zip(reversed(args.posonlyargs + args.args), reversed(args.defaults)))
    defaults.extend(zip(args.kwonlyargs, args.kw_defaults))
    if any(a.arg in _switches(protocol) and a.arg not in enabled and
           isinstance(val, ast.Constant) and val.value is False for a, val in defaults):
        return
    # Decorator wrappers can delegate to an explicitly imported decorator.
    imports = src.cache[rel][1][1]
    origins = {_origin(c.func, imports) for c in _calls(fn)} - {None}
    for target in [entry] + [src.resolve(o) for o in sorted(origins)[:12]]:
        if not target or target[0] not in src.reads:
            continue
        path, mod, deco = target
        for method in _builders(mod, deco):
            for stmt in ast.walk(method):
                if not isinstance(stmt, ast.Assign) or len(stmt.targets) != 1:
                    continue
                dst = stmt.targets[0]
                if not ((isinstance(dst, ast.Attribute) and dst.attr == protocol) or
                        (isinstance(dst, ast.Subscript) and _text(dst.slice) == protocol)):
                    continue
                for call in _calls(stmt.value):
                    maker = _definition(mod, _ref(call.func))
                    if maker and src.covered(path, maker) and any(
                            _text(x) == protocol or (_text(x) or '').startswith('def ' + protocol + '(')
                            for x in ast.walk(maker)):
                        yield path, maker



def _same_key(src, rel, tree, expr, arg, key):
    """Accept direct flow and demonstrable no-op normalizations only."""
    if _ref(expr) == arg:
        return True
    if not (isinstance(expr, ast.Call) and len(expr.args) == 1 and not expr.keywords
            and _same_key(src, rel, tree, expr.args[0], arg, key)):
        return False
    defs = [n for n in _names(tree) if isinstance(n, ast.FunctionDef) and n.name == _ref(expr.func)]
    for fn in defs:
        if not src.covered(rel, fn) or not fn.args.args:
            return False
        param = fn.args.args[0].arg
        ret = _one(n.value for n in _names(fn) if isinstance(n, ast.Return))
        def conversion(x):
            return (isinstance(x, ast.Call) and _ref(x.func) in {param+'.encode',param+'.decode'}
                    and len(x.args) == 1 and (_text(x.args[0]) or '').lower() in {'ascii','utf-8'}
                    and key.isascii())
        writes = [n for n in _names(fn) if isinstance(n, ast.Name) and n.id == param
                  and isinstance(n.ctx, ast.Store)]
        if writes and (len(writes) != 1 or not any(isinstance(n, ast.Assign)
                and n.targets == writes and conversion(n.value) for n in _names(fn))):
            return False
        while isinstance(ret, ast.Call) and isinstance(ret.func, ast.Attribute) and ret.func.attr == 'replace':
            if len(ret.args) != 2 or not _text(ret.args[0]) or _text(ret.args[0]) in key:
                return False
            ret = ret.func.value
        if _ref(ret) == param or conversion(ret):
            continue
        # A case-insensitive catalog lookup must preserve this exact key.
        if not (isinstance(ret, ast.BoolOp) and isinstance(ret.op, ast.Or) and len(ret.values) == 2
                and _ref(ret.values[1]) == param and isinstance(ret.values[0], ast.Call)):
            return False
        get = ret.values[0]
        if not (_ref(get.func).endswith('.get') and len(get.args) == 1 and isinstance(get.args[0], ast.Call)):
            return False
        fold = _ref(get.args[0].func)
        if fold not in (param+'.lower', param+'.casefold', param+'.upper'):
            return False
        comp = _one(n.value for n in _names(fn) if isinstance(n, ast.Assign)
                    and _ref(n.targets[0]) == _ref(get.func.value))
        if isinstance(comp, ast.Call) and _ref(comp.func) == 'dict' and len(comp.args) == 1:
            comp = comp.args[0]
        if not isinstance(comp, (ast.GeneratorExp, ast.DictComp)) or len(comp.generators) != 1:
            return False
        gen = comp.generators[0]
        pair = [comp.key, comp.value] if isinstance(comp, ast.DictComp) else getattr(comp.elt,'elts',[])
        v = _ref(gen.target)
        if (gen.ifs or len(pair)!=2 or not isinstance(pair[0], ast.Call) or
                _ref(pair[0].func) != v+fold[len(param):] or _ref(pair[1]) != v):
            return False
        names = _one(n.value for n in tree.body if isinstance(n, ast.Assign)
                     and _ref(n.targets[0]) == _ref(gen.iter) and isinstance(n.value, (ast.List, ast.Tuple)))
        if not names or not src.covered(rel, names) or [_text(x) for x in names.elts
                                                       if (_text(x) or '').casefold() == key.casefold()] != [key]:
            return False
    return bool(defs)


def _open_path(call, reader, bindings):
    if _ref(call.func) != 'open' or not call.args or call.keywords or len(call.args) > 2:
        return
    if len(call.args) == 2 and _text(call.args[1]) not in ('r', 'rb', 'rt'):
        return
    expr = call.args[0]
    if isinstance(expr, ast.Call):
        return expr
    if not isinstance(expr, ast.Name):
        return
    paths = [n for n in bindings if _ref(n.targets[0]) == expr.id and n.lineno < call.lineno]
    paths.sort(key=lambda n: n.lineno)
    if len(paths) == 1:
        return paths[0].value
    # Prove the default arm of a package-directory override. An ambiguous
    # assignment, or an active override, cannot identify an on-disk resource.
    if len(paths) != 2:
        return
    for branch in reader.body:
        if not isinstance(branch, ast.If) or paths[0] not in branch.body or paths[1] not in branch.orelse:
            continue
        for n in bindings:
            c = n.value
            if not (isinstance(c, ast.Call) and _ref(c.func) in ('os.environ.get','os.getenv')
                    and len(c.args) in (1,2) and _text(c.args[0]) and _text(c.args[0]) not in os.environ):
                continue
            if len(c.args) == 2 and not (isinstance(c.args[1], ast.Constant) and c.args[1].value is None):
                continue
            if n.lineno < branch.lineno and ast.unparse(branch.test) == _ref(n.targets[0])+' is not None':
                return paths[1].value


def _resources(src, entry, key):
    rel, tree, fn = entry
    if not (src.covered(rel, fn) and fn.args.args and len(key) < 256 and '\\' not in key
            and all(part not in ('', '.', '..') for part in key.split('/'))):
        return
    counts, imports, _ = src.cache[rel][1]
    if counts['open'] or imports.get('os',(None,))[0] != 'os' or not key.isprintable():
        return
    arg = fn.args.args[0].arg
    if any(not _same_key(src, rel, tree, n.value, arg, key) for n in _names(fn)
           if isinstance(n, ast.Assign) and any(_ref(t) == arg for t in n.targets)):
        return
    # Restrict to a direct package file loader or a same-module helper.
    readers = [fn] + [_definition(tree, _ref(c.func)) for c in _calls(fn)
                      if len(c.args) == 1 and _ref(c.args[0]) == arg]
    for reader in readers:
        if not reader or not src.covered(rel, reader) or not reader.args.args:
            continue
        param = reader.args.args[0].arg
        local, _, _ = _bindings(reader, Path(rel))
        if local['open'] or local['os'] or local['__file__'] or (reader is not fn and local[param] != 1):
            continue
        calls = _calls(reader)
        if any(not c.args or not _text(c.args[0]) or _text(c.args[0]) in os.environ
               for c in calls if _ref(c.func) in {'os.environ.get','os.getenv'}):
            continue
        bindings = [n for n in _names(reader) if isinstance(n, ast.Assign) and len(n.targets) == 1]
        parts = {_ref(n.targets[0]) for n in bindings if ast.unparse(n.value) in
                 {f"{param}.split('/')", f"{param}.lstrip('/').split('/')"}}
        for c in calls:
            join = _open_path(c, reader, bindings)
            if not (isinstance(join, ast.Call) and _ref(join.func) == 'os.path.join'
                    and len(join.args) >= 2 and ast.unparse(join.args[0]) == 'os.path.dirname(__file__)'):
                continue
            last = join.args[-1]
            dirs = [_text(x) for x in join.args[1:-1]]
            if any(not d or '/' in d or d in ('.','..') for d in dirs):
                continue
            if _ref(last) == param or (isinstance(last, ast.Starred) and _ref(last.value) in parts):
                path = str(Path(rel).parent.joinpath(*dirs, key))
                data = _read(src.root, path, 4*2**20)
                if data is not None:
                    yield path, reader, _hash(data)



def _signature(use):
    return _hash(json.dumps(use, ensure_ascii=True).encode())


def _function_hash(fn):
    return _hash(ast.dump(fn).encode())


def observe(root, rel, expected, reads, previous):
    data = _read(root, rel)
    if not data or _hash(data) != expected:
        return previous
    src = _Sources(root, reads)
    uses = dict((_signature(u), u) for u in _uses(ast.parse(data), rel))
    # Do not renew existing memories merely because the caller was rewritten.
    records = {x['use']: x for x in previous if x['use'] in uses}
    for sig, use in list(uses.items())[:64]:
        if sig in records:
            continue
        entry = src.resolve(use[1])
        if not entry:
            continue
        if use[0] == 'method':
            found = _one(set(_generators(src, entry, use[2], use[4])))
            if found:
                path, fn = found
                records[sig] = dict(use=sig, path=path, qualname=fn.name, digest=_function_hash(fn))
        else:
            found = _one(set(_resources(src, entry, use[2])))
            if found:
                resource, reader, digest = found
                records[sig] = dict(use=sig, path=entry[0], qualname=reader.name,
                                    resource=resource, digest=digest)
    return list(records.values())


def _current(root, item):
    resource = item.get('resource')
    data = _read(root, resource or item['path'], 4*2**20)
    if resource:
        return _hash(data) if data is not None else None
    fn = data and _definition(ast.parse(data), item['qualname'])
    return _function_hash(fn) if fn else None


def stale(root, rel, projected, records):
    if not records or not isinstance(projected, str):
        return []
    root = Path(root).resolve()
    try:
        tree = ast.parse(projected)
    except (SyntaxError, ValueError, RecursionError):
        return []
    rows = changed_rows(root, rel, projected)
    uses = {_signature(u) for u in _uses(tree, rel, rows)}
    out = []
    for item in records:
        if item['use'] not in uses:
            continue
        resource = item.get('resource')
        digest = _current(root, item)
        if digest != item['digest']:
            out.append(dict(path=item['path'], qualname=item['qualname'],
                            details=['selected resource changed' if resource else 'generated method changed'],
                            implicit={**item, 'current': digest}))
    return out


if __name__ == '__main__':
    req = json.load(sys.stdin)
    if req.get('refresh'):
        root = Path(req['root']).resolve()
        print(json.dumps({e['use']: _current(root, e) for e in req['refresh']}))
        sys.exit(0)
    try:
        result = observe(Path(req['root']).resolve(), req['rel'], req['expected'],
                         req['reads'], req['previous'])
    except (OSError, SyntaxError, ValueError, RecursionError):
        result = req['previous']
    print(json.dumps(result))
