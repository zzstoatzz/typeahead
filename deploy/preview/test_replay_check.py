import unittest

try:
    import cbor2

    from replay_check import check, probe

except ImportError as exc:
    raise unittest.SkipTest("run replay checks with cbor2 and websockets") from exc


class Replay(unittest.TestCase):
    def test_inclusive_cursor(self):
        frame = cbor2.dumps({"op": 1, "t": "#commit"}) + cbor2.dumps(
            {"seq": 50, "time": "now"}
        )
        self.assertEqual(check(50, frame), {"sequence": 50, "time": "now"})
        for saved in [1, 49, 51]:
            with self.assertRaises(ValueError):
                check(saved, frame)

    def test_other_messages(self):
        for header in [{"op": 1, "t": "#info"}, {"op": -1}]:
            with self.assertRaises(ValueError):
                check(1, cbor2.dumps(header) + cbor2.dumps({"message": "cursor"}))
        with self.assertRaises(ValueError):
            probe(0)
