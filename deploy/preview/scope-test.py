"""Run on the isolated preview host as ta66web against the local index."""

import json
import secrets
from pathlib import Path
from urllib.request import urlopen


def search(limit, key=None):
    url = f"http://127.0.0.1:18880/search?q=alex&limit={limit}"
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
print("Scope ranking passed")
