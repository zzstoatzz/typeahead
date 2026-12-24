#!/usr/bin/env -S PYTHONUNBUFFERED=1 uv run --script --quiet
# /// script
# requires-python = ">=3.12"
# dependencies = ["boto3>=1.36"]
# ///
"""Move the search route between the two store slots, with a conditional write to R2.

A slot is admitted on what it reports about itself, compared with the slot
that is serving now.

In the record a cutover writes, `previous` is the target that was serving when
the cutover was written: the slot a rollback returns to. A rollback restores
the whole record the cutover replaced, taken from the admission stored for the
routed slot, so that record's own `previous` comes back with it and a second
rollback undoes the cutover before.

    slot_route.py check    --origin URL --binary-sha256 HEX   reads only public endpoints
    slot_route.py cutover  --origin URL --binary-sha256 HEX   prints the plan
    slot_route.py cutover  --origin URL --binary-sha256 HEX --write
    slot_route.py rollback                                    prints the plan
    slot_route.py rollback --write
    slot_route.py standby  [--binary-sha256 HEX]              reads only public endpoints

`standby` says whether the store slot that is not serving could take the route
now, and exits 1 when it could not. `same_commit` is false while the two slots
run images of different commits, or one does not report its commit: the middle
of an upgrade and never its end. `same_binary` compares the search engine only,
so it stays true when just the store changed.

The slot that would take the route is always named: there is no default origin.

`check` and `cutover` refuse while the serving slot is not ready, because the
candidate is judged against it. `--serving-slot-unhealthy` is the failover
override for exactly that case; see `admit`.

`cutover` and `rollback` read INDEX_R2_ENDPOINT, INDEX_R2_BUCKET,
INDEX_R2_ACCESS_KEY_ID and INDEX_R2_SECRET_ACCESS_KEY.
"""
import argparse
import contextlib
import hashlib
import http.client
import json
import os
import re
import signal
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

ROUTE_KEY = 'control/search-routing.json'
ADMISSION_PREFIX = 'control/store-slot-admissions/'
SERVING_ROUTE = 'https://typeahead.waow.tech/slot/route'
PUBLIC_SEARCH = 'https://typeahead.waow.tech/xrpc/tech.waow.typeahead.searchActors'
FORMAT = 'tantivy-0.27-f32-did-expiry-v4'
STORE_POLICY = 'store-change-log-v1'
STORE_ORIGINS = ('https://typeahead-slot-a.fly.dev', 'https://typeahead-slot-b.fly.dev')
BUILD = re.compile(r'b[0-9]{10}-[A-Za-z0-9_-]+')
DIGEST = re.compile(r'[a-f0-9]{64}')
COMMIT = re.compile(r'[a-f0-9]{40}')
STRATEGIES = ('per-segment', 'global-merge')
FETCH_TIMEOUT_S = 10
TARGET_FIELDS = ('engine', 'origin', 'build_id', 'format', 'admission_sha256', 'binary_sha256', 'retrieval_strategy')
IDENTITY_HEADERS = {
    'build_id': 'x-typeahead-build',
    'format': 'x-typeahead-format',
    'binary_sha256': 'x-typeahead-binary-sha256',
    'retrieval_strategy': 'x-typeahead-retrieval-strategy',
}
# The ceilings on poll, policy and round age.
MAX_SYNC_LAG_S = 120
MAX_POLICY_AGE_S = 300
# The candidate's store must have taken a relay event this recently. The index
# keeps up with its store, so without this a store hours behind the network
# looks fit (slot B on 2026-12-08: sync lag 15 s, relay 4.8 h behind).
MAX_RELAY_AGE_S = 300
RELAY_CLOCK_SKEW_S = 60
# Two slots that follow the same network differ by what arrived in the last
# seconds. Further apart than this, one of them has lost or kept actors it
# should not have.
ACTOR_TOLERANCE_PERCENT = 2
MAX_BODY = 4 * 1024 * 1024
VERIFY_SECONDS = 60
WRITE_TRIES = 3
WRITE_PAUSE_SECONDS = 1.5  # R2 takes one write a second to an object and answers 429 to the rest


class Refused(Exception):
    def __init__(self, reasons, written=False):
        self.written = written
        self.reasons = [reasons] if isinstance(reasons, str) else list(reasons)
        super().__init__('; '.join(self.reasons))


class Conflict(Exception):
    """A conditional write lost: the object changed, or already exists."""


class Unanswered(Exception):
    """R2 gave no usable answer. A write may have landed all the same."""


def canonical(value):
    return json.dumps(value, sort_keys=True, separators=(',', ':')).encode()


def digest_json(value):
    return hashlib.sha256(canonical(value)).hexdigest()


def validate_target(target):
    if not isinstance(target, dict) or set(target) != set(TARGET_FIELDS):
        raise Refused('route target does not have exactly the routed fields')
    if (
        target['engine'] != 'tantivy'
        or target['origin'] not in STORE_ORIGINS
        or target['format'] != FORMAT
        or target['retrieval_strategy'] not in STRATEGIES
        or not isinstance(target['build_id'], str)
        or not BUILD.fullmatch(target['build_id'])
        or any(not isinstance(target[key], str) or not DIGEST.fullmatch(target[key]) for key in ('admission_sha256', 'binary_sha256'))
    ):
        raise Refused(f"route target is not a valid Tantivy target for {', '.join(STORE_ORIGINS)}")
    return target


def validate_record(record):
    """The routing record: version, current, and the previous target if there is one."""
    if not isinstance(record, dict) or record.get('version') != 1 or type(record['version']) is not int:
        raise Refused('routing record is not version 1')
    unknown = set(record) - {'version', 'current', 'previous'}
    if unknown:
        raise Refused(f"routing record carries fields this tool would drop: {', '.join(sorted(unknown))}")
    validate_target(record.get('current'))
    if record.get('previous') is not None:
        validate_target(record['previous'])
        if record['previous']['origin'] == record['current']['origin']:
            raise Refused('routing record names one slot as both current and previous')
    return record


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        raise ValueError('redirects are not followed')


def http_get(url):
    opener = urllib.request.build_opener(NoRedirect())
    request = urllib.request.Request(url, headers={'Accept': 'application/json', 'User-Agent': 'typeahead-store-slot-route/1'})
    try:
        with opener.open(request, timeout=5) as response:
            status, headers, raw = response.status, response.headers, response.read(MAX_BODY + 1)
    except urllib.error.HTTPError as error:
        status, headers, raw = error.code, error.headers, error.read(MAX_BODY + 1)
    if len(raw) > MAX_BODY:
        raise ValueError(f'{url} answered more than {MAX_BODY} bytes')
    return status, {key.lower(): value for key, value in headers.items()}, raw


def observe(origin, get=http_get):
    """/ready, /health and /index/status of one slot; a failed read is recorded, not raised."""
    seen = {}
    for name, path in (('ready', '/ready'), ('health', '/health'), ('status', '/index/status')):
        try:
            status, headers, raw = get(origin + path)
            body = json.loads(raw)
            if not isinstance(body, dict):
                raise ValueError('body is not a JSON object')
            seen[name] = {'http': status, 'headers': headers, 'body': body}
        except (OSError, ValueError, http.client.HTTPException) as error:
            seen[name] = {'http': None, 'headers': {}, 'body': {}, 'error': f'{type(error).__name__}: {error}'}
    return seen


def identity_reasons(label, seen, expected):
    """Every response must acknowledge the same engine, build, format, binary and strategy."""
    reasons = []
    for name in ('ready', 'health', 'status'):
        reply = seen[name]
        if reply['http'] != 200:
            reasons.append(f"{label} /{name} answered {reply.get('error') or reply['http']}")
            continue
        if reply['headers'].get('x-typeahead-engine') != 'tantivy':
            reasons.append(f'{label} /{name} does not acknowledge the tantivy engine')
        for key, header in IDENTITY_HEADERS.items():
            if reply['headers'].get(header) != expected[key]:
                reasons.append(f"{label} /{name} {header} is {reply['headers'].get(header)!r}, expected {expected[key]!r}")
    status = seen['status']['body']
    for key in ('build_id', 'format', 'binary_sha256', 'retrieval_strategy'):
        if seen['status']['http'] == 200 and status.get(key) != expected[key]:
            reasons.append(f'{label} /index/status {key} is {status.get(key)!r}, expected {expected[key]!r}')
    if seen['status']['http'] == 200 and status.get('engine') != 'tantivy':
        reasons.append(f'{label} /index/status engine is not tantivy')
    return reasons


def status_acknowledges(seen, expected):
    """Whether /index/status alone answered as the slot `expected` names."""
    reply = seen['status']
    return (
        reply['http'] == 200
        and reply['headers'].get('x-typeahead-engine') == 'tantivy'
        and reply['body'].get('engine') == 'tantivy'
        and all(reply['headers'].get(header) == expected[key] and reply['body'].get(key) == expected[key] for key, header in IDENTITY_HEADERS.items())
    )


def serving_slot_reasons(seen, target):
    """Why the serving slot is not healthy: empty when it is ready as the slot the record names."""
    reasons = identity_reasons('serving slot', seen, target)
    if seen['ready']['http'] == 200 and seen['ready']['body'].get('ready') is not True:
        reasons.append('serving slot /ready is not true')
    return reasons


def is_count(value):
    return type(value) is int and value >= 0


def image_commit(seen):
    """The commit a slot says its image was built from, or None."""
    commit = seen['status']['body'].get('commit')
    return commit if isinstance(commit, str) and COMMIT.fullmatch(commit) else None


def commit_on_main(commit):
    """Whether `commit` is on origin/main, fetched now."""
    repository = Path(__file__).resolve().parents[2]
    git = ['git', '-C', str(repository)]
    try:
        fetched = subprocess.run([*git, 'fetch', '--quiet', 'origin', 'main'], capture_output=True, text=True, timeout=FETCH_TIMEOUT_S)
        if fetched.returncode != 0:
            raise Refused(f'could not fetch origin/main to check the image commit: {fetched.stderr.strip()}')
        return subprocess.run([*git, 'merge-base', '--is-ancestor', commit, 'FETCH_HEAD'], capture_output=True).returncode == 0
    except (OSError, subprocess.TimeoutExpired) as error:
        raise Refused(f'could not fetch origin/main to check the image commit: {error}') from error


def admit(candidate_origin, candidate, serving_target, serving, binary_sha256, now, serving_unhealthy=False, rules_sha256=None, actor_count=None, plan_version=None):
    """Decide whether a store-fed slot may take the route from `serving_target`.

    Returns the candidate's route identity (everything but the admission
    digest) and the measured gates, or raises Refused with every reason.

    `serving_unhealthy` is the failover case: the serving slot is not required
    to be ready or to answer at all, and is refused if it is in fact healthy.
    Every gate on the candidate itself still applies. The comparisons with the
    serving slot are made when its /index/status still answers as the slot the
    record names, and skipped when it does not, which the gates record.

    `rules_sha256` is for an image that changes the moderation rules' source:
    the candidate must report exactly that hash, and is not required to match
    the serving slot's.

    `plan_version` is for an image that changes the query plan: the candidate
    must report exactly that plan version, and is not required to match the
    serving slot's.

    `actor_count` is for a slot whose accounts were removed or added on
    purpose: the candidate must hold that many within the tolerance, and is
    not required to match the serving slot's count.

    The candidate's image must have been built from a commit on main, so that
    a flip never puts a side branch in front of users. A failover skips this:
    any fit slot is better than a serving slot that is down.
    """
    reasons = []
    if candidate_origin not in STORE_ORIGINS:
        raise Refused(f'{candidate_origin} is not a store slot origin')
    if not isinstance(binary_sha256, str) or not DIGEST.fullmatch(binary_sha256):
        raise Refused('the expected binary sha256 must be 64 lowercase hex characters')
    validate_target(serving_target)
    if candidate_origin == serving_target['origin']:
        raise Refused(f'{candidate_origin} is already routed')

    serving_reasons = serving_slot_reasons(serving, serving_target)
    compared = True
    if not serving_unhealthy:
        reasons += serving_reasons
    elif not serving_reasons:
        raise Refused('the serving slot answers ready as the slot the record names; --serving-slot-unhealthy is only for a serving slot that does not')
    else:
        compared = status_acknowledges(serving, serving_target)
    theirs = serving['status']['body'] if compared else {}

    ours = candidate['status']['body']
    if ours.get('statistics_version') != 1:
        reasons.append('candidate lacks bounded statistics capability')
    build_id = ours.get('build_id')
    if not isinstance(build_id, str) or not BUILD.fullmatch(build_id):
        unanswered = candidate['status']
        if unanswered['http'] != 200:
            reasons.append(f"candidate /index/status answered {unanswered.get('error') or unanswered['http']}")
        raise Refused(reasons + ['candidate does not report a valid build id'])
    identity = {
        'engine': 'tantivy',
        'origin': candidate_origin,
        'build_id': build_id,
        'format': FORMAT,
        'binary_sha256': binary_sha256,
        'retrieval_strategy': serving_target['retrieval_strategy'],
    }
    reasons += identity_reasons('candidate', candidate, identity)

    commit = image_commit(candidate)
    if not serving_unhealthy:
        if commit is None:
            reasons.append('candidate does not report the commit its image was built from; deploy it with `just deploy-slot`')
        elif not commit_on_main(commit):
            reasons.append(f'candidate runs an image of {commit}, which is not on main; merge it first')

    if candidate['ready']['body'].get('ready') is not True:
        reasons.append('candidate /ready is not true')
    if candidate['health']['body'].get('ready') is not True:
        reasons.append('candidate /health is not ready')
    if ours.get('ready') is not True:
        reasons.append('candidate /index/status is not ready')

    for key in ('normalize_version', 'plan_version', 'pds_scope_version', 'pds_scope_policy'):
        if not ours.get(key):
            reasons.append(f'candidate does not report {key}')
        elif key == 'plan_version' and plan_version is not None:
            if ours[key] != plan_version:
                reasons.append(f'candidate plan_version is {ours[key]!r}, not the {plan_version!r} named with --plan-version')
        elif compared and ours.get(key) != theirs.get(key):
            reasons.append(f'{key} is {ours.get(key)!r} on the candidate and {theirs.get(key)!r} on the serving slot')

    config = ours.get('query_config') or {}
    if config.get('allow_partial') is not False or config.get('allow_stale') is not False:
        reasons.append('candidate answers from a partial or stale index')
    if type(config.get('max_sync_lag_s')) is not int or not 1 <= config['max_sync_lag_s'] <= MAX_SYNC_LAG_S:
        reasons.append(f'candidate does not bound its own sync lag at {MAX_SYNC_LAG_S} s or less')
    for key in ('full_source', 'import_complete', 'expiry_coverage_ready'):
        if ours.get(key) is not True:
            reasons.append(f'candidate {key} is not true')

    watermark = ours.get('watermark')
    lag = now - watermark if is_count(watermark) else None
    if lag is None or not 0 <= lag <= MAX_SYNC_LAG_S:
        reasons.append(f'candidate sync lag is {lag!r} s; the bound is {MAX_SYNC_LAG_S} s')

    cursor = ours.get('source_cursor')
    if not isinstance(cursor, dict):
        cursor = {}
    if cursor.get('source_policy') != STORE_POLICY or cursor.get('schema_version') != 1:
        reasons.append(f"candidate source policy is {cursor.get('source_policy')!r}, expected {STORE_POLICY!r}")
    if cursor.get('cycle') is not None:
        reasons.append('candidate is in the middle of a source cycle')
    if cursor.get('build_id') != build_id or cursor.get('snapshot_watermark') != ours.get('snapshot_watermark') or cursor.get('through') != watermark:
        reasons.append('candidate source cursor does not describe the index it serves')
    if not is_count(ours.get('source_observation_revision')) or ours['source_observation_revision'] < 1:
        reasons.append('candidate has applied no source observations')

    relay = ours.get('relay')
    relay_event_at = relay.get('source_event_at') if isinstance(relay, dict) else None
    relay_age = now - relay_event_at if is_count(relay_event_at) else None
    if relay_age is None:
        reasons.append('candidate does not report when its store last took a relay event')
    elif not -RELAY_CLOCK_SKEW_S <= relay_age <= MAX_RELAY_AGE_S:
        reasons.append(f'candidate store is {relay_age} s behind the relay; the bound is {MAX_RELAY_AGE_S} s')

    round_state = cursor.get('reconciliation')
    if not isinstance(round_state, dict):
        round_state = {}
    end, start = round_state.get('last_completed_at'), round_state.get('last_completed_started_at')
    floor = ours.get('snapshot_watermark')
    round_age = round_duration = None
    # The bridge reads every entry of the store's change log and starts a round
    # itself when it falls behind the log or finds the index diverged
    # (services/src/bridge/Bridge.zig), and runs none on a timer by default. So
    # the gate is that the index was reconciled against the store after the
    # snapshot it started from, and that no round is running now.
    if round_state.get('schema_version') != 1 or not is_count(end) or not is_count(start) or not is_count(floor) or not floor < start <= end <= now:
        reasons.append('candidate has not completed a reconciliation round against its store since its bootstrap')
    else:
        round_age, round_duration = now - end, end - start
    if round_state.get('phase') != 'idle':
        reasons.append(f"candidate is in the middle of a reconciliation round (phase {round_state.get('phase')!r})")

    policy = ours.get('moderation')
    if not isinstance(policy, dict):
        policy = {}
    their_policy = theirs.get('moderation')
    if not isinstance(their_policy, dict):
        their_policy = {}
    observed = policy.get('source_observed_at')
    policy_age = now - observed if is_count(observed) else None
    if any(policy.get(key) is not True for key in ('enabled', 'complete', 'fresh')) or policy_age is None or not 0 <= policy_age <= MAX_POLICY_AGE_S:
        reasons.append(f'candidate moderation policy is missing or stale (age {policy_age!r} s, bound {MAX_POLICY_AGE_S} s)')
    rules = policy.get('canonical_rules_source_sha256')
    if not isinstance(rules, str) or not DIGEST.fullmatch(rules):
        reasons.append('candidate does not report a moderation rules hash')
    elif rules_sha256 is not None:
        if rules != rules_sha256:
            reasons.append('candidate moderation rules are not the ones named with --rules-sha256')
    elif compared and rules != their_policy.get('canonical_rules_source_sha256'):
        reasons.append('moderation rules differ between the candidate and the serving slot')
    # A stale serving slot holds an old policy; only a fresh one is a fair comparison.
    policy_compared = compared and their_policy.get('fresh') is True
    if not isinstance(policy.get('sha256'), str) or not DIGEST.fullmatch(policy['sha256']):
        reasons.append('candidate does not report a moderation policy hash')
    elif policy_compared and policy['sha256'] != their_policy.get('sha256'):
        reasons.append('moderation policy differs between the candidate and the fresh serving slot')

    actors, their_actors = ours.get('actor_count'), theirs.get('actor_count')
    if not is_count(actors) or actors < 1:
        reasons.append(f'candidate holds {actors!r} actors')
    elif actor_count is not None:
        if not is_count(actor_count) or actor_count < 1:
            reasons.append('the count named with --actor-count must be a positive whole number')
        elif abs(actors - actor_count) * 100 > actor_count * ACTOR_TOLERANCE_PERCENT:
            reasons.append(f'candidate holds {actors!r} actors against {actor_count!r} named with --actor-count; the tolerance is {ACTOR_TOLERANCE_PERCENT}% either way')
    elif compared and (not is_count(their_actors) or abs(actors - their_actors) * 100 > their_actors * ACTOR_TOLERANCE_PERCENT):
        reasons.append(f'candidate holds {actors!r} actors against {their_actors!r} on the serving slot; the tolerance is {ACTOR_TOLERANCE_PERCENT}% either way')

    if reasons:
        raise Refused(reasons)
    gates = {
        'sync_lag_s': lag,
        'policy_age_s': policy_age,
        'relay_age_s': relay_age,
        'policy_sha256': policy['sha256'],
        'policy_compared_with_serving': policy_compared,
        'canonical_rules_source_sha256': rules,
        'rules_compared_with_serving': compared and rules_sha256 is None,
        'reconciliation_age_s': round_age,
        'reconciliation_duration_s': round_duration,
        'source_policy': STORE_POLICY,
        'source_id': cursor.get('source_id'),
        'source_cursor_sha256': digest_json(cursor),
        'source_observation_revision': ours['source_observation_revision'],
        'normalize_version': ours['normalize_version'],
        'plan_version': ours['plan_version'],
        'plan_compared_with_serving': compared and plan_version is None,
        'actor_count': actors,
        'serving_actor_count': their_actors,
        'actor_count_compared_with_serving': compared and actor_count is None,
        'serving_origin': serving_target['origin'],
        'serving_healthy': not serving_reasons,
        'serving_unhealthy_reasons': serving_reasons,
        'compared_with_serving': compared,
        'commit': commit,
        'commit_required_on_main': not serving_unhealthy,
        'serving_commit': image_commit(serving) if compared else None,
        'machine_id': candidate['status']['headers'].get('x-typeahead-machine-id'),
    }
    return identity, gates


def plan_cutover(record, candidate_origin, candidate, serving, binary_sha256, now, serving_unhealthy=False, rules_sha256=None, actor_count=None, plan_version=None):
    """The admission document and the record that would replace `record`."""
    validate_record(record)
    identity, gates = admit(candidate_origin, candidate, record['current'], serving, binary_sha256, now, serving_unhealthy, rules_sha256, actor_count, plan_version)
    admission = {
        'schema_version': 1,
        'kind': 'store-slot-route-admission',
        'admitted_at': now,
        'target': identity,
        'gates': gates,
        'prior_route': record,
    }
    target = {**identity, 'admission_sha256': digest_json(admission)}
    return admission, {'version': 1, 'current': validate_target(target), 'previous': record['current']}


def plan_rollback(record, admission, prior_slot):
    """The record that was routed before the cutover, if its slot still answers as it did."""
    validate_record(record)
    if (
        not isinstance(admission, dict)
        or admission.get('kind') != 'store-slot-route-admission'
        or digest_json(admission) != record['current']['admission_sha256']
    ):
        raise Refused('the stored admission does not match the routed store slot')
    prior = validate_record(admission.get('prior_route'))
    if prior['current'] != record.get('previous'):
        raise Refused('the stored prior route is not the one this record replaced')
    reasons = identity_reasons('prior slot', prior_slot, prior['current'])
    if prior_slot['ready']['body'].get('ready') is not True:
        reasons.append('prior slot /ready is not true')
    if reasons:
        raise Refused(reasons)
    return prior


def rollback_warnings(prior_slot):
    """What an operator should know about the image a rollback returns to. None of it stops one."""
    warnings = []
    commit = image_commit(prior_slot)
    if commit is None:
        warnings.append('the slot does not report the commit its image was built from, so it may not be on main')
    else:
        try:
            if not commit_on_main(commit):
                warnings.append(f'the slot runs {commit}, which is not on main')
        except Refused as refusal:
            warnings.append(f"could not tell whether {commit} is on main: {'; '.join(refusal.reasons)}")
    # /index/status reports mapped_files since the engine forgets closed files
    if 'mapped_files' not in prior_slot['status']['body']:
        warnings.append('the slot runs an engine that leaks about 3.5 KB a commit until its machine is out of memory; upgrade it soon')
    return warnings


def encode_record(record):
    return json.dumps(record, separators=(',', ':')).encode()


class R2:
    def __init__(self, environ):
        import boto3
        from botocore.config import Config

        missing = [name for name in ('INDEX_R2_ENDPOINT', 'INDEX_R2_BUCKET', 'INDEX_R2_ACCESS_KEY_ID', 'INDEX_R2_SECRET_ACCESS_KEY') if not environ.get(name)]
        if missing:
            raise Refused(f"unset: {', '.join(missing)}")
        self.bucket = environ['INDEX_R2_BUCKET']
        # boto3 sends a write again when its answer is lost, and reports the
        # second one's conflict with the first; `put_record` does its own.
        self.reads, self.writes = (
            boto3.client(
                's3',
                endpoint_url=environ['INDEX_R2_ENDPOINT'],
                region_name='auto',
                aws_access_key_id=environ['INDEX_R2_ACCESS_KEY_ID'],
                aws_secret_access_key=environ['INDEX_R2_SECRET_ACCESS_KEY'],
                config=Config(connect_timeout=5, read_timeout=10, retries={'total_max_attempts': attempts}),
            )
            for attempts in (3, 1)
        )

    def get(self, key):
        from botocore.exceptions import BotoCoreError, ClientError

        try:
            result = self.reads.get_object(Bucket=self.bucket, Key=key)
            try:
                raw = result['Body'].read(MAX_BODY + 1)
            finally:
                result['Body'].close()
        except ClientError as error:
            if error.response['Error']['Code'] in ('NoSuchKey', '404'):
                return None
            raise Unanswered(str(error)) from error
        except BotoCoreError as error:
            raise Unanswered(str(error)) from error
        if len(raw) > MAX_BODY:
            raise ValueError(f'{key} exceeds {MAX_BODY} bytes')
        return raw, result['ETag']

    def put(self, key, body, *, if_match=None, if_none_match=False):
        from botocore.exceptions import BotoCoreError, ClientError

        condition = {'IfNoneMatch': '*'} if if_none_match else {'IfMatch': if_match}
        try:
            result = self.writes.put_object(Bucket=self.bucket, Key=key, Body=body, ContentType='application/json', **condition)
        except ClientError as error:
            if error.response['Error']['Code'] in ('PreconditionFailed', '412'):
                raise Conflict(key) from None
            status = error.response['ResponseMetadata']['HTTPStatusCode']
            if 400 <= status < 500 and status != 429:
                raise Refused(f'R2 refused the write: {error}') from error
            raise Unanswered(str(error)) from error
        except BotoCoreError as error:
            raise Unanswered(str(error)) from error
        return result['ETag']


def read_record(store):
    found = store.get(ROUTE_KEY)
    if found is None:
        raise Refused('there is no routing record')
    raw, etag = found
    return json.loads(raw), etag


def acknowledges(headers, target):
    return headers.get('x-typeahead-engine') == 'tantivy' and all(headers.get(header) == target[key] for key, header in IDENTITY_HEADERS.items())


def routed(target, get=http_get):
    """'yes' once the public Worker names `target` and a search through it
    acknowledges that identity, 'rejected' if it cannot use the record at all."""
    try:
        status, _, raw = get(SERVING_ROUTE)
        # this reads R2 on every request, so it is the public Worker's verdict on
        # the record just written: it does not parse it, or cannot read it.
        if status == 503:
            return 'rejected'
        if status != 200 or json.loads(raw) != target:
            return 'pending'
        # the query is new each time, so no cache answers it
        status, headers, _ = get(f'{PUBLIC_SEARCH}?q=route{time.time_ns()}&limit=1')
        # with EMERGENCY_PROXY_BSKY set, Bluesky answers and no slot is named: ask the slot
        if status == 200 and 'x-typeahead-engine' not in headers:
            status, headers, _ = get(target['origin'] + '/search?q=zzstoatzz.io&limit=1')
    except (OSError, ValueError, http.client.HTTPException):
        return 'pending'
    return 'yes' if status == 200 and acknowledges(headers, target) else 'pending'


def refuse_unwatchable(before, get):
    """Refuse to write a record that this tool could not then see followed.
    A 503 is allowed: the public Worker cannot use the record there now, and
    writing a good one is the repair."""
    try:
        status, _, raw = get(SERVING_ROUTE)
        watchable = status == 503 or (status == 200 and json.loads(raw) == before['current'])
    except (OSError, ValueError, http.client.HTTPException) as error:
        raise Refused(f'{SERVING_ROUTE} could not be read ({type(error).__name__}), so a flip could not be checked; nothing was written') from error
    if not watchable:
        raise Refused(f'{SERVING_ROUTE} answered {status} and does not name the current slot, so a flip could not be checked; nothing was written')


def put_record(store, record, etag, sleep):
    """Write the routing record over the one `etag` names.

    A write without an answer may have landed, which the record itself shows,
    so it is read back before the write is tried again. A conflict on the first
    try is another writer's record, even one with the same bytes. After a write
    without an answer, a refusal or a conflict does not say that nothing landed.
    """
    body, unanswered = encode_record(record), None
    for left in reversed(range(WRITE_TRIES)):
        try:
            return store.put(ROUTE_KEY, body, if_match=etag)
        except Unanswered as error:
            unanswered = error
        except (Conflict, Refused):
            if unanswered is None:
                raise
        found = store.get(ROUTE_KEY)
        if found is not None and found[0] == body:
            return found[1]
        if found is None or found[1] != etag or not left:
            raise unanswered
        sleep(WRITE_PAUSE_SECONDS)


class Held:
    """Notes Ctrl-C, SIGTERM and a closed terminal instead of acting on them, from before the new
    record is written until it is confirmed or the prior one is back."""

    def __init__(self):
        self.stop = None

    def __enter__(self):
        self.handlers = {}
        if threading.current_thread() is threading.main_thread():
            for number in (signal.SIGINT, signal.SIGTERM, signal.SIGHUP):
                self.handlers[number] = signal.signal(number, self.note)
        return self

    def __exit__(self, *_):
        for number, handler in self.handlers.items():
            signal.signal(number, handler)

    def note(self, number, _):
        self.stop = signal.Signals(number).name
        with contextlib.suppress(OSError):  # the terminal, or a pipe such as `| tee`, may be gone
            os.write(2, b'stopping once the route is settled\n')


def restore(store, before, written, sleep):
    try:
        put_record(store, before, written, sleep)
    except Conflict:
        raise Refused(f'the record changed again before the prior one could be restored: see {SERVING_ROUTE} for the slot that serves', written=None) from None
    except (Unanswered, Refused) as error:
        raise Refused(f'the new record was not confirmed, and R2 did not confirm restoring the prior one ({error}): see {SERVING_ROUTE} for the slot that serves', written=None) from error


def switch(store, etag, before, after, *, get=http_get, sleep=time.sleep, clock=time.monotonic):
    """Write `after` over `before`, then put `before` back unless the public Worker is seen to follow."""
    refuse_unwatchable(before, get)
    with Held() as held:
        try:
            written = put_record(store, after, etag, sleep)
        except Conflict:
            raise Refused('the routing record changed while this was being decided; nothing was written') from None
        except Unanswered as error:
            raise Refused(f'R2 did not confirm the write ({error}): see {SERVING_ROUTE} for the slot that serves', written=None) from error
        verdict = 'pending'
        try:
            deadline = clock() + VERIFY_SECONDS
            while held.stop is None and (verdict := routed(after['current'], get)) == 'pending' and clock() < deadline:
                sleep(1)
        except BaseException as error:
            restore(store, before, written, sleep)
            raise Refused(f'stopped by {type(error).__name__} before the public Worker was seen to follow; the prior record was restored') from error
        if verdict == 'yes':
            return written
        restore(store, before, written, sleep)
        if verdict == 'rejected':
            raise Refused('the public Worker cannot use the new record (is the deployed one older than the store origin?); the prior record was restored')
        if held.stop is not None:
            raise Refused(f'stopped by {held.stop} before the public Worker was seen to follow; the prior record was restored')
        raise Refused('the public Worker did not follow the new record; the prior record was restored')


def cutover(store, candidate_origin, binary_sha256, *, write, serving_unhealthy=False, rules_sha256=None, actor_count=None, plan_version=None, now=None, get=http_get, **timing):
    record, etag = read_record(store)
    validate_record(record)
    now = int(time.time()) if now is None else now
    admission, after = plan_cutover(
        record, candidate_origin, observe(candidate_origin, get), observe(record['current']['origin'], get), binary_sha256, now, serving_unhealthy, rules_sha256, actor_count, plan_version
    )
    report = {'operation': 'cutover', 'written': False, 'expected_etag': etag, 'admission': admission, 'route': after}
    if not write:
        return report
    try:
        store.put(ADMISSION_PREFIX + after['current']['admission_sha256'] + '.json', canonical(admission), if_none_match=True)
    except Conflict:
        raise Refused('this exact admission was already recorded; run it again for a fresh one') from None
    report['etag'] = switch(store, etag, record, after, get=get, **timing)
    report['written'] = True
    return report


def rollback(store, *, write, get=http_get, **timing):
    record, etag = read_record(store)
    validate_record(record)
    found = store.get(ADMISSION_PREFIX + record['current']['admission_sha256'] + '.json')
    if found is None:
        raise Refused('no admission is stored for the routed store slot')
    admission = json.loads(found[0])
    if record.get('previous') is None:
        raise Refused('the routing record has no previous slot to return to')
    prior_slot = observe(record['previous']['origin'], get)
    prior = plan_rollback(record, admission, prior_slot)
    report = {'operation': 'rollback', 'written': False, 'warnings': rollback_warnings(prior_slot), 'expected_etag': etag, 'route': prior}
    if not write:
        return report
    report['etag'] = switch(store, etag, record, prior, get=get, **timing)
    report['written'] = True
    return report


def serving_route(get):
    status, _, raw = get(SERVING_ROUTE)
    if status != 200:
        raise Refused(f'{SERVING_ROUTE} answered {status}')
    return validate_target(json.loads(raw))


def standby(binary_sha256=None, *, rules_sha256=None, actor_count=None, plan_version=None, now=None, get=http_get):
    """Whether each store slot that is not serving could take the route right now.

    It runs the cutover's admission, as a failover when the serving slot is
    not healthy. Without `binary_sha256` a standby is expected to run the
    binary the serving slot's record names, which an operator read from that
    machine when it was admitted.
    """
    serving_target = serving_route(get)
    serving = observe(serving_target['origin'], get)
    serving_reasons = serving_slot_reasons(serving, serving_target)
    slots, binaries, commits = [], [], [image_commit(serving)]
    for origin in STORE_ORIGINS:
        if origin == serving_target['origin']:
            continue
        expected, source = binary_sha256, 'operator'
        if expected is None:
            expected, source = serving_target['binary_sha256'], 'serving route'
        try:
            observed = observe(origin, get)
            binaries.append(observed['status']['body'].get('binary_sha256'))
            commits.append(image_commit(observed))
            identity, gates = admit(origin, observed, serving_target, serving, expected, int(time.time()) if now is None else now, bool(serving_reasons), rules_sha256, actor_count, plan_version)
            slots.append({'origin': origin, 'fit': True, 'cutover_needs_serving_slot_unhealthy': bool(serving_reasons),
                          'binary_sha256_expected_from': source, 'target': identity, 'gates': gates})
        except Refused as refusal:
            slots.append({'origin': origin, 'fit': False, 'refused': refusal.reasons})
    return {
        'operation': 'standby', 'written': False, 'same_commit': commits[0] is not None and len(set(commits)) == 1, 'commits': {'serving': commits[0], 'standby': commits[1]},
        'same_binary': all(binary == serving_target['binary_sha256'] for binary in binaries),
        'fit': any(slot['fit'] for slot in slots), 'serving': serving_target,
        'serving_healthy': not serving_reasons, 'serving_unhealthy_reasons': serving_reasons, 'standby': slots,
    }


def check(candidate_origin, binary_sha256, *, serving_unhealthy=False, rules_sha256=None, actor_count=None, plan_version=None, now=None, get=http_get):
    serving_target = serving_route(get)
    now = int(time.time()) if now is None else now
    identity, gates = admit(candidate_origin, observe(candidate_origin, get), serving_target, observe(serving_target['origin'], get), binary_sha256, now, serving_unhealthy, rules_sha256, actor_count, plan_version)
    return {'operation': 'check', 'written': False, 'serving': serving_target, 'target': identity, 'gates': gates}


RULES_HELP = (
    "for an image that changes the moderation rules' source: the hash the candidate must report "
    '(canonical_source_sha256 in src/moderation-regexes.json), in place of matching the serving slot'
)

PLAN_HELP = (
    'for an image that changes the query plan: the plan_version the candidate must report, '
    'in place of matching the serving slot'
)

ACTORS_HELP = (
    'for a slot whose accounts were removed or added on purpose: the number the candidate must hold, '
    'within the tolerance, in place of matching the serving slot'
)


def build_parser():
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    commands = parser.add_subparsers(dest='command', required=True)
    for name in ('check', 'cutover'):
        command = commands.add_parser(name)
        command.add_argument('--origin', required=True, choices=STORE_ORIGINS, help='the store slot that would take the route')
        command.add_argument('--binary-sha256', required=True, help="the reader's sha256, read from the file on that slot's machine")
        command.add_argument(
            '--serving-slot-unhealthy', action='store_true',
            help='failover: admit the candidate although the serving slot is not ready or does not answer; refused when it is healthy',
        )
        command.add_argument('--rules-sha256', help=RULES_HELP)
        command.add_argument('--actor-count', type=int, help=ACTORS_HELP)
        command.add_argument('--plan-version', help=PLAN_HELP)
        if name == 'cutover':
            command.add_argument('--write', action='store_true')
    commands.add_parser('rollback').add_argument('--write', action='store_true')
    standby_command = commands.add_parser('standby')
    standby_command.add_argument(
        '--binary-sha256', help="the reader's sha256 a standby must run; by default the one the serving slot's record names"
    )
    standby_command.add_argument('--rules-sha256', help=RULES_HELP)
    standby_command.add_argument('--actor-count', type=int, help=ACTORS_HELP)
    standby_command.add_argument('--plan-version', help=PLAN_HELP)
    return parser


def main(argv=None, get=http_get, now=None):
    args = build_parser().parse_args(argv)
    try:
        if args.command == 'check':
            report = check(args.origin, args.binary_sha256, serving_unhealthy=args.serving_slot_unhealthy, rules_sha256=args.rules_sha256, actor_count=args.actor_count, plan_version=args.plan_version, now=now, get=get)
        elif args.command == 'standby':
            report = standby(args.binary_sha256, rules_sha256=args.rules_sha256, actor_count=args.actor_count, plan_version=args.plan_version, now=now, get=get)
        elif args.command == 'cutover':
            report = cutover(R2(os.environ), args.origin, args.binary_sha256, write=args.write, serving_unhealthy=args.serving_slot_unhealthy, rules_sha256=args.rules_sha256, actor_count=args.actor_count, plan_version=args.plan_version)
        else:
            report = rollback(R2(os.environ), write=args.write)
    except Refused as refusal:
        print(json.dumps({'operation': args.command, 'written': refusal.written, 'refused': refusal.reasons}, indent=2))
        return 1
    except Unanswered as error:
        print(json.dumps({'operation': args.command, 'written': False, 'refused': [f'R2 could not be read or did not answer: {error}']}, indent=2))
        return 1
    for warning in report.get('warnings', []):
        print('WARNING: ' + warning, file=sys.stderr)
    print(json.dumps(report, indent=2))
    return 0 if report.get('fit', True) else 1


if __name__ == '__main__':
    signal.signal(signal.SIGTERM, lambda *_: sys.exit(143))
    sys.exit(main())
