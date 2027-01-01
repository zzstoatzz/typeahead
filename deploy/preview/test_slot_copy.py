import json
import tarfile
import unittest
from io import BytesIO
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch

from slot_copy import EXTENSIONS, FILES, INDEX, capture, pin, restore


@patch("slot_copy.RESERVE", 0)
class SlotCopy(unittest.TestCase):
    def setUp(self):
        work = TemporaryDirectory()
        self.addCleanup(work.cleanup)
        self.root = Path(work.name)
        self.destination = self.root / "new"
        for folder in FILES:
            (self.root / folder).mkdir(parents=True)
        self.prefix = INDEX + "/" + "a" * 32 + "."
        for name in [
            "store/manifest",
            "store/sst/" + "0" * 16,
            "store/log/" + "0" * 20,
            INDEX + "/.managed.json",
            INDEX + "/.tantivy-meta.lock",
            *[self.prefix + suffix for suffix in (*EXTENSIONS, "87.del")],
        ]:
            (self.root / name).write_bytes(b"test" + name.encode())
        self.payload = {
            "actor_count": 16,
            "full_source": True,
            "import_complete": True,
            "policy_snapshot": {"complete": True},
            "source_cursor": {"source_id": "typeahead-slot-a-store", "position": 20},
        }
        self.write_meta()

    def write_meta(self):
        (self.root / INDEX / "meta.json").write_text(
            json.dumps(
                {
                    "payload": json.dumps(self.payload),
                    "segments": [{"segment_id": "a" * 32, "deletes": {"opstamp": 87}}],
                }
            )
        )

    def archive(self):
        output = BytesIO()
        capture(self.root, output, pin_files=pin)
        return output.getvalue()

    def test_roundtrip(self):
        data = self.archive()
        report = restore(BytesIO(data), self.destination)
        self.assertEqual(report["position"], 20)
        self.assertEqual(report["files"], 12)
        self.assertFalse((self.destination / INDEX / ".tantivy-meta.lock").exists())
        self.assertEqual(
            (self.destination / "store/manifest").read_bytes(), b"teststore/manifest"
        )
        with self.assertRaises(FileExistsError):
            restore(BytesIO(data), self.destination)

    def test_reject_partial_or_corrupt(self):
        data = self.archive()
        for raw in [
            data[:1024],
            data.replace(b"teststore/manifest", b"TESTstore/manifest"),
        ]:
            with self.assertRaises(ValueError):
                restore(BytesIO(raw), self.destination)
            self.assertFalse(self.destination.exists())

    def test_reject_wrong_source_and_missing_deletes(self):
        self.payload["source_cursor"]["source_id"] = "unrelated"
        self.write_meta()
        with self.assertRaisesRegex(ValueError, "source"):
            self.archive()
        self.payload["source_cursor"]["source_id"] = "typeahead-slot-a-store"
        self.write_meta()
        (self.root / (self.prefix + "87.del")).unlink()
        with self.assertRaisesRegex(ValueError, "segment"):
            self.archive()

    def test_reject_paths(self):
        output = BytesIO()
        with tarfile.open(mode="w", fileobj=output) as archive:
            item = tarfile.TarInfo("store/../other")
            item.size = 3
            archive.addfile(item, BytesIO(b"bad"))
        output.seek(0)
        with self.assertRaisesRegex(ValueError, "filename"):
            restore(output, self.destination)
        self.assertFalse(self.destination.exists())

    def test_reserve(self):
        data = self.archive()
        with patch("slot_copy.RESERVE", 2**62), self.assertRaises(RuntimeError):
            restore(BytesIO(data), self.destination)
        self.assertFalse(self.destination.exists())
