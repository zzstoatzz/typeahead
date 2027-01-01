import json
import unittest
from io import BytesIO
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch

from graph_copy import SOURCE, capture, pin, receive


class GraphCopy(unittest.TestCase):
    def setUp(self):
        tmp = TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.target = self.root / "new"
        self.m = {
            "format": 6,
            "build": 42,
            "checkpoint": 2,
            "segment": 4,
            "cursors": {SOURCE: "81"},
            "shards": {
                "0": {
                    "base": "shard-000-00000000.marco",
                    "patches": ["shard-000-00000002.marco"],
                },
                "1": "shard-001-00000000.marco",
            },
        }
        (self.root / "manifest.json").write_text(json.dumps(self.m))
        for name in [
            "directory.marco",
            "shard-000-00000000.marco",
            "shard-000-00000002.marco",
            "shard-001-00000000.marco",
            "old",
            "seg-0000000004.marco",
        ]:
            (self.root / name).write_bytes(b"test-data-" + name.encode())
        self.segment(5)
        self.segment(6)

    def segment(self, n, build=42, seq=90):
        header = json.dumps(
            {"segment": n, "build": build, "cursors": {SOURCE: str(seq)}}
        ).encode()
        (self.root / f"seg-{n:010d}.marco").write_bytes(
            b"MARCOSG1" + len(header).to_bytes(4, "little") + header + b"test"
        )

    def archive(self):
        buf = BytesIO()
        capture(self.root, buf)
        return buf.getvalue()

    @patch("graph_copy.RESERVE", 0)
    def test_roundtrip(self):
        archive = self.archive()
        report = receive(BytesIO(archive))
        self.assertEqual(report["files"], 7)
        self.assertEqual(report["segment"], 6)
        self.assertEqual(receive(BytesIO(archive), self.target), report)
        self.assertEqual(
            sorted(p.name for p in self.target.iterdir()),
            sorted(
                name
                for name in [p.name for p in self.root.iterdir()]
                if name not in ("old", "new", "seg-0000000004.marco")
            ),
        )
        for p in self.target.iterdir():
            self.assertEqual(p.read_bytes(), (self.root / p.name).read_bytes())
        with self.assertRaises(FileExistsError):
            receive(BytesIO(archive), self.target)

    @patch("graph_copy.RESERVE", 0)
    def test_reject_corruption_and_partial_transfer(self):
        archive = self.archive()
        for data in [
            archive.replace(b"test-data-directory", b"TEST-data-directory"),
            archive[:1024],
        ]:
            with self.assertRaises(ValueError):
                receive(BytesIO(data), self.target)
            self.assertFalse(self.target.exists())

    def test_reserve_and_cleanup(self):
        archive = self.archive()
        with patch("graph_copy.RESERVE", 2**62), self.assertRaises(RuntimeError):
            receive(BytesIO(archive), self.target)
        self.assertFalse(self.target.exists())
        self.assertFalse(list(self.root.glob("tmp*")))

    def test_invalid_source(self):
        self.segment(6, build=52)
        with self.assertRaises(ValueError):
            self.archive()
        self.segment(6, seq=88)
        with self.assertRaises(ValueError):
            self.archive()
        (self.root / "seg-0000000005.marco").unlink()
        with self.assertRaises(ValueError):
            self.archive()

    def test_retired_files_remain_readable(self):
        with pin(self.root) as files:
            target = self.root / "shard-000-00000002.marco"
            blob = target.read_bytes()
            target.unlink()
            self.assertEqual(files[target.name][0].read(), blob)
