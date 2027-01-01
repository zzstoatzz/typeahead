import json
import shutil
import subprocess
import sys
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch

from monitor import vault_alerts
from vault import CONTENTS, history, make, mounted, verify


class Monitor(unittest.TestCase):
    def test_backup_age_and_mount(self):
        with TemporaryDirectory() as tmp:
            root = Path(tmp)
            with self.assertRaises(ValueError):
                mounted(root, "uuid")
            status = root / "status.json"
            self.assertEqual(vault_alerts(status, 100000), ["vault_missing"])
            status.write_text(json.dumps({"gateway": 100000, "full": 15000}))
            self.assertEqual(vault_alerts(status, 100000), [])
            self.assertEqual(vault_alerts(status, 107200), ["vault_gateway"])
            self.assertEqual(
                vault_alerts(status, 110000), ["vault_gateway", "vault_full"]
            )


@unittest.skipUnless(
    all(shutil.which(c) for c in ["age", "age-keygen", "zstd"]), "age and zstd required"
)
@patch("vault.RESERVE", 0)
class Vault(unittest.TestCase):
    def setUp(self):
        tmp = TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.identity = self.root / "key"
        subprocess.run(
            ["age-keygen", "-o", self.identity], stderr=subprocess.DEVNULL, check=True
        )
        self.recipient = subprocess.check_output(
            ["age-keygen", "-y", self.identity], text=True
        ).strip()
        self.commands = {
            k: [sys.executable, "-c", f'print("{k}")'] for k in CONTENTS["full"]
        }

    def save(self, now):
        make(self.root, "full", self.commands, self.recipient, now)
        return history(self.root, "full")[-1]

    def test_decrypt_restore_and_corruption(self):
        first = self.save(1000000000)
        verify(first)
        for name in self.commands:
            data = subprocess.check_output(
                ["age", "-d", "-i", self.identity, first / (name + ".zst.age")]
            )
            self.assertEqual(
                subprocess.check_output(["zstd", "-dc"], input=data),
                (name + "\n").encode(),
            )
        (first / "gateway.zst.age").write_bytes(b"truncated")
        with self.assertRaisesRegex(ValueError, "integrity"):
            verify(first)

    def test_capture_failure_cannot_replace_good_data(self):
        first = self.save(1000000000)
        with patch.dict(
            self.commands, slot=[sys.executable, "-c", "print(1);raise SystemExit(1)"]
        ), self.assertRaisesRegex(RuntimeError, "stream failed"):
            self.save(1000000001)
        with (
            patch("vault.RESERVE", 2**62),
            self.assertRaisesRegex(RuntimeError, "disk reserve"),
        ):
            self.save(1000000002)
        with (
            patch("vault.digest", return_value="bad"),
            self.assertRaisesRegex(ValueError, "readback"),
        ):
            self.save(1000000003)
        self.assertEqual(history(self.root, "full"), [first])
        verify(first)
        second = self.save(1000000004)
        verify(second)
        self.assertEqual(history(self.root, "full"), [second])
