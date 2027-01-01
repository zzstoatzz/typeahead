import json
import sqlite3
import time
import unittest
from pathlib import Path

from reconcile import SNAPSHOT, adopted, reconcile
from rehearse import rehearse


def control():
    db = sqlite3.connect(":memory:")
    for sql in sorted(
        (Path(__file__).resolve().parents[2] / "migrations/control-d1").glob("*.sql")
    ):
        db.executescript(sql.read_text())
    db.execute(
        "INSERT INTO blocked_domains(domain,updated_at) VALUES('test.invalid',1)"
    )
    db.execute("INSERT INTO mod_overrides VALUES('did:example:a','hide','private',1)")
    db.commit()
    return db


class Reconciliation(unittest.TestCase):
    def setUp(self):
        self.src = control()
        self.addCleanup(self.src.close)
        self.src.row_factory = sqlite3.Row
        self.db = control()
        self.addCleanup(self.db.close)
        self.seed = [[dict(r) for r in self.src.execute("SELECT * FROM control_meta")]]
        self.now = int(time.time())
        self.src.executemany(
            "INSERT INTO index_requests(did,requested_at) VALUES(?,?)",
            [
                ("did:example:a", self.now - 700000),
                ("did:example:b", self.now - 600),
                ("did:example:b", self.now - 10),
                ("did:example:c", self.now - 60),
            ],
        )
        self.row = dict(self.src.execute(SNAPSHOT).fetchone())
        self.db.execute(
            "INSERT INTO index_requests(did,requested_at) VALUES('did:example:c',?)",
            (self.now,),
        )
        self.db.commit()

    def test_replay(self):
        self.assertNotIn("private", json.dumps(self.row))
        report = reconcile(self.db, self.seed, self.row)
        self.assertEqual(
            (report["pending"], report["inserted"], report["retained"]), (1, 0, 3)
        )
        report = reconcile(self.db, self.seed, self.row, True)
        self.assertEqual(report["inserted"], 1)
        self.assertEqual(
            self.db.execute(
                "SELECT seq,requested_at FROM index_requests WHERE did='did:example:b'"
            ).fetchall(),
            [(2, self.now - 10)],
        )
        self.assertEqual(reconcile(self.db, self.seed, self.row, True)["inserted"], 0)
        health = {
            "state": "on",
            "generation": dict(self.db.execute("SELECT * FROM control_meta"))[
                "generation"
            ],
            "policy": {"revision": 1, "checked_at": self.now},
            "index_requests": {"sequence": 1, "checked_at": self.now},
        }
        self.assertFalse(adopted(self.db, report, health))
        health["index_requests"]["sequence"] = 2
        self.assertTrue(adopted(self.db, report, health))
        health["policy"]["checked_at"] -= 100
        self.assertFalse(adopted(self.db, report, health))

    def test_writes_while_polling_force_a_new_check(self):
        report = reconcile(self.db, self.seed, self.row, True)
        health = {
            "state": "on",
            "generation": report["preview_generation"],
            "policy": {"revision": 1, "checked_at": self.now},
            "index_requests": {"sequence": 2, "checked_at": self.now},
        }
        self.assertTrue(adopted(self.db, report, health))
        self.db.execute(
            "INSERT INTO index_requests(did,requested_at) VALUES('did:example:new',?)",
            (self.now,),
        )
        self.db.commit()
        health["index_requests"]["sequence"] = 3
        self.assertFalse(adopted(self.db, report, health))
        report = reconcile(self.db, self.seed, self.row)
        self.assertTrue(adopted(self.db, report, health))
        self.db.execute(
            "UPDATE control_meta SET value=value+1 WHERE name='policy_revision'"
        )
        self.db.commit()
        self.assertFalse(adopted(self.db, report, health))

    def test_round_trip_without_touching_live_rows(self):
        before = list(self.db.iterdump())
        result = rehearse(self.db, self.seed, self.row)
        self.assertEqual(result["forward_copied"], 1)
        self.assertEqual(result["reverse_copied"], 1)
        self.assertTrue(result["policy_mismatch_blocked"])
        self.assertEqual(list(self.db.iterdump()), before)

    def test_refuse_drift(self):
        for changes in [
            {"sampled": self.now - 100},
            {"generation": 0},
            {"revision": 0},
            {"actors": '[["did:example:a","show"]]'},
            {"domains": '["other.invalid"]'},
            {"requests": '[[5,"invalid",0]]'},
        ]:
            with self.assertRaises(ValueError):
                reconcile(self.db, self.seed, self.row | changes, True)
        self.assertEqual(
            self.db.execute("SELECT COUNT(*) FROM index_requests").fetchone()[0], 1
        )

    def test_private_reasons(self):
        from reasons import FIXTURE, PRIVATE, transfer

        self.db.execute("UPDATE mod_overrides SET reason=''")
        self.db.commit()
        row = dict(self.src.execute(PRIVATE).fetchone())
        self.assertNotIn(
            "private", json.dumps(dict(self.src.execute(FIXTURE).fetchone()))
        )
        self.assertEqual(transfer(self.db, self.seed, row), {"missing": 1, "filled": 0})
        self.assertEqual(
            transfer(self.db, self.seed, row, True), {"missing": 1, "filled": 1}
        )
        self.assertEqual(
            transfer(self.db, self.seed, row, True), {"missing": 0, "filled": 0}
        )
        self.assertEqual(
            self.db.execute("SELECT reason FROM mod_overrides").fetchone()[0], "private"
        )
        self.assertEqual(
            dict(self.db.execute("SELECT * FROM control_meta"))["policy_revision"], 2
        )

    def test_private_reason_conflicts_roll_back(self):
        from reasons import PRIVATE, transfer

        self.db.execute("UPDATE mod_overrides SET reason=''")
        self.db.commit()
        row = dict(self.src.execute(PRIVATE).fetchone())
        for change in (
            {"domains": "[]"},
            {"generation": 0},
            {"sampled": 0},
            {"domains": '[["test.invalid",2,"changed"]]'},
        ):
            with self.assertRaises(ValueError):
                transfer(self.db, self.seed, row | change, True)
        self.assertEqual(
            self.db.execute("SELECT reason FROM mod_overrides").fetchone()[0], ""
        )
        self.db.execute("UPDATE mod_overrides SET reason='different'")
        self.db.commit()
        with self.assertRaises(ValueError):
            transfer(self.db, self.seed, row, True)
