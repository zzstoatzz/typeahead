import unittest

from scripts import replay


def row(status=200, client=10.0, engine=5.0, reason=None):
    return {'group': 'one', 'q': 'a', 'status': status, 'client_ms': client, 'engine_ms': engine, 'reason': reason}


class ReplayTest(unittest.TestCase):
    def test_the_same_seed_asks_the_same_queries(self):
        first = replay.sequence(500, 7)
        self.assertEqual(first, replay.sequence(500, 7))
        self.assertNotEqual(first, replay.sequence(500, 8))
        self.assertEqual({group for group, _ in first}, {'one', 'multi'})
        self.assertEqual(len(replay.ONE_WORD), 76)

    def test_failures_count_and_stay_out_of_latency(self):
        got = replay.summarize([row(), row(client=20.0), row(503, 250.0, None, '503 busy'), row(0, 9000.0, None, 'ReadTimeout')])
        self.assertEqual((got['requests'], got['ok'], got['refused'], got['errors']), (4, 2, 1, 1))
        self.assertEqual((got['refused_pct'], got['error_pct']), (25.0, 50.0))
        self.assertEqual(got['client_ms']['max'], 20.0)
        self.assertEqual(got['reasons'], {'503 busy': 1, 'ReadTimeout': 1})

    def test_the_serving_slot_is_refused(self):
        serving = {'x-typeahead-machine-id': 'b'}
        self.assertIsNone(replay.check_target('https://slot-a.test', {'x-typeahead-machine-id': 'a'}, serving))
        self.assertIn('serving', replay.check_target('https://slot-b.test', {'x-typeahead-machine-id': 'b'}, serving))
        self.assertIn('serving', replay.check_target(replay.TRANSPORT + '/', {'x-typeahead-machine-id': 'a'}, serving))
        self.assertIn('machine', replay.check_target('https://slot-a.test', {}, serving))

    def test_engine_time_is_read_from_server_timing(self):
        self.assertEqual(replay.engine_ms('cache;desc="miss", search;dur=11.934'), 11.934)
        self.assertIsNone(replay.engine_ms(None))

    def test_only_like_runs_are_compared(self):
        step = {'rate': 5, **{group: replay.summarize([row()]) for group in ('all', 'one', 'multi')}}
        target = {'x-typeahead-binary-sha256': 'f' * 64, 'x-typeahead-machine-id': 'a'}
        report = {'seed': 7, 'seconds': 60, 'multi_share': .2, 'plan_version': 'p', 'target': target, 'steps': [step]}
        self.assertEqual(len(replay.compare(report, report)), 5)
        with self.assertRaises(SystemExit):
            replay.compare(report, {**report, 'seconds': 30})


if __name__ == '__main__':
    unittest.main()
