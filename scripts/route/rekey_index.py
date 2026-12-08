#!/usr/bin/env -S uv run --no-project
"""Rewrite a standby's index under a new query plan with the slot stopped, then restore its supervisor.

`start` stops the standby's processes and launches the rekey detached on the
machine; `finish` reads its result and restores the supervisor, after a failure
too, as long as an index is in place.
"""
import argparse
import json
import os
import tempfile

import initialize_statistics as offline
import slot_route as route

DATA = '/data/tantivy'
SUPERVISE = ['/app/supervise']
IDLE = ['/bin/sleep', 'infinity']
# fly ssh console splits -C into words without a shell, and a child of the
# session dies with it, and one that keeps the session's output open holds the
# session: write one line to a script, then run it in its own session, detached.
SCRIPT = (
    f'cd {DATA} || exit 1; rm -f rekey.exit; '
    f'/app/typeahead-tantivy rekey --data {DATA} --acknowledge-offline true --writer-memory-mb 256 '
    f'>rekey.out 2>rekey.log; echo $? >rekey.exit'
)


def status(app, machine):
    return json.loads(offline.run(['fly', 'machine', 'status', machine, '-a', app, '--display-config']))


def update(app, machine, config):
    with tempfile.TemporaryDirectory(prefix='typeahead-rekey-') as temp:
        path = os.path.join(temp, 'config.json')
        with open(path, 'w', opener=lambda p, f: os.open(p, f, 0o600)) as output:
            json.dump(config, output)
        offline.run(['fly', 'machine', 'update', machine, '-a', app, '--machine-config', path, '--skip-health-checks', '--yes'])


def shell(app, machine, command):
    return offline.run(['fly', 'ssh', 'console', '-a', app, '--machine', machine, '-C', f'sh -c {json.dumps(command)}'])


def slot(app):
    origin = 'https://' + app + '.fly.dev'
    if origin not in route.STORE_ORIGINS:
        raise route.Refused('not a store slot')
    offline.guard(origin)
    return origin


def start(app, machine, write=False):
    origin = slot(app)
    config = status(app, machine)
    if config.get('init', {}).get('cmd') not in (None, [], SUPERVISE):
        raise route.Refused('machine has an unexpected command override')
    if not write:
        return {'operation': 'rekey-start', 'app': app, 'machine': machine, 'written': False}
    config.setdefault('init', {})['cmd'] = IDLE
    update(app, machine, config)
    offline.guard(origin)
    shell(app, machine, f"printf '%s' '{SCRIPT}' >{DATA}/rekey.sh")
    shell(app, machine, f'setsid -f sh {DATA}/rekey.sh </dev/null >/dev/null 2>&1')
    return {'operation': 'rekey-start', 'app': app, 'machine': machine, 'written': True,
            'next': f'rekey_index.py finish --app {app} --machine {machine}'}


def finish(app, machine):
    slot(app)
    config = status(app, machine)
    if config.get('init', {}).get('cmd') != IDLE:
        raise route.Refused('machine is not idle for a rekey')
    exit_code = shell(app, machine, f'cat {DATA}/rekey.exit 2>/dev/null || echo running').strip()
    if exit_code == 'running':
        return {'operation': 'rekey-finish', 'app': app, 'finished': False,
                'log': shell(app, machine, f'tail -3 {DATA}/rekey.log').splitlines()}
    if shell(app, machine, f'test -f {DATA}/index/meta.json && echo present || echo missing').strip() != 'present':
        raise route.Refused(f'no index at {DATA}/index after the rekey (exit {exit_code}); the supervisor stays stopped')
    result = None
    if exit_code == '0':
        result = json.loads(shell(app, machine, f'cat {DATA}/rekey.out'))
    config['init']['cmd'] = SUPERVISE
    update(app, machine, config)
    if status(app, machine) != config:
        raise route.Refused('standby supervisor/config did not restore; stop and inspect it')
    if exit_code != '0':
        raise route.Refused(f'rekey exited {exit_code}; the old index is in place and the supervisor restored. '
                            f'read {DATA}/rekey.log')
    return {'operation': 'rekey-finish', 'app': app, 'finished': True,
            'plan_version': result['plan_version'], 'actor_count': result['actor_count']}


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument('step', choices=['start', 'finish'])
    parser.add_argument('--app', choices=['typeahead-slot-a', 'typeahead-slot-b'], required=True)
    parser.add_argument('--machine', required=True)
    parser.add_argument('--write', action='store_true', help='start only: stop the standby and launch the rekey')
    args = parser.parse_args()
    try:
        report = start(args.app, args.machine, args.write) if args.step == 'start' else finish(args.app, args.machine)
    except route.Refused as refusal:
        report = {'operation': 'rekey-' + args.step, 'refused': refusal.reasons}
    print(json.dumps(report, indent=2))
