"""Stream a private preview snapshot over SSH, or verify a decrypted copy."""

import argparse
import json
import os
from pathlib import Path
import secrets
import sqlite3
import sys
from contextlib import closing
from tempfile import TemporaryDirectory
from zipfile import ZIP_DEFLATED, ZipFile

FILES = ("control.db", "stats.db", "initial.used")
ROOT = Path("/var/lib/ta66web")


def check(directory):
    seed = json.loads((directory / "initial.used").read_bytes())
    source = {row["name"]: row["value"] for row in seed[0]}
    report = {}
    for name in FILES[:2]:
        with closing(
            sqlite3.connect((directory / name).as_uri() + "?mode=ro", uri=True)
        ) as db:
            if (
                db.execute("pragma integrity_check").fetchall() != [("ok",)]
                or db.execute("pragma foreign_key_check").fetchone()
            ):
                raise ValueError("SQLite integrity check failed")
            if name == "control.db":
                meta = dict(db.execute("select name,value from control_meta"))
                if (
                    meta["generation"] == source["generation"]
                    or meta["policy_revision"] < source["policy_revision"]
                ):
                    raise ValueError("Unexpected preview policy")
                if db.execute("select v from kv where k='seeded'").fetchone() != ("1",):
                    raise ValueError("Missing preview seed marker")
                report["revision"] = meta["policy_revision"]
                for table in ("mod_overrides", "blocked_domains", "index_requests"):
                    report[table] = db.execute(
                        f"select count(*) from {table}"
                    ).fetchone()[0]
            else:
                report["searches"] = db.execute(
                    "select coalesce(sum(searches),0) from metrics"
                ).fetchone()[0]
    return report


def capture(root, output):
    with TemporaryDirectory() as tmp:
        directory = Path(tmp).resolve()
        for name in FILES[:2]:
            with (
                closing(
                    sqlite3.connect((root / name).as_uri() + "?mode=ro", uri=True)
                ) as source,
                closing(sqlite3.connect(directory / name)) as dest,
            ):
                source.backup(dest, pages=256)
                dest.execute("pragma journal_mode=DELETE")
        (directory / "initial.used").write_bytes((root / "initial.used").read_bytes())
        check(directory)
        with ZipFile(output, "w", compression=ZIP_DEFLATED) as archive:
            for name in FILES:
                archive.write(directory / name, name)


def unpack(source, directory):
    with ZipFile(source) as archive:
        if tuple(archive.namelist()) != FILES:
            raise ValueError("Unexpected snapshot contents")
        for name in FILES:
            with (directory / name).open("xb") as target, archive.open(name) as item:
                while block := item.read(1024 * 1024):
                    target.write(block)
    return check(directory)


def restore(stream, destination=None):
    # The caller authenticates and decrypts first. Stage until both databases pass.
    if destination is not None and destination.exists():
        raise FileExistsError(destination)
    with TemporaryDirectory(dir=destination.parent if destination else None) as tmp:
        staging = Path(tmp).resolve()
        bundle = staging / "snapshot.zip"
        with bundle.open("xb") as out:
            while block := stream.read(1024 * 1024):
                out.write(block)
        data = staging / "data"
        data.mkdir(mode=0o700)
        report = unpack(bundle, data)
        if destination is not None:
            # The running store may have advanced beyond this backup. Reusing
            # its generation would let it skip newly reused sequence numbers.
            seed = json.loads((data / "initial.used").read_bytes())
            upstream = {r["name"]: r["value"] for r in seed[0]}["generation"]
            with closing(sqlite3.connect(data / "control.db")) as db, db:
                previous = dict(db.execute("SELECT name,value FROM control_meta"))[
                    "generation"
                ]
                while True:
                    fresh = secrets.randbelow(2**53 - 1) + 1
                    if fresh not in (upstream, previous):
                        break
                changed = db.execute(
                    "UPDATE control_meta SET value=? WHERE name='generation'", (fresh,)
                )
                if changed.rowcount != 1:
                    raise ValueError("Missing or ambiguous generation")
            report = check(data)
            report["generation_rotated"] = True
            data.rename(destination)
        return report


if __name__ == "__main__":
    os.umask(0o077)
    parser = argparse.ArgumentParser(description=__doc__)
    action = parser.add_mutually_exclusive_group(required=True)
    action.add_argument("--capture", action="store_true")
    action.add_argument("--verify", action="store_true")
    action.add_argument("--restore", type=Path, metavar="NEW_DIRECTORY")
    args = parser.parse_args()
    if args.capture:
        if sys.stdout.isatty():
            parser.error("pipe the snapshot to an encryptor")
        capture(ROOT, sys.stdout.buffer)
    else:
        print(json.dumps(restore(sys.stdin.buffer, args.restore)))
