from contextlib import closing
from io import BytesIO
from pathlib import Path
import sqlite3
from tempfile import TemporaryDirectory
import unittest
from zipfile import BadZipFile, ZipFile

from recovery import capture, restore


class Recovery(unittest.TestCase):
    def setUp(self):
        work = TemporaryDirectory()
        self.addCleanup(work.cleanup)
        self.root = Path(work.name).resolve()
        self.target = self.root / "new"
        (self.root / "initial.used").write_text(
            '[[{"name":"generation","value":1},{"name":"policy_revision","value":9}]]'
        )
        self.control = sqlite3.connect(self.root / "control.db")
        self.addCleanup(self.control.close)
        self.control.executescript("""
            PRAGMA journal_mode=WAL;
            CREATE TABLE control_meta(name, value);
            INSERT INTO control_meta VALUES ('generation',2), ('policy_revision',10);
            CREATE TABLE kv(k,v);
            INSERT INTO kv VALUES ('seeded','1');
            CREATE TABLE mod_overrides(did);
            CREATE TABLE blocked_domains(domain);
            CREATE TABLE index_requests(seq);
            INSERT INTO index_requests VALUES(101);
        """)
        with closing(sqlite3.connect(self.root / "stats.db")) as db:
            db.executescript(
                "CREATE TABLE metrics(searches); INSERT INTO metrics VALUES(30);"
            )
        self.buffer = BytesIO()
        capture(self.root, self.buffer)
        self.buffer.seek(0)

    def test_committed_wal_and_independent_restore(self):
        self.control.execute("DELETE FROM index_requests")
        self.control.commit()
        report = restore(self.buffer, self.target)
        self.assertTrue(report["generation_rotated"])
        with closing(sqlite3.connect(self.target / "control.db")) as restored:
            generation = dict(restored.execute("SELECT name,value FROM control_meta"))[
                "generation"
            ]
            self.assertNotIn(generation, [1, 2])
            self.assertTrue(0 < generation < 2**53)
        self.assertEqual(
            dict(self.control.execute("SELECT name,value FROM control_meta"))[
                "generation"
            ],
            2,
        )
        self.assertEqual(report["index_requests"], 1)
        self.assertEqual(report["searches"], 30)
        with closing(sqlite3.connect(self.target / "control.db")) as copy:
            self.assertEqual(
                copy.execute("SELECT seq FROM index_requests").fetchall(), [(101,)]
            )
        with self.assertRaises(FileExistsError):
            restore(self.buffer, self.target)

    def test_truncated(self):
        with self.assertRaises(BadZipFile):
            restore(BytesIO(self.buffer.getvalue()[:-30]), self.target)
        self.assertFalse(self.target.exists())

    def test_unexpected_entry(self):
        with ZipFile(self.buffer, "a") as archive:
            archive.writestr("../outside", b"untrusted")
        self.buffer.seek(0)
        with self.assertRaises(ValueError):
            restore(self.buffer, self.target)
        self.assertFalse((self.root / "outside").exists())
        self.assertFalse(self.target.exists())

    def test_missing_seed_marker(self):
        self.control.execute("DELETE FROM kv")
        self.control.commit()
        with self.assertRaisesRegex(ValueError, "seed marker"):
            capture(self.root, BytesIO())
