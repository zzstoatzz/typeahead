"""Bounded local health checks. Report failures to the journal, never mutate data."""

import json
import math
import os
import re
import shutil
import sqlite3
import stat
import time
from contextlib import closing
from http.client import HTTPException
from pathlib import Path
from urllib.error import HTTPError
from urllib.parse import urlsplit
from urllib.request import Request, urlopen

ROOT = Path("/var/lib/ta66web")
HOST = urlsplit(
    json.loads(Path(__file__).with_name("site.json").read_text())["origin"]
).hostname


def last_pair(backups):
    controls = {f.name[8:] for f in backups.glob("control-*.db") if f.stat().st_size}
    times = []
    for f in backups.glob("stats-*.db"):
        if f.name[6:] in controls and f.stat().st_size:
            times.append(
                min(
                    f.stat().st_mtime,
                    (backups / ("control-" + f.name[6:])).stat().st_mtime,
                )
            )
    return max(times, default=0)


def check(now, free, pair, health, metrics, eval_check):
    alerts = []
    if free < 15 * 1024**3:
        alerts.append("disk")
    if not 0 <= now - pair < 90 * 60:
        alerts.append("backup")
    if not eval_check or not 0 <= now - eval_check < 3 * 3600:
        alerts.append("evaluation_import")
    if health.get("ok") is not True or health.get("probe_ok") is not True:
        alerts.append("search")
    if health.get("graph_ready") is not True:
        alerts.append("graph")
    if not 0 <= now - health.get("checked_at", 0) < 20:
        alerts.append("poll")
    for field in (
        "marco_store_bad_pages",
        "marco_segment_errors_total",
        "marco_checkpoint_errors_total",
    ):
        values = [
            float(line.split()[-1])
            for line in metrics.splitlines()
            if line.startswith((field + " ", field + "{"))
        ]
        # Checkpoint counters are absent until a checkpoint has run.
        if (not values and field != "marco_checkpoint_errors_total") or any(
            v != 0 for v in values
        ):
            alerts.append(field)
    return dict(
        alerts=alerts,
        free_gib=round(free / 1024**3, 1),
        backup_age_s=math.floor(now - pair),
        **{
            k: health.get(k)
            for k in (
                "graph_lag_s",
                "index_lag_s",
                "relay_lag_s",
                "actor_count",
                "policy_revision",
            )
        },
    )


def nonempty_file(path):
    try:
        info = path.lstat()
    except FileNotFoundError:
        return False
    return stat.S_ISREG(info.st_mode) and info.st_size > 0


def graph_files(root, now):
    # A checkpoint or compaction may replace the manifest and retire files
    # while we scan. Only report against one stable generation.
    manifest = root / "manifest.json"
    for _ in range(3):
        raw = manifest.read_bytes()
        m = json.loads(raw)
        files = ["directory.marco"]
        for shard in m["shards"].values():
            if isinstance(shard, str):
                files.append(shard)
            else:
                files.extend([shard["base"], *shard["patches"]])
        alerts = []
        if not m["shards"] or any(
            Path(name).name != name or not nonempty_file(root / name) for name in files
        ):
            alerts.append("graph_files")
        cutoff = m["segment"]
        segments = {
            int(hit[1]): name
            for name in os.listdir(root)
            if (hit := re.fullmatch(r"seg-([0-9]+)\.marco", name))
            and int(hit[1]) > cutoff
        }
        end = max(segments, default=cutoff)
        if len(segments) != end - cutoff:
            alerts.append("graph_segment_gap")
        try:
            stamp = (
                (root / segments[end]).stat().st_mtime
                if segments
                else manifest.stat().st_mtime
            )
        except FileNotFoundError:
            continue
        if raw != manifest.read_bytes():
            continue
        age = int(now - m["written_ms"] / 1000)
        lag = int(now - stamp)
        if age > 25 * 3600 or age < -5:
            alerts.append("graph_checkpoint_age")
        if lag > 120 or lag < -5:
            alerts.append("graph_segment_age")
        return {
            "checkpoint": m["checkpoint"],
            "checkpoint_age_s": age,
            "segment_age_s": lag,
            "replay_segments": len(segments),
        }, alerts
    raise RuntimeError("unstable graph snapshot")


def evaluation_age(path, now):
    with closing(
        sqlite3.connect(path.as_uri() + "?mode=ro", uri=True, timeout=2)
    ) as db:
        row = db.execute(
            "SELECT v FROM kv WHERE k=?", ("evaluation:index:v1",)
        ).fetchone()
    runs = json.loads(row[0])["runs"] if row else []
    if not runs:
        return None
    return math.floor(now - runs[0]["startedAt"] / 1000)


def probe(name):
    try:
        return urlopen(
            Request(
                "http://127.0.0.1:18688/health/" + name,
                headers={"Host": HOST, "X-Client": "typeahead-ops"},
            ),
            timeout=4,
        )
    except HTTPError as error:
        return error


def publish(root, ok, now):
    temp = root / "status.tmp"
    temp.write_text(json.dumps({"ok": ok, "checked_at": int(now)}))
    temp.replace(root / "status.json")


def vault_alerts(path, now):
    if not path.is_file():
        return ["vault_missing"]
    times = json.loads(path.read_text())
    return [
        "vault_" + name
        for name, hours in [("gateway", 2), ("full", 26)]
        if not 0 <= now - times[name] < hours * 3600
    ]


def main():
    with probe("freshness") as r:
        health = json.load(r)
        if r.status != 200:
            health["ok"] = False
    with urlopen("http://127.0.0.1:17302/metrics", timeout=4) as r:
        metrics = r.read(2**20).decode()
    marker = ROOT / "eval.checked"
    report = check(
        time.time(),
        min(shutil.disk_usage(p).free for p in [ROOT, Path("/data/snap")]),
        last_pair(ROOT / "backups"),
        health,
        metrics,
        marker.stat().st_mtime if marker.exists() else 0,
    )
    for name, field, expected in [("control", "ok", True), ("search", "state", "ok")]:
        with probe(name) as r:
            if r.status != 200 or json.load(r).get(field) != expected:
                report["alerts"].append(name + "_health")
    age = evaluation_age(ROOT / "stats.db", time.time())
    report["evaluation_age_s"] = age
    if age is None or not 0 <= age < 30 * 3600:
        report["alerts"].append("evaluation_publication")
    if Path("/etc/ta66-vault.env").is_file():
        report["alerts"].extend(
            vault_alerts(Path("/run/ta66-vault/status.json"), time.time())
        )
    graph, alerts = graph_files(Path("/data/snap"), time.time())
    report.update(graph)
    report["alerts"].extend(alerts)
    print(json.dumps(report))
    return bool(report["alerts"])


if __name__ == "__main__":
    try:
        failed = main()
        publish(Path("/run/ta66-monitor"), not failed, time.time())
        raise SystemExit(failed)
    except (
        OSError,
        sqlite3.Error,
        HTTPException,
        ValueError,
        KeyError,
        TypeError,
        RuntimeError,
        AttributeError,
        OverflowError,
    ) as exc:
        print(json.dumps({"alerts": ["probe_failed"], "error": type(exc).__name__}))
        publish(Path("/run/ta66-monitor"), False, time.time())
        raise SystemExit(1) from None
