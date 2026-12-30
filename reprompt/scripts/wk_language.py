"""Local programming language advice. Only inspect fixed marker names, never project code."""
import json
import os
from pathlib import Path
import re
import sys

EXT = {
    'TypeScript': 'ts tsx mts cts', 'JavaScript': 'js jsx mjs cjs',
    'Python': 'py pyi', 'Swift': 'swift', 'Kotlin': 'kt kts', 'Java': 'java',
    'Go': 'go', 'Rust': 'rs', 'C++': 'cpp cxx cc hpp', 'C': 'c', 'C#': 'cs',
    'Ruby': 'rb', 'PHP': 'php', 'Dart': 'dart', 'SQL': 'sql', 'Shell': 'sh bash zsh',
    'CSS': 'css scss', 'HTML': 'html htm', 'Blood': 'blood'
}
BY_EXT = {e: lang for lang, exts in EXT.items() for e in exts.split()}
MARKERS = {
    'TypeScript': ('tsconfig.json',), 'JavaScript': ('package.json',),
    'Python': ('pyproject.toml', 'setup.py', 'requirements.txt', 'pytest.ini'),
    'Go': ('go.mod',), 'Rust': ('Cargo.toml',), 'Swift': ('Package.swift',),
    'Kotlin': ('build.gradle.kts',), 'Java': ('pom.xml',), 'Dart': ('pubspec.yaml',),
    'Ruby': ('Gemfile',), 'PHP': ('composer.json',), 'Blood': ('package.blood',)
}
DEFAULTS = {'web': 'TypeScript', 'automation': 'Python', 'data': 'Python',
            'ios': 'Swift', 'android': 'Kotlin', 'service': 'Go', 'systems': 'Rust'}
KINDS = {
    'ios': r'ios|iphone|ipad|swiftui|macos',
    'android': r'android|jetpack compose',
    'web': r'website|web app|frontend|front.end|dashboard|react|browser extension|cloudflare worker',
    'automation': r'script|automation|automate|scraper',
    'data': r'data analysis|csv|machine learning|data pipeline',
    'service': r'backend|microservice|api server|http service',
    'systems': r'systems programming|low.latency|native engine|memory.safe|performance.critical'
}


def language(task, root):
    """Explicit owner selection > concrete file > nearest stack > new work default."""
    kind = task.get('kind', 'existing')
    explicit = task.get('language')
    target = task.get('target', '')
    if (kind not in ('existing', *DEFAULTS) or (explicit is not None and explicit not in EXT)
            or not isinstance(target, str) or len(target) > 300 or Path(target).is_absolute()
            or '..' in Path(target).parts or re.search(r'[\x00-\x1f\\]', target)):
        raise ValueError('invalid language inputs')
    if explicit:
        return dict(language=explicit, basis='requested')
    suffix = Path(target).suffix.lower().lstrip('.')
    if suffix in BY_EXT:
        return dict(language=BY_EXT[suffix], basis='target')
    root = Path(root).resolve()
    if root not in (Path.home(), Path('/Volumes')) and root.parent != root and root.parent != Path('/Volumes'):
        folder = root
        for part in Path(target).parts:
            candidate = folder/part
            if candidate.is_symlink() or not candidate.is_dir():
                break
            folder = candidate
        while True:
            stack = {name for name, files in MARKERS.items()
                     if any((folder/f).is_file() and not (folder/f).is_symlink() for f in files)}
            if 'TypeScript' in stack:
                stack.discard('JavaScript')
            if len(stack) == 1:
                return dict(language=stack.pop(), basis='project')
            if stack:
                preferred = DEFAULTS.get(kind)
                if kind == 'web' and 'JavaScript' in stack:
                    preferred = 'JavaScript'
                if preferred in stack:
                    return dict(language=preferred, basis='project')
                return dict(language=None, basis='mixed project, resolve target')
            if folder == root:
                break
            folder = folder.parent
    return dict(language=DEFAULTS.get(kind), basis='new work only' if kind in DEFAULTS else 'resolve target')


def advice(text, cwd=None):
    # Guidance only. No original prompt, source, or path goes in the result.
    if (len(text) > 4000 or re.match(r'(?i)^\s*(?:/|:raw\b|(?:rp-)?raw:|rp:|\[re-prompt)', text)
            or os.getenv('WK_SUBAGENT_ACTIVE') or os.getenv('REPROMPT_INTERNAL_CALL')):
        return ''
    safe = re.sub(r'(?ms)^>.*?$|\x60{3}.*?\x60{3}|"[^"\n]*"|“[^”]*”', ' ', text).lower()
    if not re.search(r'\b(build|create|add|implement|refactor|fix|debug|change|write|patch|develop|make|test|code|update|automate)\b', safe):
        return ''
    exts = {BY_EXT[s] for s in re.findall(r'[\w/-]+\.([a-z]+)\b', safe) if s in BY_EXT}
    kinds = [k for k, pat in KINDS.items() if re.search(r'\b(?:' + pat + r')\b', safe)]
    if not (exts or kinds or re.search(r'\b(code|tests?|unit tests?|regression|function|module|refactor|compiler|bug|codebase)\b', safe)):
        return ''
    if re.match(r'\s*(?:what|how|why|explain|discuss|compare|review|translate|summarize)\b', safe):
        return ''
    kind = kinds[0] if len(kinds) == 1 else 'existing'
    pick = language({'kind': kind}, cwd or os.getcwd())
    choice = pick['language']
    if exts:
        choice = next(iter(exts)) if len(exts) == 1 else None
    # Free text is ambiguous. Never override a stated choice, exclusion or correction.
    mentions = any(re.search(r'(?<!\w)' + re.escape(k.lower()) + r'(?!\w)', safe.replace('go ahead', ''))
                   for k in list(EXT) + ['golang', 'js', 'ts', 'py'])
    prefix = ''
    if choice and not mentions and not re.search(r"\b(?:avoid|without|except|never|no|not|instead|don't)\b", safe):
        scope = 'new work only' if not exts and pick['basis'] == 'new work only' else 'check target stack'
        prefix = f'Consider {choice} ({scope}). '
    if choice and choice not in ('Python', 'JavaScript', 'TypeScript') and not mentions:
        return prefix + 'Use the project’s native incremental checks. Keep required suites.'
    wrapper = 'wk-run'
    if (Path.home()/'.wk/codex-runtime/current/bin/wk-run').is_file():
        wrapper = 'the absolute path to ~/.wk/codex-runtime/current/bin/wk-run'
    return prefix + f'For local checks at the Git root use {wrapper} --affected with node --test or python3 -m pytest when applicable. Keep required suites.'


if __name__ == '__main__':
    try:
        rows = json.load(sys.stdin)
        if not isinstance(rows, list) or len(rows) > 150:
            raise ValueError()
        print(json.dumps([language(t, Path.cwd()) for t in rows]))
    except (ValueError, TypeError, AttributeError, OSError):
        sys.exit('Invalid task language inputs')
