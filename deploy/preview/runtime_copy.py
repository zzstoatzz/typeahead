"""Restore only the approved Linux x86-64 slot executables, never credentials."""

import argparse
import hashlib
import os
import stat
import sys
import tarfile
from pathlib import Path
from tempfile import TemporaryDirectory

# Review and update these pins with each preview slot release. The trusted
# copy of this script comes from git, never from the backup being installed.
PINS = {
    "bun": "33d56b070be6a9e3da0ab013038b43d1645d0534ca811ecdba4472599117eb4b",
    "supervise": "56902818d1397b5b45fe85f04cf87e27ad51b1e62812ba6413e7f4ec3e94b4ff",
    "typeahead-store": "026d2a781690804510c9f5b9c63755251f8db594c1aed95369824787be512411",
    "typeahead-store.aes": "92d3ee77043edb2f1584dc8a6f37b3ac0386cb3c92668d033cdd35d3c6a490dd",
    "typeahead-tantivy": "142c6fd4b13f608078c2af8be4fe49168883b124048e409661e4d4ec406214ef",
}
LIMIT = 128 * 1024**2


def check(stream, name):
    if hashlib.file_digest(stream, "sha256").hexdigest() != PINS[name]:
        raise ValueError("unexpected executable digest for " + name)


def capture(root, output):
    with tarfile.open(fileobj=output, mode="w|") as archive:
        for name in PINS:
            with os.fdopen(
                os.open(root / name, os.O_NOFOLLOW | os.O_RDONLY), "rb"
            ) as f:
                info = os.fstat(f.fileno())
                if not stat.S_ISREG(info.st_mode) or not 0 < info.st_size <= LIMIT:
                    raise ValueError("invalid executable")
                check(f, name)
                f.seek(0)
                entry = tarfile.TarInfo(name)
                entry.size = info.st_size
                archive.addfile(entry, f)


def restore(source, destination):
    if os.path.lexists(destination):
        raise FileExistsError(destination)
    with TemporaryDirectory(dir=destination.parent) as tmp:
        stage = Path(tmp)
        pending = set(PINS)
        with tarfile.open(fileobj=source, mode="r|") as archive:
            for item in archive:
                if (
                    item.name not in pending
                    or not item.isreg()
                    or not 0 < item.size <= LIMIT
                ):
                    raise ValueError("unexpected runtime entry")
                pending.remove(item.name)
                path = stage / item.name
                with path.open("xb") as f:
                    stream = archive.extractfile(item)
                    while block := stream.read(1024**2):
                        f.write(block)
                    f.flush()
                    os.fsync(f.fileno())
                with path.open("rb") as f:
                    check(f, item.name)
                path.chmod(0o700)
        if pending:
            raise ValueError("incomplete runtime")
        if os.path.lexists(destination):
            raise FileExistsError(destination)
        stage.rename(destination)


if __name__ == "__main__":
    os.umask(0o077)
    parser = argparse.ArgumentParser(description=__doc__)
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("--capture", type=Path)
    mode.add_argument("--restore", type=Path)
    args = parser.parse_args()
    if args.capture:
        if sys.stdout.isatty():
            parser.error("pipe to a trusted receiver")
        capture(args.capture, sys.stdout.buffer)
    else:
        restore(sys.stdin.buffer, args.restore)
