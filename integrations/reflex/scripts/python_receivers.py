"""Resolve explicit Python receivers from syntax only. Never import project code."""
import ast
from collections import Counter, defaultdict
from pathlib import Path


def _names(scope):
    """Local writes, including conditional rebindings, but not nested scopes."""
    todo = list(scope.body)
    if hasattr(scope, 'args'):
        todo.append(scope.args)
    while todo:
        n = todo.pop()
        yield n
        if not isinstance(n, (ast.ClassDef, ast.FunctionDef, ast.AsyncFunctionDef, ast.Lambda)):
            todo.extend(ast.iter_child_nodes(n))


def _bindings(scope, file):
    count = Counter()
    imports, assignments = {}, {}
    for n in _names(scope):
        if isinstance(n, ast.Name) and isinstance(n.ctx, (ast.Store, ast.Del)):
            count[n.id] += 1
        elif isinstance(n, ast.arg):
            count[n.arg] += 1
        elif isinstance(n, (ast.ClassDef, ast.FunctionDef, ast.AsyncFunctionDef, ast.ExceptHandler)):
            count[n.name] += 1
        elif isinstance(n, (ast.Global, ast.Nonlocal)):
            for name in n.names:
                count[name] += 2
        elif isinstance(n, (ast.MatchAs, ast.MatchStar, ast.MatchMapping)):
            count[getattr(n, 'name', None) or getattr(n, 'rest', None)] += 1
        elif isinstance(n, (ast.Import, ast.ImportFrom)):
            for a in n.names:
                count[a.asname or a.name.split('.')[0]] += 1
    for n in scope.body:
        if isinstance(n, ast.Import):
            for a in n.names:
                name = a.asname or a.name.split('.')[0]
                imports[name] = (a.name if a.asname else name, n.lineno)
        elif isinstance(n, ast.ImportFrom):
            prefix = []
            if n.level:
                if n.level >= len(file.parts):
                    continue
                prefix = list(file.parts[:-n.level])
            if n.module:
                prefix.append(n.module)
            for a in n.names:
                imports[a.asname or a.name] = ('.'.join([*prefix, a.name]), n.lineno)
        elif isinstance(n, (ast.Assign, ast.AnnAssign)):
            targets = n.targets if isinstance(n, ast.Assign) else [n.target]
            if len(targets) == 1 and isinstance(targets[0], ast.Name):
                assignments[targets[0].id] = n.value
    valid = lambda name: count[name] == 1 and '*' not in count
    return count, {k:v for k,v in imports.items() if valid(k)}, {k:v for k,v in assignments.items() if valid(k)}


def _deletion_anchors(source, deletions, diff):
    """Map affected old scopes to surviving lines, never to an adjacent scope."""
    from bisect import bisect_left

    try:
        tree = ast.parse(source)
    except (SyntaxError, ValueError, RecursionError):
        return

    # Old AST lines are one-based. A deletion [i, j) covers lines i+1..j.
    # Match blocks are sorted and disjoint, just like the deletion ranges.
    deleted_ends = [end for _, end in deletions]
    matches = diff.get_matching_blocks()
    match_ends = [m.a + m.size for m in matches]
    for node in ast.walk(tree):
        # The call resolver checks individual calls; protocol discovery also
        # checks enclosing functions and module-level expressions/assignments.
        if not isinstance(node, (ast.Call, ast.FunctionDef, ast.AsyncFunctionDef,
                                 ast.Assign, ast.AnnAssign, ast.Expr)):
            continue
        i = bisect_left(deleted_ends, node.lineno)
        if i == len(deletions) or deletions[i][0] >= node.end_lineno:
            continue
        # Only project a surviving header/call site. A common closing line
        # from a removed function can align with a different function.
        m = matches[bisect_left(match_ends, node.lineno)]
        start = node.lineno - 1
        if not m.size or start < m.a:
            continue
        target = m.b + start - m.a
        # The diff may split an identical tail across two adjacent nodes.
        # Do not mark the surviving node if all its original lines remain.
        if diff.a[start:node.end_lineno] != diff.b[target:target + node.end_lineno - start]:
            yield target + 1


def changed_rows(repo_root, rel_path, projected):
    """Locate edits in new text. Only the new syntax determines actual uses."""
    from difflib import SequenceMatcher

    root = Path(repo_root).resolve()
    path = root / rel_path
    try:
        if not path.is_relative_to(root) or path.resolve() != path:
            return set()
        source = path.read_text(encoding='utf8')
    except FileNotFoundError:
        return None  # a new file
    except (OSError, UnicodeError, RuntimeError):
        return set()
    diff = SequenceMatcher(None, source.splitlines(), projected.splitlines())
    rows, deletions = set(), []
    for op, i, j, start, end in diff.get_opcodes():
        if op == 'delete':
            deletions.append((i, j))
        elif op != 'equal':
            rows.update(range(start + 1, end + 1))
    if deletions:
        rows.update(_deletion_anchors(source, deletions, diff))
    return rows


def method_origins(repo_root, rel_path, source, symbols, rows=None):
    """Prove (file, Class.method) via a unique, unshadowed constructor binding."""
    root, file = Path(repo_root).resolve(), Path(rel_path)
    out = defaultdict(set)
    try:
        tree = ast.parse(source)
    except (SyntaxError, ValueError, RecursionError):
        return out
    modules = {}

    def definition(dotted):
        seen = set()
        while dotted and dotted not in seen and len(seen) < 12:
            seen.add(dotted)
            module, _, cls = dotted.rpartition('.')
            if not module or not all(part.isidentifier() for part in dotted.split('.')):
                break
            if module not in modules:
                base = root.joinpath(*module.split('.'))
                try:
                    paths = [p for p in (base.with_suffix('.py'), base/'__init__.py')
                             if p.resolve() == p and p.is_file()]
                    if len(paths) != 1 or paths[0].stat().st_size > 2_000_000:
                        break
                    path = paths[0].relative_to(root)
                    unit = ast.parse(paths[0].read_bytes())
                    count, imports, _ = _bindings(unit, path)
                    classes = {n.name for n in unit.body if isinstance(n, ast.ClassDef)
                               and count[n.name] == 1 and '*' not in count}
                    modules[module] = (path.as_posix(), classes, imports)
                except (ValueError, OSError, SyntaxError, RuntimeError):
                    break
            path, classes, imports = modules[module]
            if cls in classes:
                return path, cls
            dotted = imports.get(cls, (None,))[0]
        return None

    def walk(scope, globals_):
        count, local, assignments = _bindings(scope, file)
        imports = {k:v for k,v in globals_.items() if k not in count and '*' not in count}
        imports.update(local)

        def resolve(expr, line):
            # Only direct assignments dominating the use, including simple aliases.
            while isinstance(expr, ast.Name) and expr.id in assignments:
                expr = assignments[expr.id]
                if expr is None or expr.lineno >= line:
                    return None
                line = expr.lineno
            if isinstance(expr, ast.Call):
                expr = expr.func
            attrs = []
            while isinstance(expr, ast.Attribute):
                attrs.append(expr.attr)
                expr = expr.value
            if not isinstance(expr, ast.Name) or expr.id not in imports:
                return None
            name, start = imports[expr.id]
            if start >= line:
                return None
            return definition('.'.join([name, *reversed(attrs)]))

        for n in _names(scope):
            if isinstance(n, ast.Call) and isinstance(n.func, ast.Attribute) and n.func.attr in symbols:
                if rows is not None and rows.isdisjoint(range(n.lineno, n.end_lineno + 1)):
                    continue
                owner = resolve(n.func.value, n.lineno)
                if owner:
                    out[n.func.attr].add((owner[0], owner[1]+'.'+n.func.attr))
            elif isinstance(n, (ast.FunctionDef, ast.AsyncFunctionDef)):
                walk(n, imports)
            elif isinstance(n, ast.ClassDef):
                for child in n.body:
                    if isinstance(child, (ast.FunctionDef, ast.AsyncFunctionDef)):
                        walk(child, imports)
    walk(tree, {})
    return out
