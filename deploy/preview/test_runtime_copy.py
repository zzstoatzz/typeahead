import hashlib
import io
import tarfile
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch

import runtime_copy as runtime


class Runtime(unittest.TestCase):
    def setUp(self):
        tmp = TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.app = self.root / "app"
        self.out = self.root / "restored"
        self.app.mkdir()
        pins = {}
        for name in runtime.PINS:
            data = ("approved " + name).encode()
            (self.app / name).write_bytes(data)
            pins[name] = hashlib.sha256(data).hexdigest()
        self.enterContext(patch.object(runtime, "PINS", pins))

    def test_roundtrip_only_named_files(self):
        (self.app / "slot.env").write_text("private")
        blob = io.BytesIO()
        runtime.capture(self.app, blob)
        self.assertNotIn(b"private", blob.getvalue())
        blob.seek(0)
        runtime.restore(blob, self.out)
        self.assertEqual({p.name for p in self.out.iterdir()}, set(runtime.PINS))
        for name in runtime.PINS:
            self.assertEqual((self.out / name).stat().st_mode & 0o777, 0o700)
        with self.assertRaises(FileExistsError):
            runtime.restore(blob, self.out)

    def test_mismatch_and_link_fail_closed(self):
        binary = self.app / "bun"
        binary.write_text("wrong release")
        with self.assertRaises(ValueError):
            runtime.capture(self.app, io.BytesIO())
        binary.unlink()
        binary.symlink_to("supervise")
        with self.assertRaises(OSError):
            runtime.capture(self.app, io.BytesIO())

    def test_incomplete_corrupt_or_unexpected(self):
        for name, data in [("bun", b"bad"), ("bun", b"approved bun"), ("../bad", b"x")]:
            blob = io.BytesIO()
            with tarfile.open(fileobj=blob, mode="w") as t:
                item = tarfile.TarInfo(name)
                item.size = len(data)
                t.addfile(item, io.BytesIO(data))
            blob.seek(0)
            with self.assertRaises(ValueError):
                runtime.restore(blob, self.out)
            self.assertFalse(self.out.exists())
            self.assertFalse((self.root / "bad").exists())
