import json
import unittest
from pathlib import Path
from unittest.mock import patch

import rekey_index as rekey


class Machine:
    def __init__(self, cmd, exit_code='0', index='present'):
        self.config = {'init': {'cmd': cmd}, 'image': 'fixture', 'env': {'A': '1'}}
        self.exit_code, self.index, self.calls = exit_code, index, []

    def run(self, args):
        self.calls.append(args)
        if 'status' in args:
            return json.dumps(self.config)
        if 'update' in args:
            wanted = json.loads(Path(args[args.index('--machine-config') + 1]).read_text())
            self.config['init'].update(wanted['init'])
            return ''
        command = args[-1]
        if 'rekey.exit' in command and 'cat' in command:
            return self.exit_code
        if 'meta.json' in command:
            return self.index
        if 'rekey.out' in command:
            return json.dumps({'plan_version': 'next-plan', 'actor_count': 3})
        return ''


class Rekey(unittest.TestCase):
    def call(self, machine, step, *args):
        with patch.object(rekey, 'slot'), patch.object(rekey.offline, 'guard'), patch.object(rekey.offline, 'run', side_effect=machine.run):
            return getattr(rekey, step)('typeahead-slot-a', 'fixture', *args)

    def test_start_idles_the_machine_and_launches_detached(self):
        machine = Machine(['/app/supervise'])
        self.assertFalse(self.call(machine, 'start')['written'])
        self.assertEqual(machine.config['init']['cmd'], ['/app/supervise'])
        self.assertTrue(self.call(machine, 'start', True)['written'])
        self.assertEqual(machine.config['init']['cmd'], rekey.IDLE)
        self.assertIn('setsid -f sh /data/tantivy/rekey.sh </dev/null >/dev/null 2>&1', machine.calls[-1][-1])

    def test_start_refuses_an_unexpected_command(self):
        with self.assertRaisesRegex(rekey.route.Refused, 'unexpected command'):
            self.call(Machine(['/bin/other']), 'start', True)

    def test_finish_waits_then_restores_the_supervisor(self):
        machine = Machine(rekey.IDLE, exit_code='running')
        self.assertFalse(self.call(machine, 'finish')['finished'])
        self.assertEqual(machine.config['init']['cmd'], rekey.IDLE)
        machine.exit_code = '0'
        report = self.call(machine, 'finish')
        self.assertEqual((report['finished'], report['plan_version']), (True, 'next-plan'))
        self.assertEqual(machine.config['init']['cmd'], ['/app/supervise'])

    def test_a_failed_rekey_restores_the_supervisor_over_the_old_index(self):
        machine = Machine(rekey.IDLE, exit_code='1')
        with self.assertRaisesRegex(rekey.route.Refused, 'exited 1'):
            self.call(machine, 'finish')
        self.assertEqual(machine.config['init']['cmd'], ['/app/supervise'])

    def test_a_missing_index_keeps_the_supervisor_stopped(self):
        machine = Machine(rekey.IDLE, exit_code='1', index='missing')
        with self.assertRaisesRegex(rekey.route.Refused, 'no index'):
            self.call(machine, 'finish')
        self.assertEqual(machine.config['init']['cmd'], rekey.IDLE)


if __name__ == '__main__':
    unittest.main()
