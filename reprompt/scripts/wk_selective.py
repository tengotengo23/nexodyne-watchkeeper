"""Local context selection. No model, network, transcript or delegation."""
import hashlib
import json
import os
from pathlib import Path
import re
import time

HOME = Path(os.environ.get('WK_HOME') or Path.home()/'.wk')
STATE = HOME/'runtime'/'selective'


def enabled():
    try:
        f = HOME/'selective.json'
        if not os.path.lexists(f):
            return True
        return not f.is_symlink() and f.stat().st_size < 1024 and json.loads(f.read_bytes()).get('enabled') is True
    except (OSError, ValueError, AttributeError):
        return False


def key(*items):
    return hashlib.sha256(json.dumps(items, ensure_ascii=False, separators=(',', ':')).encode()).hexdigest()


def novel(client, session, parts, section='note'):
    """Cache only instruction digests. Expire after inactivity or a context reset."""
    try:
        import fcntl
    except ImportError:
        return list(filter(None, parts))
    parts = list(dict.fromkeys(p for p in parts if p))
    if not session or not parts:
        return parts
    now = int(time.time())
    folder = STATE/'hints'
    try:
        folder.mkdir(mode=0o700, parents=True, exist_ok=True)
        f = folder/key(client, session, section)
        with os.fdopen(os.open(f, os.O_CREAT|os.O_RDWR|os.O_NOFOLLOW|os.O_NONBLOCK, 0o600), 'r+') as out:
            fcntl.flock(out, fcntl.LOCK_EX)
            old = out.read(8192)
            try:
                seen = json.loads(old) if old else {}
                seen = {k:v for k,v in seen.items() if 0 <= now-v < 3600}
            except (TypeError, ValueError, AttributeError):
                seen = {}
            new = [p for p in parts if key(p) not in seen]
            seen.update({key(p):now for p in new})
            out.seek(0)
            json.dump(dict(list(seen.items())[-64:]), out)
            out.truncate()
            return new
    except OSError:
        return parts


def hint(client, session, text, in_window=False, studio=True, cwd=None):
    """Only local, de-duplicated coding advice. Honor an existing opt-out."""
    try:
        if (not enabled() or any(os.path.lexists(f) for f in
                (HOME/'KILL', Path.home()/'.wk/KILL', Path(cwd or os.getcwd())/'.wk/KILL'))):
            return ''
        if __package__:
            from .wk_language import advice
        else:
            from wk_language import advice
        from prompt_prefix import is_machine_turn, is_loop_text, looks_pasted, parse_rewrite
        if is_machine_turn(text) or is_loop_text(text) or looks_pasted(text) or parse_rewrite(text):
            return ''
        return ' '.join(novel(client, session, [advice(text, cwd)], 'coding'))
    except (ImportError, OSError, ValueError, RuntimeError, TypeError):
        return ''
