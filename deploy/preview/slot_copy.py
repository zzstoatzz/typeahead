"""Stream a matched Zig store and Tantivy index between trusted Linux hosts."""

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
from contextlib import ExitStack, contextmanager
from pathlib import Path
from tempfile import TemporaryDirectory

from graph_copy import BLOCK, RESERVE, capture

INDEX = "tantivy/index"
EXTENSIONS = ("fast", "idx", "pos", "term", "fieldnorm", "store")
FILES = {
    "store/log": re.compile(r"[0-9]{20}"),
    "store/sst": re.compile(r"[a-f0-9]{16}"),
    INDEX: re.compile(
        r"(?:\.managed\.json|meta\.json|[a-f0-9]{32}\.(?:[0-9]+\.del|fast|idx|pos|term|fieldnorm|store))"
    ),
}


def names(root):
    result = ["store/manifest"]
    for folder, pattern in FILES.items():
        entries = sorted(os.listdir(root / folder))
        for name in entries:
            if folder == INDEX and name in (
                ".tantivy-meta.lock",
                ".tantivy-writer.lock",
            ):
                continue
            if not pattern.fullmatch(name):
                raise ValueError("unrecognized slot file")
            result.append(folder + "/" + name)
    return result


def stamp(info):
    if not stat.S_ISREG(info.st_mode) or info.st_size <= 0:
        raise ValueError("invalid slot file")
    return info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns


def validate(files):
    for name in ("store/manifest", INDEX + "/meta.json", INDEX + "/.managed.json"):
        if name not in files:
            raise ValueError("missing slot metadata")
    if not any(name.startswith("store/sst/") for name in files):
        raise ValueError("empty store")
    f, info = files[INDEX + "/meta.json"]
    meta = json.loads(os.pread(f.fileno(), info.st_size, 0))
    payload = json.loads(meta["payload"])
    if not (
        meta["segments"]
        and payload["full_source"]
        and payload["import_complete"]
        and payload["policy_snapshot"]["complete"]
        and payload["source_cursor"]["source_id"] == "typeahead-slot-a-store"
    ):
        raise ValueError("wrong source or incomplete import")
    for segment in meta["segments"]:
        prefix = INDEX + "/" + segment["segment_id"].replace("-", "") + "."
        parts = list(EXTENSIONS)
        if segment.get("deletes"):
            parts.append(str(segment["deletes"]["opstamp"]) + ".del")
        if any(prefix + suffix not in files for suffix in parts):
            raise ValueError("missing index segment")
    return {
        "actors": payload["actor_count"],
        "position": payload["source_cursor"]["position"],
    }


@contextmanager
def pin(root):
    # Open all files, then recheck both directory listings and inode identities
    # before streaming. Retired files remain readable while descriptors are held.
    for _ in range(25):
        with ExitStack() as stack:
            try:
                paths = names(root)
                soft, hard = resource.getrlimit(resource.RLIMIT_NOFILE)
                if soft < len(paths) + 32:
                    resource.setrlimit(resource.RLIMIT_NOFILE, (len(paths) + 32, hard))
                files = {}
                for name in paths:
                    f = stack.enter_context(
                        os.fdopen(
                            os.open(root / name, os.O_RDONLY | os.O_NOFOLLOW), "rb"
                        )
                    )
                    files[name] = (f, os.fstat(f.fileno()))
                if paths != names(root) or any(
                    stamp(info) != stamp((root / name).lstat())
                    for name, (_, info) in files.items()
                ):
                    continue
            except FileNotFoundError:
                continue
            validate(files)
            yield files
            return
    raise RuntimeError("unstable slot snapshot, retry outside a merge")


def restore(source, destination):
    if os.path.lexists(destination):
        raise FileExistsError(destination)
    checks = {}
    total = 0
    completed = False
    with TemporaryDirectory(dir=destination.parent) as tmp:
        stage = Path(tmp)
        for folder in FILES:
            (stage / folder).mkdir(parents=True)
        with tarfile.open(fileobj=source, mode="r|", bufsize=BLOCK) as archive:
            for item in archive:
                name = item.name
                if completed or not item.isreg() or item.size <= 0 or name in checks:
                    raise ValueError("invalid archive entry")
                stream = archive.extractfile(item)
                if name == "digests.json":
                    if (
                        not checks
                        or item.size > 64 * BLOCK
                        or json.load(stream) != checks
                    ):
                        raise ValueError("digest mismatch")
                    completed = True
                    continue
                folder, _, leaf = name.rpartition("/")
                if name != "store/manifest" and (
                    folder not in FILES or not FILES[folder].fullmatch(leaf)
                ):
                    raise ValueError("unexpected slot filename")
                if shutil.disk_usage(stage).free < item.size + RESERVE:
                    raise RuntimeError("insufficient disk reserve")
                digest = hashlib.sha256()
                with (stage / name).open("xb") as out:
                    while data := stream.read(BLOCK):
                        out.write(data)
                        digest.update(data)
                        total += len(data)
                    out.flush()
                    os.fsync(out.fileno())
                checks[name] = digest.hexdigest()
        if not completed:
            raise ValueError("missing checksums")
        with pin(stage) as files:
            report = validate(files)
            if set(files) != set(checks):
                raise ValueError("slot layout mismatch")
        if os.path.lexists(destination):
            raise FileExistsError(destination)
        stage.rename(destination)
    return dict(report, files=len(checks), bytes=total)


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
        capture(args.capture, sys.stdout.buffer, pin_files=pin)
    else:
        print(json.dumps(restore(sys.stdin.buffer, args.restore)))
