"""Read-only checks after deploying the preview. Run with uv run --no-project."""
import json
from pathlib import Path
from urllib.request import Request, urlopen
from urllib.error import HTTPError

origin = json.loads(Path(__file__).with_name("site.json").read_text())["origin"]
def get(path, expected=200):
    request = Request(origin + path, headers={"User-Agent":"TypeaheadPreviewSmoke/1.0", "X-Client":"typeahead-ops"})
    try:
        response = urlopen(request, timeout=10)
    except HTTPError as exc:
        response = exc
    assert response.status == expected, (path, response.status)
    return response.read()

operations = json.loads(get("/health/operations"))
assert operations["ok"] is True and set(operations) == {"ok", "checked_at"}
health = json.loads(get("/health/freshness"))
assert health["ok"] and health["policy_match"]
assert origin.encode() in get("/sitemap.xml")
for path in ["/docs", "/llms.txt"]:
    page = get(path)
    assert all(key in page for key in (b"followingOf", b"followersOf", b"uncached", origin.encode()))
    assert b"edge-cached" not in page
assert b"Marco" in get("/architecture")
assert get("/wrapped/") == get("/wrapped")
assert get("/wrapped/og.png").startswith(b"\x89PNG")
identity = json.loads(Path(__file__).with_name("site.json").read_text())["identity"]
if origin == "https://" + identity["host"]:
    assert get("/.well-known/atproto-did").decode() == identity["did"]
else:
    get("/.well-known/atproto-did", 404)
search = "/xrpc/tech.waow.typeahead.searchActors?q=alex&limit=5"
a = json.loads(get(search))
assert a["actors"]
assert a == json.loads(get("/xrpc/app.bsky.actor.searchActorsTypeahead?term=alex&limit=5"))
for key in ("followingOf", "followersOf"):
    scope = "&" + key + "=zzstoatzz.io"
    assert b'href="/stats"' in get("/?q=alex" + scope)
    scoped = json.loads(get(search + scope))
    assert 0 < len(scoped["actors"]) <= 5 and scoped != a
assert b"local traffic only" in get("/stats")
assert get("/source-icon?d=homepage").startswith(b"\x89PNG")
get("/source-icon?d=unknown.invalid", 404)
get(search + "&followersOf=a&followingOf=b", 400)
get(search + "&shadow_scope=test", 400)
get("/admin/mod-overrides", 404)
get("/admin/cursor", 404)
get("/slot/control/policy", 404)
print("Preview smoke passed")
