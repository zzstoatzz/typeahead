#!/usr/bin/env python3
"""Deploy one commit of main to the slot that is not serving.

The slots must end up on one commit. While they run different ones, the only
commit the standby may take is the one the serving slot runs, however far main
has moved since. Once they match, it takes the tip of main. Anything else needs
`--override-commit`, which prints what it overrode.

The image is built from a temporary worktree of that commit, so the checkout
this runs in needs neither to be clean nor to be on it. The commit is recorded
in the image, where `/index/status` reports it, and is the image's label, which
every `store.heartbeat` names in `service_version`.
"""
import argparse
import subprocess
import sys
import tempfile
from pathlib import Path

import slot_route as route

REPOSITORY = Path(__file__).resolve().parents[2]


def git(*args):
    return subprocess.run(['git', '-C', str(REPOSITORY), *args], check=True, capture_output=True, text=True).stdout.strip()


def choose(origin, tip, override=None, *, get=route.http_get, on_main=None):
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
    elif on_main(theirs):
        wanted = theirs
    else:
        wanted, problem = None, f'the serving slot runs {theirs}, which is not on main'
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


def deploy(app, commit, arguments, run=subprocess.run):
    with tempfile.TemporaryDirectory(prefix='typeahead-slot-') as temp:
        tree = str(Path(temp) / 'source')
        git('worktree', 'add', '--detach', tree, commit)
        try:
            run(['fly', 'deploy', tree, '--config', tree + '/deploy/slot/fly.toml', '-a', app,
                 '--build-arg', 'COMMIT=' + commit, '--image-label', commit, *arguments], check=True)
        finally:
            git('worktree', 'remove', '--force', tree)


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0], allow_abbrev=False, epilog='other arguments go to `fly deploy`')
    parser.add_argument('app', choices=['typeahead-slot-a', 'typeahead-slot-b'])
    parser.add_argument('--override-commit', metavar='COMMIT', help='a commit of main to deploy in place of the one the slots call for')
    parser.add_argument('--plan', action='store_true', help='say which commit would be deployed, and stop')
    args, arguments = parser.parse_known_args(argv)
    try:
        git('fetch', '--quiet', 'origin', 'main')
        tip = git('rev-parse', 'FETCH_HEAD')
        override = args.override_commit and git('rev-parse', '--verify', args.override_commit + '^{commit}')
        commit, overridden = choose(f'https://{args.app}.fly.dev', tip, override)
        for reason in overridden:
            print('overriding: ' + reason, file=sys.stderr)
        print(f'{args.app} takes {git("log", "-1", "--format=%h %s", commit)}', file=sys.stderr)
        if not args.plan:
            deploy(args.app, commit, arguments)
    except route.Refused as refusal:
        print('refused: ' + '; '.join(refusal.reasons), file=sys.stderr)
        return 1
    except subprocess.CalledProcessError as error:
        print(error.stderr or f'{error.cmd[0]} exited {error.returncode}', file=sys.stderr)
        return 1
    return 0


if __name__ == '__main__':
    sys.exit(main())
