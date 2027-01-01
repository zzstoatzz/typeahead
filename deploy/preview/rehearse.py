"""Rehearse request handoff and rollback from a D1 export on two in-memory copies."""

from contextlib import closing
import json
import sqlite3
import sys
import time

from reconcile import ROOT, SNAPSHOT, reconcile, require


def snapshot(db):
    cur = db.execute(SNAPSHOT)
    return dict(zip((d[0] for d in cur.description), cur.fetchone()))


def rehearse(preview, seed, source):
    # Validate the supplied generation, policy and request shape before
    # reproducing the source's public control projection in memory.
    with (
        closing(sqlite3.connect(":memory:")) as old,
        closing(sqlite3.connect(":memory:")) as new,
    ):
        preview.backup(new)
        check = reconcile(new, seed, source)
        new.backup(old)
        with old:
            old.execute(
                "UPDATE control_meta SET value=? WHERE name='generation'",
                (source["generation"],),
            )
            old.execute(
                "UPDATE control_meta SET value=? WHERE name='policy_revision'",
                (source["revision"],),
            )
            old.execute("DELETE FROM index_requests")
            old.executemany(
                "INSERT INTO index_requests(seq,did,requested_at) VALUES(?,?,?)",
                json.loads(source["requests"]),
            )
        reverse_seed = [
            [
                dict(name="generation", value=check["preview_generation"]),
                dict(name="policy_revision", value=check["preview_revision"]),
            ]
        ]

        def send(sender, receiver, baseline):
            report = reconcile(receiver, baseline, snapshot(sender), True)
            require(
                not reconcile(receiver, baseline, snapshot(sender))["pending"],
                "Incomplete replay",
            )
            return report["inserted"]

        def write(db, tag):
            with db:
                db.execute(
                    "INSERT INTO index_requests(did,requested_at) VALUES(?,?)",
                    ("did:example:rehearsal-" + tag, int(time.time())),
                )

        copied = send(old, new, seed)
        write(old, "old-in-flight")
        write(new, "new-live")
        require(send(old, new, seed) == 1, "Missed late source write")
        reverse = send(new, old, reverse_seed)
        require(reverse >= 1, "Missed preview write")
        write(new, "new-in-flight")
        write(old, "old-live")
        require(send(new, old, reverse_seed) == 1, "Missed late rollback write")
        require(send(old, new, seed) == 1, "Missed post-rollback write")
        require(
            send(new, old, reverse_seed) == send(old, new, seed) == 0, "Unstable replay"
        )
        # A policy change on only one side must veto rollback.
        with new:
            new.execute(
                "INSERT INTO blocked_domains(domain,updated_at) VALUES('rehearsal.invalid',1)"
            )
            new.execute(
                "UPDATE control_meta SET value=value+1 WHERE name='policy_revision'"
            )
        try:
            send(new, old, reverse_seed)
        except ValueError as e:
            if "Moderation drift" not in str(e):
                raise
        else:
            raise RuntimeError("Policy mismatch allowed")
        return dict(
            forward_copied=copied,
            reverse_copied=reverse - 1,
            simulated_writes=4,
            pending=0,
            policy_mismatch_blocked=True,
        )


if __name__ == "__main__":
    seed = json.loads((ROOT / "initial.used").read_text())
    with closing(
        sqlite3.connect((ROOT / "control.db").as_uri() + "?mode=ro", uri=True)
    ) as preview:
        print(json.dumps(rehearse(preview, seed, json.load(sys.stdin))))
