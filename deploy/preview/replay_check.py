# /// script
# requires-python = ">=3.11"
# dependencies = ["cbor2>=5.6,<7", "websockets>=14,<18"]
# ///
"""Check the saved relay sequence on an offline restored actor store."""

import argparse
import json
from io import BytesIO

import cbor2
from websockets.sync.client import connect


def check(cursor, frame):
    decoder = cbor2.CBORDecoder(BytesIO(frame))
    header = decoder.decode()
    event = decoder.decode()
    if header.get("op") != 1 or header.get("t") not in (
        "#commit",
        "#account",
        "#identity",
        "#sync",
    ):
        raise ValueError("expected a sequenced relay event")
    seq = event.get("seq")
    if type(seq) is not int or seq != cursor:
        raise ValueError(f"relay did not replay requested sequence {cursor}, got {seq}")
    return {"sequence": seq, "time": event["time"]}


def probe(cursor):
    if type(cursor) is not int or cursor <= 0:
        raise ValueError("expected positive saved relay cursor")
    url = "wss://bsky.network/xrpc/com.atproto.sync.subscribeRepos?cursor=" + str(
        cursor
    )
    with connect(
        url, open_timeout=8, close_timeout=1, max_queue=1, max_size=5_000_000
    ) as ws:
        return check(cursor, ws.recv(timeout=6))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "cursor",
        type=int,
        help="relay.cursor from the offline restored store's /health",
    )
    print(json.dumps(probe(parser.parse_args().cursor)))
