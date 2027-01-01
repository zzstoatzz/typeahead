"""Make encrypted restore points on a dedicated, already mounted backup volume."""

import argparse
import fcntl
import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
import time
from pathlib import Path
from tempfile import TemporaryDirectory

HERE = Path(__file__).resolve().parent
MOUNT = Path("/mnt/ta66-backup")
RESERVE = 2 * 1024**3
BLOCK = 1024**2
CONTENTS = {"gateway": ("gateway",), "full": ("runtime", "graph", "slot", "gateway")}


def mounted(path, uuid):
    if (
        not path.is_mount()
        or path.resolve() != path
        or path.stat().st_dev == Path("/").stat().st_dev
    ):
        raise ValueError("missing dedicated mount")
    actual = subprocess.check_output(
        ["findmnt", "--first-only", "-n", "-o", "UUID", "--mountpoint", str(path)],
        text=True,
    ).strip()
    if not uuid or actual != uuid:
        raise ValueError("wrong backup volume")
    if path.stat().st_uid != 0 or path.stat().st_mode & 0o077:
        raise ValueError("require a private root-owned mount")


def digest(path):
    with path.open("rb") as f:
        return hashlib.file_digest(f, "sha256").hexdigest()


def sync_directory(path):
    fd = os.open(path, os.O_DIRECTORY | os.O_RDONLY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def encrypt(command, target, recipient):
    # pipefail keeps a short but valid encrypted stream from being accepted
    # when the capture or compressor failed.
    pipeline = 'set -o pipefail; key=$1; shift; "$@" | zstd -q --single-thread -1 -c | age -r "$key"'
    checksum = hashlib.sha256()
    with (
        target.open("xb") as out,
        subprocess.Popen(
            ["bash", "-c", pipeline, "capture", recipient, *command],
            stdout=subprocess.PIPE,
        ) as sender,
    ):
        with sender.stdout as data:
            while block := data.read(BLOCK):
                if shutil.disk_usage(target.parent).free < RESERVE + len(block):
                    raise RuntimeError("backup disk reserve")
                out.write(block)
                checksum.update(block)
        if sender.wait() or not out.tell():
            raise RuntimeError("backup stream failed")
        out.flush()
        os.fsync(out.fileno())
    if digest(target) != checksum.hexdigest():
        raise ValueError("backup readback mismatch")
    return checksum.hexdigest()


def history(root, kind):
    return sorted(
        p
        for p in root.iterdir()
        if re.fullmatch(kind + r"-[0-9]{10}", p.name)
        and p.is_dir()
        and not p.is_symlink()
    )


def make(root, kind, commands, recipient, now):
    previous = history(root, kind)
    target = root / f"{kind}-{now:010d}"
    if previous and target <= previous[-1]:
        raise ValueError("non-increasing backup time")
    with TemporaryDirectory(dir=root, prefix=".writing-") as tmp:
        directory = Path(tmp)
        checks = {}
        for part in CONTENTS[kind]:
            name = part + ".zst.age"
            checks[name] = encrypt(commands[part], directory / name, recipient)
        with (directory / "checks.json").open("x") as f:
            json.dump(checks, f)
            f.flush()
            os.fsync(f.fileno())
        sync_directory(directory)
        directory.rename(target)
        sync_directory(root)
    # One full set stays available while the next is written. Rotate
    # only exact files created by this job on its dedicated filesystem.
    keep = 1 if kind == "full" else 24
    for old in previous[: max(0, len(previous) + 1 - keep)]:
        if {p.name for p in old.iterdir()} != set(checks) | {"checks.json"}:
            raise ValueError("unexpected backup contents")
        for name in [*checks, "checks.json"]:
            (old / name).unlink()
        old.rmdir()
    sync_directory(root)
    print(
        json.dumps(
            {
                "archive": target.name,
                "bytes": sum((target / name).stat().st_size for name in checks),
            }
        )
    )


def verify(directory):
    kind = directory.name.split("-")[0]
    checks = json.loads((directory / "checks.json").read_text())
    if set(checks) != {part + ".zst.age" for part in CONTENTS[kind]}:
        raise ValueError("incomplete archive")
    for name, expected in checks.items():
        if digest(directory / name) != expected:
            raise ValueError("backup integrity check failed")


def main():
    os.umask(0o077)
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--verify", type=Path)
    args = parser.parse_args()
    if args.verify:
        verify(args.verify)
        return
    recipient = os.environ["BACKUP_RECIPIENT"]
    if not re.fullmatch("age1[a-z0-9]{58}", recipient):
        raise ValueError("expected an age public recipient")
    mounted(MOUNT, os.environ["BACKUP_UUID"])
    os.chdir(MOUNT)
    root = Path(".")
    if (
        root.stat().st_dev == Path("/").stat().st_dev
        or (root / "recipient.txt").read_text().strip() != recipient
    ):
        raise ValueError("uninitialized volume or changed recipient")
    slot = os.environ["SLOT_DIRECTORY"]
    if slot not in ("fresh", "data"):
        raise ValueError("unknown slot directory")
    commands = {
        "runtime": [
            sys.executable,
            HERE / "runtime_copy.py",
            "--capture",
            "/root/live66slot/app",
        ],
        "graph": [sys.executable, HERE / "graph_copy.py", "--capture", "/data/snap"],
        "slot": [
            sys.executable,
            HERE / "slot_copy.py",
            "--capture",
            "/root/live66slot/" + slot,
        ],
        "gateway": [sys.executable, HERE / "recovery.py", "--capture"],
    }
    with open(".lock", "a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        now = int(time.time())
        make(root, "gateway", commands, recipient, now)
        full = history(root, "full")
        last_full = int(full[-1].name.split("-")[1]) if full else 0
        if last_full > now:
            raise ValueError("future backup")
        if now - last_full >= 24 * 3600:
            make(root, "full", commands, recipient, now)
            last_full = now
        state = Path("/run/ta66-vault")
        temp = state / "status.tmp"
        temp.write_text(json.dumps({"gateway": now, "full": last_full}))
        temp.chmod(0o644)
        temp.replace(state / "status.json")


if __name__ == "__main__":
    main()
