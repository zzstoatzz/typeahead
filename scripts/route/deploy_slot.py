#!/usr/bin/env python3
"""Deploy one commit of main to the slot that is not serving.

The slots must end up on one commit. While they run different ones, the only
commit the standby may take is the one the serving slot runs, however far main
has moved since. Once they match, it takes the tip of main. A standby already
ahead of the serving slot is waiting for a flip and takes nothing. Anything
else needs `--override-commit`, which prints what it overrode.

The image is built from a temporary worktree of that commit, so the checkout
this runs in needs neither to be clean nor to be on it. The commit is recorded
in the image, where `/index/status` reports it, and is the image's label, which
every `store.heartbeat` names in `service_version`.
"""
import argparse
import http.client
import signal
import subprocess
import sys
import tempfile
import tomllib
from pathlib import Path

import slot_route as route

REPOSITORY = Path(__file__).resolve().parents[2]


def source_id():
    """The name both indexes' cursors carry. A commit from before fly.toml had it would resend slot B every document."""
    return tomllib.loads((REPOSITORY / 'deploy/slot/fly.toml').read_text())['env']['INDEX_SOURCE_ID']


def git(*args):
    return subprocess.run(['git', '-C', str(REPOSITORY), *args], check=True, capture_output=True, text=True).stdout.strip()


def descends(commit, ancestor):
    return subprocess.run(['git', '-C', str(REPOSITORY), 'merge-base', '--is-ancestor', ancestor, commit], capture_output=True).returncode == 0


def choose(origin, tip, override=None, *, get=route.http_get, on_main=None, ahead=descends):
    """The commit `origin` may take, and what was overridden to allow it."""
    on_main = route.commit_on_main if on_main is None else on_main
    serving = route.serving_route(get)['origin']
    if origin == serving:
        raise route.Refused(f'{origin} is serving; deploy to the other slot and flip')
    ours, theirs = (route.image_commit(route.observe(slot, get)) for slot in (origin, serving))
    problem = None
    if theirs is None:
        wanted, problem = None, 'the serving slot does not report the commit it runs, so the slots cannot be shown to match'
    elif ours == theirs:
        wanted = tip
    elif not on_main(theirs):
        wanted, problem = None, f'the serving slot runs {theirs}, which is not on main'
    elif ours and on_main(ours) and ahead(ours, theirs):
        wanted, problem = None, f'the standby already runs {ours}, newer than the {theirs} that is serving: flip to it, or to give it up name {theirs}'
    else:
        wanted = theirs
    if override is None:
        if problem:
            raise route.Refused(f'{problem}; name a commit of main with --override-commit')
        return wanted, []
    if not on_main(override):
        raise route.Refused(f'{override} is not on main; merge it first')
    if override == wanted:
        return wanted, []
    if problem is None:
        problem = (
            f'the slots match, so the standby would take the tip of main, {tip}'
            if ours == theirs
            else f'the serving slot runs {theirs} and the standby {ours or "an unreported commit"}, so the standby should take {theirs} first'
        )
    return override, [problem]


def deploy(app, commit, env=(), *, run=subprocess.run, get=route.http_get):
    with tempfile.TemporaryDirectory(prefix='typeahead-slot-') as temp:
        tree = str(Path(temp) / 'source')
        git('worktree', 'add', '--detach', tree, commit)
        try:
            fly = ['fly', 'deploy', tree, '--config', tree + '/deploy/slot/fly.toml', '-a', app]
            run([*fly, '--build-only', '--push', '--build-arg', 'COMMIT=' + commit, '--image-label', commit], check=True)
            if route.serving_route(get)['origin'] == f'https://{app}.fly.dev':
                raise route.Refused(f'{app} took the route while the image was building; nothing was deployed')
            run([*fly, '--image', f'registry.fly.io/{app}:{commit}', *(word for pair in ('INDEX_SOURCE_ID=' + source_id(), *env) for word in ('--env', pair))], check=True)
        finally:
            git('worktree', 'remove', '--force', tree)


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0], allow_abbrev=False)
    parser.add_argument('app', choices=['typeahead-slot-a', 'typeahead-slot-b'])
    parser.add_argument('--override-commit', metavar='COMMIT', help='a commit of main to deploy in place of the one the slots call for')
    parser.add_argument('--plan', action='store_true', help='say which commit would be deployed, and stop')
    parser.add_argument('-e', '--env', metavar='NAME=VALUE', action='append', default=[], help='set in the machine for this deploy only')
    args = parser.parse_args(argv)
    try:
        git('fetch', '--quiet', 'origin', 'main')
        tip = git('rev-parse', 'FETCH_HEAD')
        override = args.override_commit and git('rev-parse', '--verify', args.override_commit + '^{commit}')
        commit, overridden = choose(f'https://{args.app}.fly.dev', tip, override)
        for reason in overridden:
            print('overriding: ' + reason, file=sys.stderr)
        print(f'{args.app} takes {git("log", "-1", "--format=%h %s", commit)}', file=sys.stderr)
        if not args.plan:
            deploy(args.app, commit, args.env)
    except route.Refused as refusal:
        print('refused: ' + '; '.join(refusal.reasons), file=sys.stderr)
        return 1
    except (OSError, ValueError, http.client.HTTPException) as error:
        print(f'refused: could not read the route: {type(error).__name__}: {error}', file=sys.stderr)
        return 1
    except subprocess.CalledProcessError as error:
        print(error.stderr or f'{error.cmd[0]} exited {error.returncode}', file=sys.stderr)
        return 1
    return 0


if __name__ == '__main__':
    signal.signal(signal.SIGTERM, lambda *_: sys.exit(143))
    sys.exit(main())
