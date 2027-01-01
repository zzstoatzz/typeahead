"""Run on the isolated preview host as ta66web against the local index."""

import json
import secrets
import socketserver
import threading
from pathlib import Path
from urllib.request import urlopen


def search(limit, key=None, term="alex"):
    url = f"http://127.0.0.1:18880/search?q={term}&limit={limit}"
    if key:
        url += "&shadow_scope=" + key
    with urlopen(url, timeout=6) as response:
        return [actor["did"] for actor in json.load(response)["actors"]]


# Both strategies must rank inside the group, even when all of the
# first 40 global matches are excluded. Use synthetic nonmembers as padding.
global_hits = search(50)
target = global_hits[40]
for size in (0, 1, 1024, 1025, 100000):
    key = secrets.token_hex(16)
    path = Path("/var/lib/ta66web/scope") / key
    with path.open("x") as output:
        if size:
            print(target, file=output)
            for i in range(size - 1):
                print(f"did:example:{key}{i}", file=output)
    try:
        assert search(1, key) == ([target] if size else []), size
    finally:
        path.unlink()
assert search(1) == global_hits[:1]
# Broad prefixes with no matches previously exceeded the search deadline.
# Include synthetic DIDs so any fingerprint collisions must be rejected.
for size in (913, 1025, 19999):
    key = secrets.token_hex(16)
    path = Path("/var/lib/ta66web/scope") / key
    try:
        with path.open("x") as output:
            for i in range(size):
                print(f"did:example:{key}{i}", file=output)
        for term in ("as", "z"):
            assert search(8, key, term) == [], (size, term)
    finally:
        path.unlink()
print("Scope ranking passed")

# Ranking must continue when every preceding candidate
# fails membership. Expose only the 41st ranked DID through the live protocol.


class Membership(socketserver.StreamRequestHandler):
    def handle(self):
        batch = json.loads(self.rfile.readline())
        assert 0 < len(batch) <= 512
        self.wfile.write(bytes(actor == target for actor in batch))


key = secrets.token_hex(16)
path = Path("/var/lib/ta66web/scope") / key
with socketserver.UnixStreamServer(str(path), Membership) as server:
    try:
        path.chmod(0o660)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            assert search(1, key) == [target]
        finally:
            server.shutdown()
    finally:
        path.unlink()
print("Live membership passed")
