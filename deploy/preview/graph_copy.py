"""Transfer a consistent Marco base, patch set and replay prefix between trusted hosts."""

import argparse
import hashlib
import json
import os
import re
import resource
import shutil
import stat
import sys
import tarfile
import time
from contextlib import ExitStack, contextmanager
from io import BytesIO
from pathlib import Path
from tempfile import TemporaryDirectory

SOURCE = "jetstreamv2:stream.waow.tech"
SEGMENT = re.compile(r"seg-([0-9]{10,})\.marco")
SHARD = re.compile(r"shard-([0-9]{3,})-[0-9]{8,}\.marco")
BLOCK = 2**20
RESERVE = 15 * 1024**3


def cursor(meta):
    value = meta["cursors"][SOURCE]
    if not value.isdecimal() or int(value) <= 0:
        raise ValueError("missing Stream position")
    return int(value)


def layout(manifest):
    if manifest["format"] != 6 or not manifest["shards"]:
        raise ValueError("unsupported Marco manifest")
    cursor(manifest)
    names = ["manifest.json", "directory.marco"]
    for shard, entry in manifest["shards"].items():
        files = (
            [entry] if isinstance(entry, str) else [entry["base"], *entry["patches"]]
        )
        for name in files:
            match = SHARD.fullmatch(name)
            if not match or int(match[1]) != int(shard):
                raise ValueError("unexpected shard file")
            names.append(name)
    if len(set(names)) != len(names):
        raise ValueError("duplicate shard file")
    return names


def segment(stream, manifest, number, previous):
    if stream.read(8) != b"MARCOSG1":
        raise ValueError("invalid segment format")
    size = int.from_bytes(stream.read(4), "little")
    if not 0 < size < BLOCK:
        raise ValueError("invalid segment header size")
    header = json.loads(stream.read(size))
    pos = cursor(header)
    if (
        header["build"] != manifest["build"]
        or header["segment"] != number
        or pos < previous
    ):
        raise ValueError("inconsistent replay history")
    return pos


@contextmanager
def pin(root):
    # Marco publishes immutable files by rename. Keep old inodes readable
    # even if the writer retires them during transfer. No hard links or stop.
    path = root / "manifest.json"
    with ExitStack() as stack:
        raw = path.read_bytes()
        manifest = json.loads(raw)
        names = layout(manifest)
        last = manifest["segment"]
        for name in sorted(os.listdir(root)):
            match = SEGMENT.fullmatch(name)
            if match and int(match[1]) > manifest["segment"]:
                if int(match[1]) != last + 1:
                    raise ValueError("gap in replay history")
                last += 1
                names.append(name)
        soft, hard = resource.getrlimit(resource.RLIMIT_NOFILE)
        if soft < len(names) + 32:
            resource.setrlimit(resource.RLIMIT_NOFILE, (len(names) + 32, hard))
        opened = {}
        pos = cursor(manifest)
        for name in names:
            f = stack.enter_context(
                os.fdopen(os.open(root / name, os.O_RDONLY | os.O_NOFOLLOW), "rb")
            )
            info = os.fstat(f.fileno())
            if not stat.S_ISREG(info.st_mode) or not info.st_size:
                raise ValueError("missing graph data")
            if match := SEGMENT.fullmatch(name):
                pos = segment(f, manifest, int(match[1]), pos)
                f.seek(0)
            opened[name] = (f, info)
        if path.read_bytes() != raw or opened["manifest.json"][0].read() != raw:
            raise ValueError("checkpoint changed, retry capture")
        opened["manifest.json"][0].seek(0)
        yield opened


class Reader:
    def __init__(self, file, digest, pace):
        self.file, self.digest, self.pace = file, digest, pace

    def read(self, n):
        data = self.file.read(n)
        self.digest.update(data)
        self.pace(len(data))
        return data


def capture(root, output, mib=120, *, pin_files=pin):
    begin = time.monotonic()
    total = 0

    def pace(size):
        nonlocal total
        total += size
        delay = total / BLOCK / mib - (time.monotonic() - begin)
        if delay > 0.01:
            time.sleep(delay)
        if (
            total // (1024 * BLOCK) != (total - size) // (1024 * BLOCK)
            and shutil.disk_usage(root).free < RESERVE
        ):
            raise RuntimeError("insufficient disk reserve")

    checks = {}
    with (
        pin_files(root) as files,
        tarfile.open(
            fileobj=output, mode="w|", bufsize=BLOCK, copybufsize=BLOCK
        ) as archive,
    ):
        for name, (f, info) in files.items():
            digest = hashlib.sha256()
            member = tarfile.TarInfo(name)
            member.size = info.st_size
            member.mode = 0o600
            archive.addfile(member, Reader(f, digest, pace))
            after = os.fstat(f.fileno())
            if (after.st_size, after.st_mtime_ns) != (info.st_size, info.st_mtime_ns):
                raise ValueError("file changed during capture")
            checks[name] = digest.hexdigest()
        data = json.dumps(checks).encode()
        member = tarfile.TarInfo("digests.json")
        member.size = len(data)
        member.mode = 0o600
        archive.addfile(member, BytesIO(data))


def receive(source, destination=None):
    if destination is not None and destination.exists():
        raise FileExistsError(destination)
    checks = {}
    expected = []
    total = 0
    complete = False
    with ExitStack() as stack:
        stage = None
        if destination is not None:
            stage = Path(
                stack.enter_context(TemporaryDirectory(dir=destination.parent))
            )
        archive = stack.enter_context(
            tarfile.open(fileobj=source, mode="r|", bufsize=BLOCK)
        )
        for item in archive:
            name = item.name
            if complete or not item.isreg() or item.size <= 0 or name in checks:
                raise ValueError("invalid archive member")
            f = archive.extractfile(item)
            if name == "digests.json":
                if (
                    not checks
                    or len(checks) < len(expected)
                    or item.size > 64 * BLOCK
                    or json.load(f) != checks
                ):
                    raise ValueError("digest mismatch")
                complete = True
                continue
            if not checks:
                if name != "manifest.json" or item.size > BLOCK:
                    raise ValueError("expected manifest first")
                raw = f.read()
                manifest = json.loads(raw)
                expected = layout(manifest)
                last = manifest["segment"]
                f = BytesIO(raw)
            if len(checks) < len(expected):
                if name != expected[len(checks)]:
                    raise ValueError("missing graph file")
            else:
                last += 1
                if name != f"seg-{last:010d}.marco":
                    raise ValueError("unexpected replay file")
            digest = hashlib.sha256()
            with ExitStack() as writer:
                if stage:
                    if shutil.disk_usage(stage).free < item.size + RESERVE:
                        raise RuntimeError("insufficient disk reserve")
                    out = writer.enter_context((stage / name).open("xb"))
                while data := f.read(BLOCK):
                    digest.update(data)
                    if stage:
                        out.write(data)
                    total += len(data)
            checks[name] = digest.hexdigest()
        if not complete:
            raise ValueError("missing checksums")
        if stage:
            with pin(stage) as restored:
                if set(restored) != set(checks):
                    raise ValueError("restored layout mismatch")
            if destination.exists():
                raise FileExistsError(destination)
            stage.rename(destination)
    return {
        "files": len(checks),
        "bytes": total,
        "checkpoint": manifest["checkpoint"],
        "segment": last,
    }


if __name__ == "__main__":
    os.umask(0o077)
    parser = argparse.ArgumentParser(description=__doc__)
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("--capture", type=Path)
    mode.add_argument("--restore", type=Path)
    mode.add_argument("--verify", action="store_true")
    args = parser.parse_args()
    if args.capture:
        if sys.stdout.isatty():
            parser.error("pipe snapshot to a trusted receiver")
        capture(args.capture, sys.stdout.buffer)
    else:
        print(json.dumps(receive(sys.stdin.buffer, args.restore)))
