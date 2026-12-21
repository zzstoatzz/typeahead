"""Searches run on threads that, once started, last as long as the process,
and there are never more than the search admission and the admin routes can
use."""
import concurrent.futures
import json
import os
import secrets
import subprocess
import sys
import tempfile
import time
from pathlib import Path

import smoke

ROOT = Path(__file__).resolve().parents[1]
BIN = Path(os.environ.get('TA_BINARY', str(ROOT / 'target/release/typeahead-tantivy')))
smoke.BIN = BIN

CLIENTS = 8
# --concurrency's default, and main.rs's ADMIN_BLOCKING_THREADS
BLOCKING_THREADS = 4 + 4


def threads(pid):
    """How many threads the process has."""
    if sys.platform == 'darwin':
        listed = subprocess.run(['ps', '-M', '-p', str(pid)], capture_output=True, text=True, check=True)
        return len(listed.stdout.splitlines()) - 1
    return len(os.listdir(f'/proc/{pid}/task'))


def searches(base, count):
    queries = ['Shared', 'Shared Name', 'shared', 'Sha'] * (count // 4)
    with concurrent.futures.ThreadPoolExecutor(CLIENTS) as pool:
        for answer, _ in pool.map(lambda q: smoke.query(base, q, limit=25), queries):
            assert len(answer) == 25, answer


def main():
    with tempfile.TemporaryDirectory(prefix='tantivy-search-threads-') as temporary:
        root = Path(temporary)
        data, seed, secret = root / 'data', root / 'seed.jsonl', secrets.token_urlsafe(32)
        smoke.write_seed(seed, [smoke.actor(n, f'shared{n}.test', 'Shared Name', n) for n in range(1, 301)])
        imported = subprocess.run(
            [str(BIN), 'import', '--data', str(data), '--input', str(seed), '--allow-partial', 'true'],
            capture_output=True, text=True, timeout=30)
        assert imported.returncode == 0, imported.stderr
        with (root / 'server.log').open('w') as log:
            child, base, _ = smoke.start(data, log, secret)
            try:
                idle = threads(child.pid)
                seen = idle
                for pause in [0, 0, 12, 0]:
                    # 12 s is longer than tokio's default ten seconds of idle
                    # before a blocking thread ends
                    time.sleep(pause)
                    assert threads(child.pid) == seen, ('threads ended while idle', seen, threads(child.pid))
                    searches(base, 400)
                    now = threads(child.pid)
                    assert seen <= now <= idle + BLOCKING_THREADS, (idle, seen, now)
                    seen = now
            finally:
                smoke.stop(child)
    print(json.dumps({'checks': ['search_threads_last_and_are_bounded'], 'idle_threads': idle, 'threads': seen}))


if __name__ == '__main__':
    main()
