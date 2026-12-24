#!/usr/bin/env -S PYTHONUNBUFFERED=1 uv run --script --quiet
# /// script
# requires-python = ">=3.12"
# dependencies = ["httpx"]
# ///
"""
replay one fixed query sequence against a slot's own origin, so two builds on
the same machine can be compared.

requests start on a clock, not when the last one ends, so a slow slot cannot
slow the load down. the sequence is the same for the same seed. every run
refuses the slot that serves, and stops if the route moves to its target.

    ./scripts/replay.py run --url https://<standby app>.fly.dev --rates 5 20 --seconds 60 --out before.json
    ./scripts/replay.py run --url https://<standby app>.fly.dev --rates 20 40 80 160 --stop-refused 5 --out before-ramp.json
    ./scripts/replay.py compare before.json after.json
"""

import argparse
import asyncio
import json
import random
import sys
import time
from datetime import datetime, timezone

PUBLIC = "https://typeahead.waow.tech"
IDENTITY = ("x-typeahead-binary-sha256", "x-typeahead-build", "x-typeahead-machine-id", "x-typeahead-machine-version")

ONE_WORD = (
    "zzs zzstoatzz jay pfrazee ali paul si co aoc stream iame multip dan nate the emily "
    "a b c d e f g h i j k l m n o p q r s t u v w x y z fig phil alex bob car na sky bl "
    "sarah sam chris jordan mike anna boorkie kohari alice test bot news art dev music "
    "photographer designer engineer journalist tokyo berlin podcast crypto gaming andré café"
).split()
MULTI_WORD = [
    "strive gue", "fig aka", "nate kohari", "paul frazee", "justin fa", "the xqzwv", "a q z", "s e x j",
    "the of and to a", "emily nate paul jay dan", "news the photographer gaming berlin", "xqz wvk", "le la de do no so",
]


def sequence(n, seed, multi_share=0.2):
    """`n` queries with their group: the same ones for the same seed."""
    pick = random.Random(seed)
    return [("multi", pick.choice(MULTI_WORD)) if pick.random() < multi_share else ("one", pick.choice(ONE_WORD)) for _ in range(n)]


def percentile(values, fraction):
    ordered = sorted(values)
    return round(ordered[min(len(ordered) - 1, int(fraction * len(ordered)))], 1) if ordered else None


def engine_ms(header):
    for part in (header or "").split(","):
        name, _, rest = part.strip().partition(";")
        if name == "search" and rest.startswith("dur="):
            return float(rest[4:])
    return None


def summarize(rows):
    """Counts over every request; latency over the answered ones."""
    ok = [r for r in rows if r["status"] == 200]
    reasons = {}
    for r in rows:
        if r["status"] != 200:
            reasons[r["reason"]] = reasons.get(r["reason"], 0) + 1
    refused = sum(r["status"] == 503 for r in rows)
    out = {
        "requests": len(rows), "ok": len(ok), "refused": refused, "errors": len(rows) - len(ok) - refused,
        "refused_pct": round(100 * refused / len(rows), 2) if rows else None,
        "error_pct": round(100 * (len(rows) - len(ok)) / len(rows), 2) if rows else None, "reasons": reasons,
    }
    for key in ("client_ms", "engine_ms"):
        values = [r[key] for r in ok if r[key] is not None]
        out[key] = {"p50": percentile(values, .5), "p90": percentile(values, .9), "p99": percentile(values, .99), "max": percentile(values, 1)}
    return out


def check_target(url, seen, serving):
    """Why this target must not be loaded, or None."""
    if url.rstrip("/") == PUBLIC:
        return "the public Worker leads to the serving slot"
    if not seen.get("x-typeahead-machine-id"):
        return None if url.startswith("http://127.0.0.1:") else "the target does not name its machine"
    if seen["x-typeahead-machine-id"] == serving.get("x-typeahead-machine-id"):
        return "the target is the serving slot"
    return None


async def identity(client, url):
    response = await client.get(url + "/search", params={"q": "zzstoatzz.io", "limit": 1})
    if response.status_code != 200:
        raise SystemExit(f"{url} answered {response.status_code}")
    return {key: response.headers.get(key) for key in IDENTITY}


async def serving(client):
    response = await client.get(PUBLIC + "/slot/route")
    if response.status_code != 200:
        raise SystemExit(f"{PUBLIC}/slot/route answered {response.status_code}")
    return await identity(client, response.json()["origin"])


async def step(client, url, rate, seconds, seed, multi_share):
    rows = []

    async def one(group, q):
        started = time.perf_counter()
        try:
            response = await client.get(url + "/search", params={"q": q, "limit": 10})
            row = {"status": response.status_code, "reason": None, "engine_ms": engine_ms(response.headers.get("server-timing"))}
            if response.status_code != 200:
                row["reason"] = f"{response.status_code} {response.text[:120]}"
        except Exception as error:
            row = {"status": 0, "reason": type(error).__name__, "engine_ms": None}
        rows.append({"group": group, "q": q, "client_ms": 1000 * (time.perf_counter() - started), **row})

    begun = time.perf_counter()
    async with asyncio.TaskGroup() as tasks:
        for i, (group, q) in enumerate(sequence(int(rate * seconds), seed, multi_share)):
            await asyncio.sleep(max(0, begun + i / rate - time.perf_counter()))
            tasks.create_task(one(group, q))
    return rows


async def run(args):
    import httpx

    url = args.url.rstrip("/")
    limits = httpx.Limits(max_connections=500, max_keepalive_connections=500)
    headers = {"User-Agent": "typeahead-replay/1.0", "X-Client": "typeahead-ops"}
    async with httpx.AsyncClient(headers=headers, limits=limits, timeout=10) as client:
        async def guard():
            seen = await identity(client, url)
            reason = check_target(url, seen, await serving(client))
            if reason:
                raise SystemExit(f"refusing: {reason}")
            return seen

        target = await guard()
        status = (await client.get(url + "/index/status")).json()
        report = {"url": url, "target": target, "plan_version": status.get("plan_version"), "actor_count": status.get("actor_count"),
                  "seed": args.seed, "seconds": args.seconds, "multi_share": args.multi_share, "steps": []}
        print(f"{url}  binary {target['x-typeahead-binary-sha256']}  plan {report['plan_version']}")
        await step(client, url, 5, args.warm, args.seed + 1, args.multi_share)
        for rate in args.rates:
            if await guard() != target:
                raise SystemExit("stopping: the target changed during the run")
            at = datetime.now(timezone.utc).isoformat(timespec="seconds")
            rows = await step(client, url, rate, args.seconds, args.seed, args.multi_share)
            result = {"rate": rate, "at": at, "all": summarize(rows),
                      **{group: summarize([r for r in rows if r["group"] == group]) for group in ("one", "multi")}}
            report["steps"].append(result)
            print_step(result)
            if args.out:
                with open(args.out, "w") as out:
                    json.dump(report, out, indent=2)
            if result["all"]["error_pct"] >= args.stop_refused:
                print(f"stopping: {result['all']['error_pct']}% failed at {rate}/s")
                break
            await asyncio.sleep(args.rest)


def print_step(result):
    for group in ("all", "one", "multi"):
        s = result[group]
        e, c = s["engine_ms"], s["client_ms"]
        print(f"{result['rate']:>5}/s {group:5} n={s['requests']:<6} engine p50 {e['p50']} p99 {e['p99']}  client p50 {c['p50']} p99 {c['p99']}  refused {s['refused_pct']}%  errors {s['errors']}")


def compare(before, after):
    """One line for each rate and group both runs have, before -> after."""
    for key in ("seed", "seconds", "multi_share"):
        if before[key] != after[key]:
            raise SystemExit(f"the runs differ in {key}: {before[key]} and {after[key]}")
    lines = [f"{side}: binary {r['target']['x-typeahead-binary-sha256']} plan {r['plan_version']} machine {r['target']['x-typeahead-machine-id']}"
             for side, r in (("before", before), ("after", after))]
    later = {s["rate"]: s for s in after["steps"]}
    for first in before["steps"]:
        second = later.get(first["rate"])
        for group in ("all", "one", "multi") if second else ():
            a, b = first[group], second[group]
            cells = [f"{side} p{p} {a[side + '_ms'][f'p{p}']} -> {b[side + '_ms'][f'p{p}']}" for side in ("engine", "client") for p in (50, 99)]
            lines.append(f"{first['rate']:>5}/s {group:5} " + "  ".join(cells) + f"  refused {a['refused_pct']}% -> {b['refused_pct']}%  errors {a['errors']} -> {b['errors']}")
    return lines


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    commands = parser.add_subparsers(dest="command", required=True)
    runner = commands.add_parser("run")
    runner.add_argument("--url", required=True, help="the standby's own origin")
    runner.add_argument("--rates", type=float, nargs="+", default=[5, 20], help="requests a second, one step each")
    runner.add_argument("--seconds", type=float, default=60, help="length of a step")
    runner.add_argument("--warm", type=float, default=30, help="seconds at 5/s before the first step, not reported")
    runner.add_argument("--rest", type=float, default=10, help="seconds between steps")
    runner.add_argument("--multi-share", type=float, default=0.2, help="share of multi-word queries")
    runner.add_argument("--stop-refused", type=float, default=5, help="stop the ramp once this percent failed")
    runner.add_argument("--seed", type=int, default=7)
    runner.add_argument("--out")
    differ = commands.add_parser("compare")
    differ.add_argument("before")
    differ.add_argument("after")
    args = parser.parse_args()
    if args.command == "run":
        asyncio.run(run(args))
    else:
        with open(args.before) as a, open(args.after) as b:
            print("\n".join(compare(json.load(a), json.load(b))))


if __name__ == "__main__":
    sys.exit(main())
