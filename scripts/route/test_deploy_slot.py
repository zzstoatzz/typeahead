import contextlib
import http.client
import io
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import deploy_slot
import slot_route as route

SLOT_A, SLOT_B = route.STORE_ORIGINS
OLD, NEW, TIP, SIDE = 'a' * 40, 'b' * 40, 'c' * 40, 'd' * 40


class Choice(unittest.TestCase):
    def choose(self, standby, serving, override=None, origin=SLOT_B):
        commits = {SLOT_A: serving, SLOT_B: standby}
        with patch.object(route, 'serving_route', return_value={'origin': SLOT_A}), \
             patch.object(route, 'observe', side_effect=lambda slot, get: {'status': {'body': {'commit': commits[slot]}}}):
            return deploy_slot.choose(origin, TIP, override, on_main=lambda commit: commit in (OLD, NEW, TIP), ahead=lambda commit, ancestor: commit > ancestor)

    def refused(self, fragment, *args, **kwargs):
        with self.assertRaises(route.Refused) as caught:
            self.choose(*args, **kwargs)
        self.assertIn(fragment, caught.exception.reasons[0])

    def test_matching_slots_take_the_tip_of_main(self):
        self.assertEqual(self.choose(OLD, OLD), (TIP, []))

    def test_after_a_flip_the_old_slot_takes_the_serving_commit_although_main_moved(self):
        self.assertEqual(self.choose(OLD, NEW), (NEW, []))
        self.assertEqual(self.choose(None, NEW), (NEW, []))
        self.assertEqual(self.choose(OLD, NEW, override=NEW), (NEW, []))

    def test_another_commit_needs_the_override_which_says_what_it_overrode(self):
        commit, reasons = self.choose(OLD, NEW, override=TIP)
        self.assertEqual(commit, TIP)
        self.assertIn(f'should take {NEW} first', reasons[0])
        commit, reasons = self.choose(OLD, OLD, override=NEW)
        self.assertEqual(commit, NEW)
        self.assertIn('tip of main', reasons[0])

    def test_a_serving_slot_without_a_commit_on_main_needs_the_override(self):
        self.refused('does not report the commit', None, None)
        self.refused('not on main', OLD, SIDE)
        self.assertEqual(self.choose(None, None, override=TIP)[0], TIP)
        self.assertEqual(self.choose(OLD, SIDE, override=TIP)[0], TIP)

    def test_a_commit_off_main_is_refused_with_the_override_too(self):
        self.refused('not on main', OLD, NEW, override=SIDE)

    def test_a_standby_waiting_for_its_flip_is_not_put_back(self):
        self.refused('flip to it', NEW, OLD)
        self.assertEqual(self.choose(NEW, OLD, override=TIP)[0], TIP)
        self.assertEqual(self.choose(NEW, OLD, override=OLD)[0], OLD)

    def test_the_serving_slot_is_refused(self):
        self.refused('is serving', OLD, OLD, origin=SLOT_A)
        self.refused('is serving', OLD, OLD, origin=SLOT_A, override=TIP)


class Descends(unittest.TestCase):
    def test_only_the_later_commit_descends(self):
        with tempfile.TemporaryDirectory() as temp, patch.object(deploy_slot, 'REPOSITORY', temp):
            deploy_slot.git('init', '--quiet')
            tree = deploy_slot.git('write-tree')
            who = ('-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit-tree', tree, '-m', 'x')
            first = deploy_slot.git(*who)
            second = deploy_slot.git(*who, '-p', first)
            self.assertTrue(deploy_slot.descends(second, first))
            self.assertFalse(deploy_slot.descends(first, second))


class Deploy(unittest.TestCase):
    def setUp(self):
        self.head = deploy_slot.git('rev-parse', 'HEAD')
        self.before = deploy_slot.git('worktree', 'list')
        self.calls = []

    def fly(self, args, check):
        built = subprocess.run(['git', '-C', args[2], 'rev-parse', 'HEAD'], check=True, capture_output=True, text=True).stdout.strip()
        self.calls.append((args, built))

    def deploy(self, serving, run=None):
        with patch.object(route, 'serving_route', return_value={'origin': serving}):
            deploy_slot.deploy('typeahead-slot-b', self.head, ['A=1'], run=run or self.fly)

    def test_the_image_is_built_from_the_commit_and_deployed_to_the_app(self):
        self.deploy(SLOT_A)
        (build, built), (release, _) = self.calls
        self.assertEqual(built, self.head)
        self.assertIn('--build-only', build)
        self.assertEqual(build[build.index('--build-arg') + 1], 'COMMIT=' + self.head)
        self.assertEqual(build[build.index('--image-label') + 1], self.head)
        self.assertNotIn('--build-only', release)
        self.assertEqual(release[release.index('--image') + 1], 'registry.fly.io/typeahead-slot-b:' + self.head)
        self.assertEqual(release[-4:], ['--env', 'INDEX_SOURCE_ID=typeahead-slot-a-store', '--env', 'A=1'])
        for args in (build, release):
            self.assertEqual(args[args.index('-a') + 1], 'typeahead-slot-b')
            self.assertEqual(args[args.index('--config') + 1], args[2] + '/deploy/slot/fly.toml')
        self.assertEqual(deploy_slot.git('worktree', 'list'), self.before)

    def test_a_commit_without_the_source_name_is_deployed_with_it(self):
        def fly(args, check):
            config = Path(args[args.index('--config') + 1])
            config.write_text(''.join(line for line in config.read_text().splitlines(True) if 'INDEX_SOURCE_ID' not in line))
            self.fly(args, check)
        self.deploy(SLOT_A, fly)
        self.assertIn('INDEX_SOURCE_ID=typeahead-slot-a-store', self.calls[1][0])

    def test_a_slot_that_took_the_route_during_the_build_is_left_alone(self):
        with self.assertRaises(route.Refused):
            self.deploy(SLOT_B)
        self.assertEqual(len(self.calls), 1)

    def test_a_failed_build_leaves_no_worktree(self):
        def fails(args, check):
            raise subprocess.CalledProcessError(1, args)
        with self.assertRaises(subprocess.CalledProcessError):
            self.deploy(SLOT_A, fails)
        self.assertEqual(deploy_slot.git('worktree', 'list'), self.before)


class Main(unittest.TestCase):
    def main(self, *argv, choice=None, app='typeahead-slot-b'):
        def git(*args):
            return NEW if args[0] == 'rev-parse' and args[-1].startswith(NEW) else TIP
        with patch.object(deploy_slot, 'git', side_effect=git), patch.object(deploy_slot, 'choose', side_effect=choice or [(TIP, [])]) as choose, \
             patch.object(deploy_slot, 'deploy') as deploy, contextlib.redirect_stderr(io.StringIO()):
            return deploy_slot.main([app, *argv]), choose, deploy

    def test_the_chosen_commit_goes_to_the_named_app(self):
        for app in ('typeahead-slot-a', 'typeahead-slot-b'):
            code, choose, deploy = self.main('-e', 'A=1', '--override-commit', NEW, app=app)
            self.assertEqual(code, 0)
            choose.assert_called_once_with(f'https://{app}.fly.dev', TIP, NEW)
            deploy.assert_called_once_with(app, TIP, ['A=1'])

    def test_a_plan_deploys_nothing(self):
        code, _, deploy = self.main('--plan')
        self.assertEqual(code, 0)
        deploy.assert_not_called()

    def test_a_refusal_or_an_unreachable_route_fails_and_deploys_nothing(self):
        for failure in (route.Refused('no'), OSError('down'), http.client.BadStatusLine('x')):
            code, _, deploy = self.main(choice=failure)
            self.assertEqual(code, 1)
            deploy.assert_not_called()

    def test_no_other_fly_argument_is_taken(self):
        for argument in ('-a=typeahead-slot-a', '--image=x', '--build-arg=COMMIT=x', '--config=x'):
            with self.assertRaises(SystemExit):
                self.main(argument)


if __name__ == '__main__':
    unittest.main()
