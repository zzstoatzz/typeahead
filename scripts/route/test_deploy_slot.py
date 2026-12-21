import subprocess
import unittest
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
            return deploy_slot.choose(origin, TIP, override, on_main=lambda commit: commit in (OLD, NEW, TIP))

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

    def test_the_serving_slot_is_refused(self):
        self.refused('is serving', OLD, OLD, origin=SLOT_A)
        self.refused('is serving', OLD, OLD, origin=SLOT_A, override=TIP)


class Deploy(unittest.TestCase):
    def test_the_image_is_built_from_the_commit_and_records_it(self):
        head = deploy_slot.git('rev-parse', 'HEAD')
        before = deploy_slot.git('worktree', 'list')
        seen = []

        def fly(args, check):
            seen.append((args, subprocess.run(['git', '-C', args[2], 'rev-parse', 'HEAD'], check=True, capture_output=True, text=True).stdout.strip()))
            raise subprocess.CalledProcessError(1, args)

        with self.assertRaises(subprocess.CalledProcessError):
            deploy_slot.deploy('typeahead-slot-b', head, ['-e', 'A=1'], run=fly)
        args, built = seen[0]
        self.assertEqual(built, head)
        self.assertEqual(args[args.index('--build-arg') + 1], 'COMMIT=' + head)
        self.assertEqual(args[args.index('--image-label') + 1], head)
        self.assertEqual(args[-2:], ['-e', 'A=1'])
        self.assertEqual(deploy_slot.git('worktree', 'list'), before)


if __name__ == '__main__':
    unittest.main()
