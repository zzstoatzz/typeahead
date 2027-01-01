from pathlib import Path
from tempfile import TemporaryDirectory
import os
import unittest

from monitor import check, last_pair

HEALTH = dict(ok=True, probe_ok=True, graph_ready=True, checked_at=9999)
METRICS = "marco_store_bad_pages 0\nmarco_segment_errors_total 0\n"


class Monitor(unittest.TestCase):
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
