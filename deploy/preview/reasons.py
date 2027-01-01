"""Fill empty moderation reasons only during a private operator handoff."""

import argparse
import json
import sqlite3
import sys
import time

from reconcile import ROOT, export, require

PRIVATE = """
SELECT unixepoch() AS sampled,
 (SELECT value FROM control_meta WHERE name='generation') AS generation,
 (SELECT value FROM control_meta WHERE name='policy_revision') AS revision,
 (SELECT json_group_array(json_array(did,action,updated_at,reason)) FROM mod_overrides) AS actors,
 (SELECT json_group_array(json_array(domain,updated_at,reason)) FROM blocked_domains) AS domains
"""
# This projection never selects the reason column.
FIXTURE = PRIVATE.replace(",reason)", ",'synthetic rehearsal')")


def transfer(db, seed, row, apply=False):
    source = {item["name"]: item["value"] for item in seed[0]}
    require(-5 <= time.time() - row["sampled"] <= 60, "Expired or future snapshot")
    require(row["generation"] == source["generation"], "Wrong source generation")
    require(row["revision"] >= source["policy_revision"], "Regressed policy")
    with db:
        db.execute("BEGIN IMMEDIATE" if apply else "BEGIN")
        local = db.execute(PRIVATE).fetchone()
        require(local[1] != row["generation"], "Shared generation")
        changes = 0
        for field, table, key, raw in (
            ("actors", "mod_overrides", "did", local[3]),
            ("domains", "blocked_domains", "domain", local[4]),
        ):
            src = sorted(json.loads(row[field]))
            dest = sorted(json.loads(raw))
            require(len(src) == len(dest), "Policy count differs")
            for incoming, current in zip(src, dest):
                require(incoming[:-1] == current[:-1], "Rule or edit time differs")
                note = incoming[-1]
                require(isinstance(note, str), "Invalid reason")
                if note == current[-1]:
                    continue
                require(current[-1] == "", "Local reason differs")
                changes += 1
                if apply:
                    result = db.execute(
                        f"UPDATE {table} SET reason=? WHERE {key}=? AND reason=''",
                        (note, current[0]),
                    )
                    require(result.rowcount == 1, "Concurrent change")
        if changes and apply:
            db.execute(
                "UPDATE control_meta SET value=value+? WHERE name='policy_revision'",
                (changes,),
            )
        return {"missing": changes, "filled": changes if apply else 0}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("--export-private", action="store_true")
    mode.add_argument("--check", action="store_true")
    mode.add_argument("--fill-empty", action="store_true")
    args = parser.parse_args()
    if args.export_private:
        export(PRIVATE)
    else:
        seed = json.loads((ROOT / "initial.used").read_text())
        db = sqlite3.connect(
            (ROOT / "control.db").as_uri()
            + ("?mode=rw" if args.fill_empty else "?mode=ro"),
            uri=True,
        )
        report = transfer(db, seed, json.load(sys.stdin), args.fill_empty)
        print(json.dumps(report))
        if report["missing"] and args.check:
            sys.exit(2)
