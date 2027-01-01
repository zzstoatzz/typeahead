"""Transfer one read-only D1 snapshot to the preview via a private pipe."""

import argparse
import json
import re
import sqlite3
import subprocess
import sys
import time
from pathlib import Path
from urllib.request import urlopen

ROOT = Path("/var/lib/ta66web")
# One statement so a policy change can't separate its revision from its rows.
# The routine comparison excludes operator notes.
SNAPSHOT = """
SELECT unixepoch() AS sampled,
 (SELECT value FROM control_meta WHERE name='generation') AS generation,
 (SELECT value FROM control_meta WHERE name='policy_revision') AS revision,
 (SELECT json_group_array(json_array(did,action)) FROM mod_overrides) AS actors,
 (SELECT json_group_array(domain) FROM blocked_domains) AS domains,
 (SELECT json_group_array(json_array(seq,did,requested_at)) FROM index_requests
   WHERE requested_at >= unixepoch()-604800) AS requests
"""


def export(sql=SNAPSHOT):
    if sys.stdout.isatty():
        raise SystemExit("Pipe directly to the isolated host over SSH")
    config = Path(__file__).resolve().parents[2] / "cloudflare.config.ts"
    db_id = re.search(
        r'export const CONTROL_DB_ID = "([a-f0-9-]{36})"', config.read_text()
    )[1]
    result = subprocess.run(
        ["cf", "d1", "query", db_id, "--sql", sql],
        stdout=subprocess.PIPE,
        check=True,
        timeout=30,
    )
    (batch,) = json.loads(result.stdout)
    if batch["success"] is not True:
        raise SystemExit("D1 snapshot failed")
    (row,) = batch["results"]
    print(json.dumps(row))


def require(ok, message):
    if not ok:
        raise ValueError(message)


def reconcile(db, seed, row, apply=False):
    now = int(time.time())
    require(-5 <= now - row["sampled"] <= 60, "Expired or future snapshot")
    source = {item["name"]: item["value"] for item in seed[0]}
    require(row["generation"] == source["generation"], "Source generation changed")
    require(row["revision"] >= source["policy_revision"], "Source revision regressed")
    actors = sorted(json.loads(row["actors"]))
    domains = sorted(json.loads(row["domains"]))
    requests = sorted(json.loads(row["requests"]))
    require(len(requests) <= 500, "Request backlog needs a paged import")
    for seq, did, stamp in requests:
        require(
            type(seq) is int
            and seq > 0
            and type(stamp) is int
            and row["sampled"] - 604800 <= stamp <= row["sampled"] + 5
            and re.fullmatch(r"did:[a-z]+:[^\s]{1,2048}", did),
            "Invalid request",
        )
    with db:
        db.execute("BEGIN IMMEDIATE" if apply else "BEGIN")
        meta = dict(db.execute("SELECT name,value FROM control_meta"))
        require(meta["generation"] != row["generation"], "Refuse shared generation")
        local = [
            list(r)
            for r in db.execute("SELECT did,action FROM mod_overrides ORDER BY did")
        ]
        blocked = [
            r[0]
            for r in db.execute("SELECT domain FROM blocked_domains ORDER BY domain")
        ]
        require(
            actors == local and domains == blocked,
            "Moderation drift: compare local admin edits before importing",
        )
        # Never translate D1 positions into SQLite positions. A later local
        # refresh already covers earlier requests for the same identity.
        latest = {}
        for seq, did, stamp in requests:
            latest[did] = max(stamp, latest.get(did, 0))
        pending = [
            (did, stamp)
            for did, stamp in latest.items()
            if not db.execute(
                "SELECT 1 FROM index_requests WHERE did=? AND requested_at>=? LIMIT 1",
                (did, stamp),
            ).fetchone()
        ]
        if apply:
            db.executemany(
                "INSERT INTO index_requests(did,requested_at) VALUES(?,?)", pending
            )
        end = db.execute("SELECT coalesce(max(seq),0) FROM index_requests").fetchone()[
            0
        ]
        return {
            "policy_equal": True,
            "overrides": len(actors),
            "domains": len(domains),
            "source_revision": row["revision"],
            "preview_revision": meta["policy_revision"],
            "preview_generation": meta["generation"],
            "retained": len(requests),
            "distinct": len(latest),
            "pending": len(pending),
            "inserted": len(pending) if apply else 0,
            "local_high_water": end,
        }


def adopted(db, report, control):
    # The HTTP poll happened after the comparison transaction. If a writer
    # advanced either position, require another comparison at the new cut.
    generation, revision, end = db.execute("""
        SELECT (SELECT value FROM control_meta WHERE name='generation'),
               (SELECT value FROM control_meta WHERE name='policy_revision'),
               (SELECT coalesce(max(seq),0) FROM index_requests)
    """).fetchone()
    queue = control["index_requests"]
    policy = control["policy"]
    return (
        control["state"] == "on"
        and control["generation"] == generation == report["preview_generation"]
        and end == report["local_high_water"]
        and policy["revision"] == revision == report["preview_revision"]
        and queue["sequence"] >= report["local_high_water"]
        and all(-5 <= time.time() - r["checked_at"] <= 60 for r in (queue, policy))
    )


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--export", action="store_true")
    mode.add_argument("--apply", action="store_true")
    args = parser.parse_args()
    if args.export:
        export()
    else:
        seed = json.loads((ROOT / "initial.used").read_text())
        db = sqlite3.connect(
            (ROOT / "control.db").as_uri() + ("?mode=rw" if args.apply else "?mode=ro"),
            uri=True,
        )
        report = reconcile(db, seed, json.load(sys.stdin), args.apply)
        with urlopen("http://127.0.0.1:18882/health", timeout=5) as response:
            report["adopted"] = adopted(db, report, json.load(response)["control"])
        print(json.dumps(report))
        if report["pending"] and not args.apply:
            sys.exit(2)
        if not report["adopted"] and not args.apply:
            sys.exit(3)
