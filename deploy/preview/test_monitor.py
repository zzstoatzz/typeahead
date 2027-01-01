import json
import os
import sqlite3
import unittest
from contextlib import closing
from pathlib import Path
from tempfile import TemporaryDirectory

from monitor import check, evaluation_age, graph_files, last_pair, publish

HEALTH = {"ok": True, "probe_ok": True, "graph_ready": True, "checked_at": 9999}
METRICS = "marco_store_bad_pages 0\nmarco_segment_errors_total 0\n"


class Monitor(unittest.TestCase):
    def test_status_replaces_prior_success_without_exposing_host_details(self):
        with TemporaryDirectory() as tmp:
            root = Path(tmp)
            for ok, stamp in [(True, 1000), (False, 1060), (True, 1120)]:
                publish(root, ok, stamp + 0.1)
                self.assertEqual(
                    json.loads((root / "status.json").read_text()),
                    {"ok": ok, "checked_at": stamp},
                )
                self.assertFalse((root / "status.tmp").exists())

    def test_evaluation_age_reads_published_time(self):
        with TemporaryDirectory() as tmp:
            path = Path(tmp) / "stats.db"
            with closing(sqlite3.connect(path)) as db, db:
                db.execute("create table kv(k text primary key, v text)")
                self.assertIsNone(evaluation_age(path, 10))
                db.execute(
                    "insert into kv values(?,?)",
                    (
                        "evaluation:index:v1",
                        json.dumps(
                            {"runs": [{"startedAt": 9000}, {"startedAt": 1000}]}
                        ),
                    ),
                )
            self.assertEqual(evaluation_age(path, 10), 1)
            self.assertEqual(evaluation_age(path, 111111), 111102)

    def test_health(self):
        self.assertEqual(
            check(10000, 20 * 1024**3, 9900, HEALTH, METRICS, 9000)["alerts"], []
        )
        bad = check(
            10000,
            12 * 1024**3,
            4500,
            dict(HEALTH, checked_at=9970, probe_ok=False, graph_ready=False),
            METRICS + 'marco_checkpoint_errors_total{stage="compaction"} 1\n',
            0,
        )
        self.assertEqual(
            bad["alerts"],
            [
                "disk",
                "backup",
                "evaluation_import",
                "search",
                "graph",
                "poll",
                "marco_checkpoint_errors_total",
            ],
        )
        self.assertEqual(
            check(10000, 20 * 1024**3, 9900, HEALTH, "", 9000)["alerts"],
            ["marco_store_bad_pages", "marco_segment_errors_total"],
        )

    def test_graph_checkpoint_and_replay(self):
        with TemporaryDirectory() as tmp:
            root = Path(tmp)
            manifest = {
                "checkpoint": 1,
                "segment": 6,
                "written_ms": 100000000,
                "shards": {"0": "base", "1": {"base": "other", "patches": ["patch"]}},
            }
            (root / "manifest.json").write_text(json.dumps(manifest))
            for name in [
                "directory.marco",
                "base",
                "other",
                "patch",
                "seg-0000000005.marco",
                "seg-0000000007.marco",
                "seg-0000000008.marco",
                "seg-0000000010.marco.tmp",
            ]:
                (root / name).write_bytes(b"x")
                os.utime(root / name, (100095, 100095))
            state, alerts = graph_files(root, 100100)
            self.assertEqual(alerts, [])
            self.assertEqual(
                state,
                {
                    "checkpoint": 1,
                    "checkpoint_age_s": 100,
                    "segment_age_s": 5,
                    "replay_segments": 2,
                },
            )
            (root / "patch").unlink()
            (root / "seg-0000000007.marco").unlink()
            self.assertEqual(
                graph_files(root, 200000)[1],
                [
                    "graph_files",
                    "graph_segment_gap",
                    "graph_checkpoint_age",
                    "graph_segment_age",
                ],
            )
            (root / "seg-0000000008.marco").unlink()
            os.utime(root / "manifest.json", (100100, 100100))
            self.assertEqual(graph_files(root, 100101)[1], ["graph_files"])

    def test_require_matching_nonempty_files(self):
        with TemporaryDirectory() as tmp:
            root = Path(tmp)
            for name, stamp in [
                ("control-a", 300),
                ("stats-a", 310),
                ("stats-b", 400),
                ("control-c", 410),
            ]:
                f = root / (name + ".db")
                f.write_bytes(b"fake")
                os.utime(f, (stamp, stamp))
            (root / "control-b.db").touch()
            self.assertEqual(last_pair(root), 300)
            (root / "stats-a.db").unlink()
            self.assertEqual(last_pair(root), 0)
