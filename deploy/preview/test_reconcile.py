import json
import sqlite3
import time
import unittest
from pathlib import Path

from reconcile import SNAPSHOT, adopted, reconcile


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
