"""Bounded Python use edges. Never import or execute workspace code.

At confirmed write time bind a caller to a verified protocol implementation,
imported function or dictionary, generator, or loader and its selected file. Persist no source text.
"""
from __future__ import annotations

import ast
import hashlib
import json
import os
import stat
import sys
from importlib.machinery import EXTENSION_SUFFIXES
from pathlib import Path

from python_receivers import _bindings, _names, changed_rows


_PROTOCOLS = {ast.Eq: '__eq__', ast.NotEq: '__ne__', ast.Lt: '__lt__',
              ast.LtE: '__le__', ast.Gt: '__gt__', ast.GtE: '__ge__'}
_BLOCKED_PARTS = {'..', '.tmf', '.git', '.venv', 'node_modules'}


def _hash(data):
    return hashlib.sha256(data).hexdigest()


def _blob(data):
    return hashlib.sha1(b'blob %d\0' % len(data) + data).hexdigest()


def _one(seq):
    it = iter(seq)
    first = next(it, None)
    return first if next(it, None) is None else None


def _read(root, rel, limit=2**20):
    p = Path(rel)
    if p.is_absolute() or set(p.parts) & _BLOCKED_PARTS:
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


def _uses(tree, rel, rows=None, *, direct=False, script=False):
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
    yield from _protocol_uses(tree, rel, rows, counts, imports, direct, script)


# Syntax patterns, not runtime dispatch: no descriptor evaluation, imports or
# speculation about a factory's return type. Unknown cases remain uncovered.
_BUILTINS = {'str': '__str__', 'len': '__len__', 'iter': '__iter__',
             'list': '__iter__', 'tuple': '__iter__', 'sorted': '__iter__'}


def _operation(n, global_names, local):
    if (isinstance(n, ast.Call) and isinstance(n.func, ast.Name)
            and n.func.id in _BUILTINS and len(n.args) == 1 and not n.keywords
            and not global_names[n.func.id] and not local[n.func.id]):
        return n.args[0], _BUILTINS[n.func.id]
    if isinstance(n, ast.Subscript) and isinstance(n.ctx, ast.Load):
        return n.value, '__getitem__'
    if isinstance(n, ast.BinOp) and isinstance(n.op, ast.Add):
        return n.left, '__add__'
    if (isinstance(n, ast.Compare) and len(n.ops) == 1
            and isinstance(n.ops[0], (ast.In, ast.NotIn))):
        return n.comparators[0], '__contains__'
    if isinstance(n, ast.For) or (isinstance(n, ast.comprehension) and not n.is_async):
        return n.iter, '__iter__'


_SOURCE_USES = ('protocol', 'imported', 'mapping')


def _mapping_imports(scope):
    # These are candidates only. _bindings and _origin still establish an
    # unshadowed import before the use, and the resolver checks the definition.
    return {a.asname or a.name for n in scope.body if isinstance(n, ast.ImportFrom)
            and n.module for a in n.names if a.name.isupper()}


def _mapping_read(node):
    if isinstance(node, ast.Subscript) and isinstance(node.ctx, ast.Load):
        return node.value
    if (isinstance(node, ast.Call) and isinstance(node.func, ast.Attribute)
            and node.func.attr == 'get'):
        return node.func.value


def _simple_imports(scope):
    # _bindings still decides whether the name is unique and unshadowed.
    return {a.asname or a.name: (n.end_lineno, n.end_col_offset) for n in scope.body
            if (isinstance(n, ast.Import) or isinstance(n, ast.ImportFrom)
                and not n.level and n.module and n.module.isidentifier())
            for a in n.names if a.name.isidentifier()}


def _script_writes(scope, aliases, helpers, helper_writes, local=None):
    """First visible replacement of each module attribute, including direct local helpers."""
    sites = {}

    def note(key, node):
        pos = node.lineno, node.col_offset
        sites[key] = min(sites.get(key, pos), pos)

    for node, name, attr in _write_sites(scope):
        if name in aliases:
            note((aliases[name][0], attr), node)
    if helpers:
        for node in _names(scope):
            if (isinstance(node, ast.Call) and isinstance(node.func, ast.Name)
                    and node.func.id in helpers and not (local and local[node.func.id])):
                for key in helper_writes(helpers[node.func.id]):
                    note(key, node)
    return sites


def _script_call(expr, scope, simple, module_writes, local_writes, local_import):
    receiver, _, attr = _ref(expr).partition('.')
    if receiver not in scope:
        return
    end = simple.get(receiver)
    # An import and a call may be separated by a semicolon on the same line.
    if not end or end >= (expr.lineno, expr.col_offset):
        return
    origin = (scope[receiver][0] + '.' + attr).rstrip('.')
    if origin.count('.') != 1:
        return
    module, _, name = origin.partition('.')
    for key in ((module, name), (module, None)):
        if attr:
            # Attribute access looks up the function at call time. A module's
            # unrelated __new__ is not a replacement of that function.
            if key in local_writes or key in module_writes:
                return
        elif local_import:
            if key in module_writes or (key in local_writes and local_writes[key] < end):
                return
        elif key in module_writes and module_writes[key] < end:
            return
    # A from-import binds the object then, not when it is later called.
    return 'imported', origin, True


def _protocol_uses(tree, rel, rows, counts, imports, direct, script):
    """Scan changed functions and direct local calls, not every name in the module."""
    if '*' in counts:
        return
    kinds = (ast.FunctionDef, ast.AsyncFunctionDef)
    functions = {n.name: n for n in tree.body if isinstance(n, kinds)
                 and counts[n.name] == 1 and not n.decorator_list}
    todo = [fn for fn in functions.values() if rows is None or
            not rows.isdisjoint(range(fn.lineno, fn.end_lineno + 1))]
    # Module-level calls have no enclosing FunctionDef. Resolve only plain
    # expression/assignment statements, never descend into a nested scope.
    if direct:
        todo.append(tree)
    visited, calls = set(), {}
    module_writes = _attribute_writes(tree)
    module_maps = _mapping_imports(tree) if direct else set()
    module_simple = _simple_imports(tree) if script else {}
    helper_cache = {}

    def helper_writes(fn):
        if fn not in helper_cache:
            bound, aliases, _ = _bindings(fn, Path(rel))
            names = {k: v for k, v in imports.items() if not bound[k]}
            names.update(aliases)
            helper_cache[fn] = {(names[name][0], attr)
                                for name, attr in _attribute_writes(fn) if name in names}
        return helper_cache[fn]

    module_import_writes = _script_writes(tree, imports, functions, helper_writes) if script else {}
    for fn in todo:
        if fn in visited:
            continue
        visited.add(fn)
        local, aliases, assignments = _bindings(fn, Path(rel))
        if '*' in local:
            continue
        scope = {k: v for k, v in imports.items() if not local[k]}
        scope.update(aliases)
        mappings = module_maps
        if direct and fn is not tree:
            mappings = (module_maps - local.keys()) | _mapping_imports(fn)
        local_writes = _attribute_writes(fn)
        local_simple = _simple_imports(fn) if script and fn is not tree else module_simple
        local_import_writes = {}
        if script and fn is not tree:
            local_import_writes = _script_writes(fn, scope, functions, helper_writes, local)
        body = fn
        if fn is tree:
            statements = [n for n in tree.body if isinstance(n, (ast.Assign, ast.AnnAssign, ast.Expr))
                          and (rows is None or not rows.isdisjoint(range(n.lineno, n.end_lineno + 1)))]
            body = ast.Module(body=statements, type_ignores=[])
        for node in _names(body):
            if (isinstance(node, ast.Call) and isinstance(node.func, ast.Name)
                    and not local[node.func.id] and node.func.id in functions):
                todo.append(functions[node.func.id])
            if mappings:
                obj = _mapping_read(node)
                if isinstance(obj, ast.Name) and obj.id in mappings:
                    origin = _origin(obj, scope)
                    if origin:
                        yield 'mapping', origin
            if direct and isinstance(node, ast.Call):
                declared = _origin(node.func, scope)
                receiver = _ref(node.func).partition('.')[0] if script else None
                local_import = fn is not tree and receiver in aliases
                simple = local_simple if local_import else module_simple
                if script and receiver in simple and (not declared or declared.count('.') == 1):
                    imported = _script_call(node.func, scope, simple, module_import_writes,
                                            local_import_writes, local_import)
                    if imported:
                        yield imported
                elif declared:
                    yield 'imported', declared
            operation = _operation(node, counts, local)
            if not operation:
                continue
            obj, name = operation
            line = obj.lineno
            # Follow only single, unconditional assignments before this use.
            while isinstance(obj, ast.Name) and obj.id in assignments:
                obj = assignments[obj.id]
                if obj is None or obj.lineno >= line:
                    obj = None
                    break
                line = obj.lineno
            if not isinstance(obj, ast.Call):
                continue
            origin = _origin(obj.func, scope)
            if not origin or any(isinstance(a, ast.Starred) for a in obj.args):
                continue
            if any(k.arg is None for k in obj.keywords):
                continue
            ref = _ref(obj.func)
            if _replaced(local_writes, ref, name) or _replaced(module_writes, ref, name):
                continue
            # Call shapes distinguish optional factory branches, not memories.
            shapes = calls.setdefault((origin, name), set())
            shapes.add((len(obj.args), tuple(sorted(k.arg for k in obj.keywords))))
    for (origin, name), shapes in calls.items():
        yield 'protocol', origin, name, shapes


def _write_sites(scope):
    for node in _names(scope):
        if isinstance(node, ast.Attribute) and not isinstance(node.ctx, ast.Load):
            yield node, _ref(node.value), node.attr
        if (isinstance(node, ast.Call) and _ref(node.func) in ('setattr', 'delattr')
                and len(node.args) >= 2):
            yield node, _ref(node.args[0]), _text(node.args[1])


def _attribute_writes(scope):
    return {(name, attr) for _, name, attr in _write_sites(scope)}


def _replaced(writes, name, method):
    return any((name, attr) in writes for attr in (None, method, '__new__'))


def _allocates_instance(cls, names, file, shapes):
    """Reject factory-style __new__. This is not general type inference."""
    new = _definition(cls, '__new__')
    if not new or new.decorator_list:
        return False
    args = new.args.posonlyargs + new.args.args
    local, _, _ = _bindings(new, Path(file))
    if not args or local[args[0].arg] != 1:
        return False

    def direct(ret):
        call = ret.value
        if not (isinstance(call, ast.Call) and isinstance(call.func, ast.Attribute)
                and call.func.attr == '__new__' and call.args and _ref(call.args[0]) == args[0].arg):
            return False
        owner = call.func.value
        if isinstance(owner, ast.Name):
            return owner.id == 'object' and not names['object'] and not local['object']
        return (isinstance(owner, ast.Call) and _ref(owner.func) == 'super'
                and not owner.args and not owner.keywords and not names['super'] and not local['super'])

    returns = [n for n in _names(new) if isinstance(n, ast.Return)]
    if returns and all(direct(n) for n in returns):
        return True
    # A common factory chooses a different class only for a supplied option.
    # Follow one literal 'if option is None' arm, and only for an omitted
    # parameter with an explicit None default. Never evaluate caller values.
    body = list(new.body)
    if body and isinstance(body[0], ast.Expr) and _text(body[0].value) is not None:
        body = body[1:]
    if not body or not isinstance(body[0], ast.If):
        return False
    branch = body[0]
    cond = branch.test
    if not (isinstance(cond, ast.Compare) and len(cond.ops) == 1
            and isinstance(cond.left, ast.Name) and isinstance(cond.ops[0], ast.Is)
            and isinstance(cond.comparators[0], ast.Constant) and cond.comparators[0].value is None
            and len(branch.body) == 1 and isinstance(branch.body[0], ast.Return)
            and direct(branch.body[0])):
        return False
    defaults = dict(zip([arg.arg for arg in reversed(args)], reversed(new.args.defaults)))
    option = cond.left.id
    return (isinstance(defaults.get(option), ast.Constant) and defaults[option].value is None
            and any(option not in keys and option not in [a.arg for a in args[:arity + 1]]
                    for arity, keys in shapes))


def _protocol_target(src, origin, name, shapes):
    """Direct local class or an explicit single base; no MRO guesses."""
    try:
        return _find_method(src, src.resolve(origin, ast.ClassDef), name, shapes)
    except (OSError, SyntaxError, ValueError, RecursionError, RuntimeError):
        # An unrelated, unread module may be mid-edit. It must not erase
        # observations for other verified modules or manufacture a collision.
        return None


def _find_method(src, item, name, shapes):
    for _ in range(6):
        if not item:
            return
        rel, tree, cls = item
        if cls.decorator_list or cls.keywords:
            return
        names, imports, _ = src.cache[rel][1]
        if rel not in src.writes:
            src.writes[rel] = _attribute_writes(tree)
        if _replaced(src.writes[rel], cls.name, name):
            return
        members, _, _ = _bindings(cls, Path(rel))
        if members['__new__'] and (members['__new__'] != 1 or not
                _allocates_instance(cls, names, rel, shapes)):
            return
        if members[name]:
            method = _definition(cls, name)
            if members[name] == 1 and method and not method.decorator_list:
                return rel, cls.name + '.' + name, method
            return
        if len(cls.bases) != 1:
            return
        base = cls.bases[0]
        imported = _origin(base, imports)
        if imported:
            item = src.resolve(imported, ast.ClassDef)
        elif isinstance(base, ast.Name) and names[base.id] == 1:
            parent = _definition(tree, base.id, ast.ClassDef)
            if not parent or parent.lineno >= cls.lineno:
                return
            item = rel, tree, parent
        else:
            return


def _definition(tree, name, kind=ast.FunctionDef):
    return _one(n for n in tree.body if isinstance(n, kind) and n.name == name)


def _mapping_name(node):
    if (isinstance(node, ast.Assign) and len(node.targets) == 1
            and isinstance(node.targets[0], ast.Name) and isinstance(node.value, ast.Dict)):
        return node.targets[0].id


def _mapping_definition(tree, counts, name):
    if counts[name] == 1 and '*' not in counts:
        return _one(n for n in tree.body if _mapping_name(n) == name)


_CANDIDATE_LIMIT = 64
_MODULE_LIMIT = 16


def _script_directory(root, rel, entry):
    # Do not normalize an input into a different path or follow a symlink to enable it.
    if not (isinstance(entry, str) and entry == rel and '/' in entry
            and entry.endswith('.py') and entry.isprintable() and '\\' not in entry
            and not set(entry.split('/')) & (_BLOCKED_PARTS | {'', '.'})):
        return None
    path = Path(root) / entry
    try:
        if path.resolve() == path and path.parent.is_dir() and (not path.exists() or path.is_file()):
            return path.parent.relative_to(root).as_posix()
    except (OSError, ValueError, RuntimeError):
        pass
    return None


def _unchecked(report, reason, name):
    """Bound diagnostics independently of the scan. Never report a collision here."""
    if report is None:
        return
    report[reason] = report.get(reason, 0) + 1
    examples = report.setdefault('examples', [])
    if len(examples) < 3 and name not in examples:
        examples.append(name[:120])


class ReaderBlobs:
    """Lazy view of complete, paired reads; never treat discovery as a read."""

    def __init__(self, state_root, reader, omit):
        self.directory = Path(state_root) / 'script-observed' / reader
        self.omit = omit
        self.cache = {}

    def __contains__(self, rel):
        return self.get(rel) is not None

    def get(self, rel):
        if rel == self.omit:
            return None
        if rel not in self.cache:
            key = hashlib.sha256(rel.encode('utf-8')).hexdigest()
            record = self.directory / key
            try:
                if record.is_symlink() or not record.is_file():
                    return None
                if record.stat().st_size != 40:
                    raise ValueError('Invalid Python observation')
                digest = record.read_text(encoding='ascii')
                if any(c not in '0123456789abcdef' for c in digest) or len(digest) != 40:
                    raise ValueError('Invalid Python observation')
            except FileNotFoundError:
                return None
            self.cache[rel] = digest
        return self.cache[rel]


def reader_blobs(state_root, reader, omit):
    if not isinstance(reader, str) or len(reader) != 64 or any(c not in '0123456789abcdef' for c in reader):
        return None
    reads = ReaderBlobs(state_root, reader, omit)
    if reads.directory.is_dir() and reads.directory.resolve() == reads.directory:
        return reads
    return None


def _witness_path(use, reads, src):
    # A lexical hint for scheduling only. Resolve imports, aliases, coverage
    # and digests using the usual checks even if a path looks familiar.
    module = use[1].rpartition('.')[0].replace('.', '/')
    for path in (module + '.py', module + '/__init__.py', src.sibling_hint(use)):
        if path and path in reads:
            return path


def _read_first(items, reads, src):
    # Stable order for ties; keep generated/resource uses in the first tier.
    def priority(pair):
        use = pair[1]
        return use[0] in _SOURCE_USES and not _witness_path(use, reads, src)
    return sorted(items, key=priority)


def _discovery_order(src, uses, protocols):
    items = list(uses.items())
    if not protocols or not src.reads:
        return items
    ordered = _read_first(items, src.reads, src)
    if len(ordered) <= _CANDIDATE_LIMIT:
        return ordered

    # A page can cover just one definition among many imports of the
    # same module. Prefer that location, sharing the bounded resolver's AST.
    # Hints do not authorize binding an ambiguous name or an unread range.
    indexes = {}

    def rank(pair):
        use = pair[1]
        if use[0] not in _SOURCE_USES:
            return 0
        rel = _witness_path(use, src.reads, src)
        if not rel:
            return 2
        if rel not in indexes:
            if rel not in src.attempted and len(src.attempted) >= _MODULE_LIMIT:
                return 1
            try:
                sibling = src.sibling_hint(use)
                entry = src.module(rel) if rel != sibling or src.script_module(sibling) else None
            except (OSError, SyntaxError, ValueError, RecursionError, RuntimeError):
                entry = None
            indexes[rel] = {}
            if entry:
                for node in entry[0].body:
                    if isinstance(node, (ast.ClassDef, ast.FunctionDef)):
                        indexes[rel][node.name] = node
                    elif name := _mapping_name(node):
                        indexes[rel][name] = node
        node = indexes[rel].get(use[1].rpartition('.')[2])
        if use[0] == 'protocol' and isinstance(node, ast.ClassDef):
            node = _definition(node, use[2])
        kind = ast.Assign if use[0] == 'mapping' else ast.FunctionDef
        return 0 if isinstance(node, kind) and src.covered(rel, node) else 1

    return sorted(ordered, key=rank)


class _Sources:
    """Resolve explicit local re-exports. Only covered definitions can be anchors."""
    def __init__(self, root, reads, coverage=None, script_dir=None):
        self.coverage = coverage
        self.skipped, self.attempted = set(), set()
        self.root, self.reads, self.cache = root, reads, {}
        self.writes, self.data = {}, {}
        self.script_dir, self.script_paths = script_dir, {}

    def sibling_hint(self, use):
        if self.script_dir and use[0] == 'imported' and len(use) == 3 and use[2]:
            module, _, _ = use[1].partition('.')
            return f'{self.script_dir}/{module}.py'

    def script_module(self, rel):
        # True = unique regular sibling; False = uncertain; None = absent.
        if rel not in self.script_paths:
            self.script_paths[rel] = choice = self._script_module(rel)
            if choice is False:
                _unchecked(self.coverage, 'script_imports', rel)
        return self.script_paths[rel]

    def _script_module(self, rel):
        def mode(path):
            try:
                return (Path(self.root) / path).lstat().st_mode
            except FileNotFoundError:
                return 0

        # Probe fixed names, not sys.path or the repository contents.
        base = rel[:-3]
        module = base.rsplit('/', 1)[1]
        other = ('', '.pyc', *EXTENSION_SUFFIXES)
        try:
            if any(mode(base + suffix) for suffix in other):
                return False
            found = mode(rel)
            if not found:
                return None
            if (not stat.S_ISREG(found) or module in sys.stdlib_module_names
                    or any(mode(module + suffix) for suffix in ('.py', *other))):
                return False
            return True
        except OSError:
            return False

    def module(self, rel):
        if rel not in self.cache:
            # A failed load consumes its slot for this scan, not forever.
            if rel in self.attempted:
                return
            if len(self.attempted) >= _MODULE_LIMIT:
                if self.coverage is not None and rel not in self.skipped:
                    self.skipped.add(rel)
                    _unchecked(self.coverage, 'modules', rel)
                return
            self.attempted.add(rel)
            data = _read(self.root, rel)
            if not data:
                return
            tree = ast.parse(data)
            # Same bounded snapshot as the syntax and Read witness. Never persisted.
            self.data[rel] = data
            self.cache[rel] = (tree, _bindings(tree, Path(rel)), _hash(data))
        return self.cache.get(rel)

    def covered(self, rel, node):
        seen = self.reads.get(rel)
        return seen and self.cache[rel][2] == seen['sha'] and any(
            lo <= node.lineno and node.end_lineno <= hi for lo, hi in seen['pages'])

    def resolve(self, origin, kind=ast.FunctionDef):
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
            if kind is ast.Assign:
                # No re-exports, constructors, nested bindings or guessed paths.
                assignment = _mapping_definition(tree, counts, name)
                return (rel, tree, assignment) if assignment else None
            if counts[name] != 1 or (kind is ast.ClassDef and '*' in counts):
                return
            if name not in imports:
                fn = _definition(tree, name, kind)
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
    if use[0] == 'protocol':
        use = use[:3]  # never persist argument details, only origin and protocol
    elif use[0] == 'imported':
        use = use[:2]  # script lookup eligibility is not part of the edge identity
    return _hash(json.dumps(use, ensure_ascii=True).encode())


def _use_map(tree, rel, rows=None, *, direct, script):
    uses = {}
    for use in _uses(tree, rel, rows, direct=direct, script=script):
        sig = _signature(use)
        # Retain a proven simple import over another spelling of the same origin.
        if sig not in uses or use[0] != 'imported' or len(use) == 3 and use[2]:
            uses[sig] = use
    return uses


def _function_hash(fn):
    return _hash(ast.dump(fn).encode())


def _span_hash(data, node):
    # Use full physical lines, NOT ast.get_source_segment: the latter drops
    # trailing comments. No semantic or whitespace filter. No line-number salt.
    lines = data.splitlines(keepends=True)
    return _hash(b"".join(lines[node.lineno - 1:node.end_lineno]))


def _bound_target(src, use):
    if use[0] == 'protocol':
        return _protocol_target(src, *use[1:])
    try:
        if use[0] == 'mapping':
            entry = src.resolve(use[1], ast.Assign)
            if entry:
                rel, _, node = entry
                return rel, '<dict>.' + _mapping_name(node), node
            return
        sibling = src.sibling_hint(use)
        choice = src.script_module(sibling) if sibling else None
        if choice is False:
            return None
        if choice:
            item = src.module(sibling)
            if not item:
                return None
            tree, (counts, _, _), _ = item
            name = use[1].rpartition('.')[2]
            fn = _definition(tree, name) if counts[name] == 1 else None
            entry = (sibling, tree, fn) if fn else None
        else:
            entry = src.resolve(use[1])
        if entry:
            rel, tree, fn = entry
            if not fn.decorator_list and '*' not in src.cache[rel][1][0]:
                return rel, fn.name, fn
    except (OSError, SyntaxError, ValueError, RecursionError, RuntimeError):
        return None


def observe(root, rel, expected, reads, previous, *, protocols=True, basis=None, coverage=None,
            script_entry=None):
    """The OpenClaw adapter requests source-v1. Untagged structural
    observations retain their historical digest format, never reinterpreted.
    """
    # When discovery is off, an existing source-v1 direct call must still
    # participate in the signature set or a successful retry drops its basis.
    source = basis == 'source-v1' and (protocols or any(
        item.get('basis') == 'source-v1' for item in previous))
    data = _read(root, rel)
    if not data or _hash(data) != expected:
        return previous
    src = _Sources(root, reads, coverage, _script_directory(root, rel, script_entry))
    uses = _use_map(ast.parse(data), rel, direct=source, script=bool(src.script_dir))
    # Do not renew existing memories merely because the caller was rewritten.
    records = {x['use']: x for x in previous if x['use'] in uses}
    ordered = _discovery_order(src, uses, protocols)
    for sig, use in ordered[_CANDIDATE_LIMIT:]:
        if sig not in records and (protocols or use[0] not in _SOURCE_USES):
            _unchecked(coverage, 'candidates', use[1])
    for sig, use in ordered[:_CANDIDATE_LIMIT]:
        if use[0] in _SOURCE_USES:
            if not protocols:
                continue
            target = _bound_target(src, use)
            if not target:
                continue
            path, name, method = target
            prior = records.get(sig)
            if prior and (prior['path'], prior['qualname']) == (path, name):
                continue
            records.pop(sig, None)
            if src.covered(path, method):
                if source:
                    records[sig] = dict(use=sig, path=path, qualname=name, basis=basis,
                                        digest=_span_hash(src.data[path], method))
                else:
                    records[sig] = dict(use=sig, path=path, qualname=name, digest=_function_hash(method))
            continue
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
    tree = data and ast.parse(data)
    owner, _, name = item['qualname'].rpartition('.')
    if tree and owner == '<dict>' and item.get('basis') == 'source-v1':
        counts, _, _ = _bindings(tree, Path(item['path']))
        node = _mapping_definition(tree, counts, name)
        return _span_hash(data, node) if node else None
    if tree and owner:
        tree = _definition(tree, owner, ast.ClassDef)
    fn = tree and _definition(tree, name)
    if fn and item.get('basis') == 'source-v1':
        return _span_hash(data, fn)
    return _function_hash(fn) if fn else None


def stale(root, rel, projected, records, *, read_blobs=None, coverage=None, script_entry=None):
    if not (records or read_blobs) or not isinstance(projected, str):
        return []
    root = Path(root).resolve()
    try:
        tree = ast.parse(projected)
    except (SyntaxError, ValueError, RecursionError):
        return []
    rows = changed_rows(root, rel, projected)
    direct = bool(read_blobs) or any(x.get('basis') == 'source-v1' for x in records)
    src = _Sources(root, {}, coverage, _script_directory(root, rel, script_entry))
    uses = _use_map(tree, rel, rows, direct=direct, script=bool(src.script_dir))
    out = []
    known = set()
    for item in records:
        if item['use'] not in uses:
            continue
        resource = item.get('resource')
        use = uses[item['use']]
        if use[0] in _SOURCE_USES:
            # A different receiver is not evidence about the old declaration.
            target = _bound_target(src, use)
            if not target or target[:2] != (item['path'], item['qualname']):
                continue
            # A signature for a former target must not suppress a read of
            # the current target. Only this exact path + definition qualifies.
            known.add(item['use'])
            if item.get('basis') == 'source-v1':
                digest = _span_hash(src.data[item['path']], target[2])
                reason = 'observed source text changed'
            else:
                digest = _function_hash(target[2])
                reason = 'Python protocol implementation changed'
        else:
            digest = _current(root, item)
            reason = 'selected resource changed' if resource else 'generated method changed'
        if digest != item['digest']:
            hit = dict(path=item['path'], qualname=item['qualname'], details=[reason],
                       implicit={**item, 'current': digest})
            if use[0] == 'mapping':
                # This anchor and the compared digest must name the same bytes.
                node = target[2]
                hit.update(mapping_blob=_blob(src.data[item['path']]),
                           line_start=node.lineno, line_end=node.end_lineno)
            out.append(hit)
    if read_blobs:
        # A first submission has no confirmed per-caller edge yet. Resolve the
        # draft locally, but never count resolution itself as a verified read.
        # Existing observations take priority over a more recent file read.
        checked = set()
        for sig, use in _read_first(uses.items(), read_blobs, src):
            if sig in known or use[0] not in _SOURCE_USES:
                continue
            target = _bound_target(src, use)
            if not target:
                continue
            path = target[0]
            before = read_blobs.get(path)
            if not before or path in checked:
                continue
            checked.add(path)
            data = src.data[path]
            current = _blob(data)
            if before != current:
                # A whole-file digest cannot identify which lines changed.
                hit = dict(path=path, qualname=None, stored_blob=before,
                           details=['previously read Python file changed'])
                if use[0] == 'mapping':
                    hit['mapping_blob'] = current
                out.append(hit)
    return out


def _target_hint(req):
    """Optional diagnostic only. All indexed functions must match the old blob."""
    from claim_selection import select_file_claims
    sys.path.insert(0, str(Path(__file__).resolve().parents[3]))
    from tmf.extract import extract_functions
    from tmf.store import Store

    rel = req['rel']
    data = _read(Path(req['root']), rel)
    if not data or hashlib.sha1(b'blob %d\0' % len(data) + data).hexdigest() != req['now']:
        return {}
    store = Store(Path(req['state']).parent)
    old = {}
    if not (store.root / 'index' / 'claims.sqlite3').is_file():
        return {}
    try:
        claims = select_file_claims(store.claims_for_path(rel), rel)
    finally:
        store.index.close()
    for claim in claims:
        binding = claim.bindings[0]
        if (claim.body.get('source_provenance', {}).get('trust') != 'source_rederived'
                or binding.file_blob != req['before'] or not binding.fn_hash
                or not binding.qualname or binding.qualname in old):
            return {}
        old[binding.qualname] = binding.fn_hash
    if not old:
        return {}
    nodes = extract_functions(rel, data.decode('utf-8'))
    if len(nodes) != len(old) or {n.qualname for n in nodes} != old.keys():
        return {}
    for node in nodes:
        if node.fn_hash != old[node.qualname]:
            return {'changed': node.qualname[:120], 'start': node.line_start, 'end': node.line_end}
    return {'unchanged': True}


if __name__ == '__main__':
    req = json.load(sys.stdin)
    if req.get('target_hint'):
        print(json.dumps(_target_hint(req)))
        sys.exit(0)
    if req.get('refresh'):
        root = Path(req['root']).resolve()
        print(json.dumps({e['use']: _current(root, e) for e in req['refresh']}))
        sys.exit(0)
    try:
        coverage = {}
        result = observe(Path(req['root']).resolve(), req['rel'], req['expected'],
                         req['reads'], req['previous'], protocols=req.get('protocols', True),
                         basis=req.get('basis'), coverage=coverage, script_entry=req.get('python_script_entry'))
    except (OSError, SyntaxError, ValueError, RecursionError):
        result = req['previous']
    print(json.dumps({'edges': result, 'unchecked': coverage} if req.get('report_limits') else result))
