"""Bounded local impact analysis for wk-run. Never load repository code during planning."""
import ast
import hashlib
import json
import os
from pathlib import Path
import re
import stat
import subprocess
import sys
import time
from collections import defaultdict, deque

ROOT = Path.cwd()
HERE = Path(__file__).resolve().parent
JS = {'.js', '.mjs', '.cjs', '.ts', '.mts', '.cts'}
RUNNERS = {('node', '--test'): 'node', ('pytest',): 'pytest',
           ('python3', '-m', 'pytest'): 'pytest', ('python', '-m', 'pytest'): 'pytest'}
LIMIT = 12000
CONTRACT = '.wk-impact.json'


class Broad(Exception):
    """A complete selection cannot be justified. Preserve the original command."""


def require(condition, why):
    if not condition:
        raise Broad(why)


def stopped():
    return any(os.path.lexists(p) for p in (Path.home()/'.wk/KILL',
               Path(os.environ.get('WK_HOME') or Path.home()/'.wk')/'KILL', ROOT/'.wk/KILL'))


def git(*args, empty_ok=False):
    cmd = ['/usr/bin/git' if Path('/usr/bin/git').exists() else 'git', '--no-optional-locks',
           '-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null',
           '-c', 'core.untrackedCache=false', *args]
    p = subprocess.run(cmd, capture_output=True, timeout=2,
                       env=dict(PATH='/usr/bin:/bin', GIT_CONFIG_NOSYSTEM='1',
                                GIT_CONFIG_GLOBAL=os.devnull, GIT_TERMINAL_PROMPT='0',
                                GIT_NO_LAZY_FETCH='1'))
    require(p.returncode == 0 or (empty_ok and p.returncode == 1), 'Git inventory unavailable')
    require(len(p.stdout) < 2_000_000, 'Git inventory too large')
    return p.stdout.decode('utf8')


def safe_name(name):
    return (isinstance(name, str) and len(name) <= 300
            and re.fullmatch(r'[a-zA-Z0-9_.@+-][a-zA-Z0-9_./@+ -]*', name)
            and not name.startswith('-') and all(p not in ('', '..', '.') for p in name.split('/')))


def project_root():
    return (ROOT.parent != ROOT and ROOT not in (Path.home(), Path('/Volumes'))
            and ROOT.parent != Path('/Volumes') and (ROOT/'.git').exists()
            and not (ROOT/'.git').is_symlink())


def stamp_for(files):
    sig = hashlib.sha256()
    checked = set()
    for name in sorted(files):
        parent = os.path.dirname(name)
        if parent not in checked:
            require(os.path.realpath(parent or '.') == os.path.join(str(ROOT), parent).rstrip('/'),
                    'linked directory')
            checked.add(parent)
        s = os.lstat(name)
        require(stat.S_ISREG(s.st_mode), 'link or submodule')
        sig.update(repr((name, s.st_ino, s.st_mode, s.st_size, s.st_mtime_ns, s.st_ctime_ns)).encode())
    return sig.digest()


def inventory():
    require(project_root(), 'run at the Git project root')
    require(not git('config', '--get-regexp', r'^(filter\.|core\.sparsecheckout|core\.worktree)',
                    empty_ok=True), 'custom Git worktree or filters')
    require(git('rev-parse', '--show-toplevel').strip() == str(ROOT), 'uncertain Git root')
    listed = git('ls-files', '-vz', '--cached', '--others', '--exclude-standard').split('\0')
    require(len(listed) <= LIMIT, 'inventory limit')
    files = set()
    for item in listed:
        if not item or item[2:].startswith('.wk/'):
            continue
        name = item[2:]
        require(item[:2] in ('H ', '? ') and safe_name(name), 'ambiguous path, index or sparse checkout')
        files.add(name)
    snapshot = stamp_for(files)
    rows = git('status', '--porcelain=v1', '--no-renames', '--untracked-files=all',
               '--ignore-submodules=all', '-z')
    changed = set()
    for row in rows.split('\0'):
        if not row or row[3:].startswith('.wk/'):
            continue
        require(row[:2] in (' M', 'M ', 'MM', '??', 'A ', 'AM') and row[3:] in files,
                'deletion, rename or conflict')
        changed.add(row[3:])
    return files, changed, (snapshot, hashlib.sha256(rows.encode()).digest())


def is_test(name, runner):
    p = Path(name)
    if runner == 'pytest':
        return p.suffix == '.py' and (p.name.startswith('test_') or p.stem.endswith('_test'))
    return p.suffix in JS and ('test' in p.parts[:-1] or p.stem == 'test'
                               or p.stem.startswith('test-') or p.stem.endswith(('.test', '-test', '_test')))


def tests_in(files, runner):
    # Git alone cannot see ignored tests. Refuse to narrow in the presence of
    # unaccounted test files, package hooks, links, or custom collection rules.
    count = 0
    def failure(_):
        raise Broad('unreadable directory')
    for folder, dirs, names in os.walk('.', onerror=failure):
        count += len(names) + len(dirs)
        require(count <= LIMIT * 2, 'discovery limit')
        dirs[:] = [d for d in dirs if d not in ('.git', '.wk', 'node_modules', '__pycache__', '.pytest_cache')]
        require(not any((Path(folder)/d).is_symlink() for d in dirs), 'symlinked directory')
        for n in names:
            rel = str(Path(folder)/n)
            if is_test(rel, runner):
                require(rel in files, 'ignored tests')
            if runner == 'pytest' and n in ('conftest.py', 'pytest.ini', '.pytest.ini', 'pytest.toml',
                                            '.pytest.toml', 'tox.ini', 'setup.cfg'):
                raise Broad('custom pytest collection or fixtures')
            if runner == 'pytest' and n == 'pyproject.toml':
                require(rel in files and Path(rel).stat().st_size < 100000 and
                        'pytest' not in Path(rel).read_text().lower(), 'custom pytest settings')
    tests = {f for f in files if is_test(f, runner)}
    require(len(tests) > 1, 'fewer than two test files')
    return tests


def contract(files):
    if not os.path.lexists(CONTRACT):
        return {}, set()
    require(CONTRACT in files and Path(CONTRACT).stat().st_size <= 65536, 'untracked or large contract')
    data = json.loads(Path(CONTRACT).read_text())
    require(isinstance(data, dict) and set(data) <= {'depends', 'always'}, 'invalid contract')
    deps, always = data.get('depends', {}), data.get('always', [])
    require(isinstance(deps, dict) and isinstance(always, list) and set(always) <= files, 'invalid contract')
    require(all(is_test(t, 'node') or is_test(t, 'pytest') for t in always), 'unknown mandatory test')
    for caller, inputs in deps.items():
        require(caller in files and isinstance(inputs, list) and set(inputs) <= files, 'missing declared dependency')
    return deps, set(always)


def py_inputs(name, source, files):
    """Collect imports with Python's own AST, including package initializers."""
    try:
        tree = ast.parse(source)
    except (SyntaxError, ValueError):
        return None
    deps = set()
    for n in ast.walk(tree):
        if isinstance(n, ast.Name) and n.id in ('open', 'exec', 'eval', '__import__', 'globals', 'getattr'):
            return None
        if not isinstance(n, (ast.Import, ast.ImportFrom)):
            continue
        if isinstance(n, ast.ImportFrom):
            base = (n.module or '').split('.') if n.module else []
            if n.level:
                parent = Path(name).parts[:-1]
                if n.level > len(parent):
                    return None
                base = list(parent[:len(parent)+1-n.level]) + base
            imports = [base] + [base + [x.name] for x in n.names]
        else:
            imports = [x.name.split('.') for x in n.names]
        for index, parts in enumerate(imports):
            if not parts or parts[0] in ('os', 'pathlib', 'sys', 'subprocess', 'importlib', 'runpy',
                                          'pkgutil', 'inspect', 'ctypes', 'io', 'glob', 'shutil'):
                return None
            hits = set()
            for root in ('', 'src/', str(Path(name).parent) + '/'):
                prefix = root + '/'.join(parts)
                hits.update({prefix + '.py', prefix + '/__init__.py'} & files)
                for i in range(1, len(parts)):
                    deps.update({root + '/'.join(parts[:i]) + '/__init__.py'} & files)
            if not hits and (not index or isinstance(n, ast.Import)) and parts[0] not in (
                    'pytest', 'unittest', 'typing', 'collections', 'math', 're', 'json', 'functools',
                    'dataclasses', 'enum', 'datetime', 'itertools', 'decimal', '__future__', 'abc', 'random'):
                return None
            deps.update(hits)
    return deps


def js_inputs(sources, files):
    # One parser process for the project. Suppress user preload flags while parsing.
    raw = json.dumps([dict(source=s, ts=Path(n).suffix.endswith('ts')) for n, s in sources.items()])
    env = {k: v for k, v in os.environ.items() if k in ('PATH', 'SYSTEMROOT')}
    p = subprocess.run(['node', '--no-warnings', '--experimental-vm-modules', str(HERE/'wk-js-deps.mjs')],
                       env=env, input=raw, text=True, capture_output=True, timeout=4, check=True)
    results = json.loads(p.stdout)
    require(len(results) == len(sources), 'incomplete parser result')
    for name, specs in zip(sources, results):
        if specs is None:
            yield name, None
            continue
        deps = set()
        for spec in specs:
            rel = os.path.normpath(os.path.join(os.path.dirname(name), spec))
            matches = {rel, *(rel + x for x in JS), *(rel + '/index' + x for x in JS)} & files
            if len(matches) != 1 or '%' in spec or '?' in spec or '#' in spec:
                deps = None
                break
            deps.update(matches)
        yield name, deps


def closure(edges, seeds):
    found = set(seeds)
    queue = deque(found)
    while queue:
        for child in edges.get(queue.popleft(), ()):
            if child not in found:
                queue.append(child)
                found.add(child)
    return found


def select(runner):
    options = os.getenv('NODE_OPTIONS', '').strip()
    guard = '--require "' + str(HERE/'wk-chrome-guard.cjs') + '"'
    # The macOS desktop guard is part of our runner and remains loaded for tests.
    require(not os.getenv('CI') and not os.getenv('PYTEST_ADDOPTS') and not os.getenv('PYTEST_PLUGINS')
            and options in ('', guard),
            'CI or custom runner options')
    files, changed, stamp = inventory()
    require(changed, 'no local delta')
    require(not any(Path(f).name in ('conftest.py', 'setup.py', '__init__.py', 'sitecustomize.py',
                                     'usercustomize.py', CONTRACT, 'package.json', 'pyproject.toml',
                                     'tsconfig.json', 'jsconfig.json', 'package-lock.json') or '.config.' in f for f in changed),
            'shared configuration changed')
    declared, always = contract(files)
    extensions = JS if runner == 'node' else {'.py'}
    extra = {v for group in declared.values() for v in group}
    require(all(Path(f).suffix in extensions or f in extra for f in changed), 'unmapped inputs or configuration')
    tests = tests_in(files, runner)
    sources = {}
    total = 0
    for name in sorted(files):
        if Path(name).suffix not in extensions:
            continue
        require(not set(Path(name).parts).intersection({'keys', '.ssh', '.aws', '.codex', '.claude', '.gemini'})
                and not Path(name).name.startswith('.env'), 'private input')
        size = os.lstat(name).st_size
        total += size
        require(total <= 12_000_000 and size <= 512000 and len(sources) < 2000, 'source budget')
        with os.fdopen(os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), encoding='utf8') as f:
            require(stat.S_ISREG(os.fstat(f.fileno()).st_mode), 'unexpected source file')
            sources[name] = f.read(512001)
    parsed = (js_inputs(sources, files) if runner == 'node' else
              ((n, py_inputs(n, s, files)) for n, s in sources.items()))
    edges = defaultdict(set)
    opaque = set()
    for caller, inputs in parsed:
        if inputs is None:
            opaque.add(caller)
        else:
            edges[caller].update(inputs)
    for caller, inputs in declared.items():
        edges[caller].update(inputs)
    require(changed <= closure(edges, tests), 'change without a known test')
    callers = defaultdict(set)
    for caller, deps in edges.items():
        for dep in deps:
            callers[dep].add(caller)
    affected = closure(callers, changed)
    uncertain = closure(callers, opaque)
    selected = sorted(tests & (affected | uncertain | always))
    require(selected and len(selected) < len(tests), 'all tests potentially affected')
    require(stamp_for(files) == stamp[0], 'inputs changed during planning')
    summary = (f'focused {len(selected)}/{len(tests)} test files, {len(changed)} changes, '
               f'{len(affected - changed)} dependents, {len(uncertain & tests)} uncertain kept')
    return selected, stamp, summary, sorted(affected - changed - tests)


def main(args):
    preview = args[0] == '--plan'
    command = args[1:]
    runner = RUNNERS.get(tuple(command))
    if not runner:
        print('Expected node --test, pytest or python3 -m pytest with no additional options. '
              'Use ordinary wk-run for any explicit suite.')
        return 64
    if stopped():
        print('Watchkeeper paused')
        return 77
    if not project_root():
        print('WK_IMPACT run at a Git project root. No tests started.')
        return 64
    start = time.monotonic()
    selected = []
    try:
        selected, stamp, summary, callers = select(runner)
    except Broad as exc:
        summary = 'full command, ' + str(exc)
    except (OSError, ValueError, TypeError, subprocess.SubprocessError, RecursionError):
        summary = 'full command, incomplete inventory or parsing'
    print(f'WK_IMPACT {summary} ({round((time.monotonic()-start)*1000)} ms)', flush=True)
    if preview:
        if selected:
            for label, items in [('dependents', callers), ('tests', selected)]:
                if items:
                    print(label, json.dumps(items[:8])[:600], '…' if len(items) > 8 else '')
        return 0
    if stopped():
        return 77
    rc = subprocess.call(command + selected, env={**os.environ, 'PYTHONDONTWRITEBYTECODE':'1'}
                         if runner == 'pytest' and selected else None)
    if rc == 0 and selected:
        try:
            if inventory()[2] != stamp or stopped():
                raise Broad('stale')
        except (Broad, OSError, ValueError, subprocess.SubprocessError):
            print('WK_IMPACT inputs changed while testing. Rerun before claiming success.')
            return 75
    return rc if rc >= 0 else 128 - rc


if __name__ == '__main__':
    sys.exit(main(sys.argv[1:]))
