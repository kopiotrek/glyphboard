import base64
import json
import tempfile
import unittest
from pathlib import Path

from glyphboard.anim import AnimStore, Clip, Player, effective_fps, validate
from glyphboard.state import Schema, StateError, load_layout

SCHEMA = Schema(load_layout(), {})
LEDS = {key["id"]: key["leds"] for key in SCHEMA.layout["keys"]}


def animation(frames, fps=10, keys=("esc", "f1"), **extra):
    """frames: lists of one RGB triple per key."""
    return {"version": 1, "fps": fps, "keys": list(keys), "recipe": {},
            "frames": [base64.b64encode(bytes(sum(frame, ()))).decode() for frame in frames],
            **extra}


RED, GREEN, BLUE, BLACK = (255, 0, 0), (0, 255, 0), (0, 0, 255), (0, 0, 0)


def clip(*frames, overrides=None, keys=("esc", "f1")):
    return Clip(list(keys), [bytes(sum(frame, ())) for frame in frames], LEDS, overrides or {})


class ValidateTest(unittest.TestCase):
    def test_accepts(self):
        good = animation([[RED, GREEN]] * 480, recipe={"img": "data:,x"})
        checked, frames = validate(SCHEMA, good)
        self.assertEqual(checked, good)
        self.assertEqual(frames[0], bytes(RED + GREEN))
        del good["recipe"]
        self.assertEqual(validate(SCHEMA, good)[0]["recipe"], {})

    def test_rejects(self):
        good = animation([[RED, GREEN]])
        for change in (
            {"version": 2}, {"version": True}, {"version": 1.0}, {"version": None},
            {"fps": 0}, {"fps": 26}, {"fps": 1.5}, {"fps": True}, {"fps": None},
            {"keys": []}, {"keys": "esc"}, {"keys": ["esc", "esc"]}, {"keys": ["esc", "zz"]},
            {"keys": ["esc", []]}, {"keys": ["esc"]}, {"frames": []}, {"frames": {}},
            {"frames": good["frames"] * 481}, {"frames": [None]}, {"frames": ["////"]},
            {"frames": ["!" + good["frames"][0][1:]]}, {"frames": [good["frames"][0] + "\n"]},
            {"frames": ["å" * 8]}, {"recipe": []}, {"recipe": None},
            {"recipe": {"x": "y" * 204800}}, {"extra": 1},
        ):
            with self.subTest(change=str(change)[:60]), self.assertRaises(StateError):
                validate(SCHEMA, {**good, **change})
        for body in (None, [], "x"):
            with self.assertRaises(StateError):
                validate(SCHEMA, body)


class StoreTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.directory = Path(tmp.name) / "animations"
        self.store = AnimStore(SCHEMA, self.directory)

    def test_round_trip(self):
        self.assertEqual(self.store.index(), {})
        one = animation([[RED, GREEN], [GREEN, RED]])
        meta = self.store.save("../../å/evil", one)
        self.assertEqual((meta["frames"], meta["fps"]), (2, 10))
        self.assertLess(meta["rev"], 2 ** 53)
        self.assertEqual(self.store.index(), {"../../å/evil": meta})
        (path,) = self.directory.iterdir()
        self.assertRegex(path.name, r"^[0-9a-f]{32}\.anim$")
        self.assertEqual(json.loads(self.store.read("../../å/evil")), one)
        self.assertEqual(self.store.save("../../å/evil", one), meta)
        self.assertNotEqual(self.store.save("../../å/evil", {**one, "fps": 9})["rev"],
                            meta["rev"])
        self.store.delete("../../å/evil")
        self.assertEqual(self.store.index(), {})

    def test_damaged_files_do_not_hide_the_others(self):
        good = self.store.save("good", animation([[RED, GREEN]]))
        self.store.save("other", animation([[RED, GREEN]]))
        other = self.store._path("other")
        (self.directory / "copy.anim").write_bytes(other.read_bytes())
        (self.directory / "a.anim").write_bytes(b"\xff\x00")
        (self.directory / "b.anim").write_bytes(b"")
        (self.directory / "c.anim").write_bytes(b"[]\n{}")
        (self.directory / "d.anim").mkdir()
        other.write_bytes(b'{"name":"other"}\n')
        with self.assertLogs("glyphboard.anim", "WARNING") as logs:
            self.assertEqual(self.store.index(), {"good": good})
        self.assertEqual(len(logs.output), 6)

    def test_damaged_body(self):
        self.store.save("x", animation([[RED, GREEN]]))
        path = self.store._path("x")
        path.write_bytes(path.read_bytes()[:-20])
        self.assertIn("x", self.store.index())
        with self.assertRaises(StateError):
            self.store.load("x")


class ClipTest(unittest.TestCase):
    def test_rows_match_a_painting(self):
        from glyphboard.hw import _row_data
        made = clip([RED, (1, 2, 3)], overrides={"f1": ["2,3", "2,4"]})
        matrix = {(5, 0): RED, (2, 3): (1, 2, 3), (2, 4): (1, 2, 3)}
        self.assertEqual(made.rows[0], tuple(_row_data(matrix, row) for row in range(6)))

    def test_equal_neighbours_merge(self):
        a, b = [RED, RED], [BLUE, RED]
        self.assertEqual(clip(a, a, b, b, b, a).starts, [0, 2, 5])
        self.assertTrue(clip(a, a, a).still)
        # A difference that no LED shows is no difference.
        self.assertTrue(clip([RED, RED], [RED, BLUE], overrides={"f1": []}).still)


class PlayerTest(unittest.TestCase):
    def setUp(self):
        self.frames = [RED, BLACK], [GREEN, BLACK], [BLUE, BLACK]
        self.clip = clip(*self.frames)

    def index(self, player, now):
        frame = player.frame(now)
        return self.clip.rows.index(frame.rows), frame.next_at

    def test_absolute_deadlines(self):
        player = Player(self.clip, 10)
        player.run(100.0, 10)
        now, seen = 100.0, []
        for _ in range(3000):
            number, now = self.index(player, now)
            seen.append(number)
        self.assertEqual(seen, [0, 1, 2] * 1000)
        self.assertAlmostEqual(now, 400.0, places=3)    # no drift

    def test_late_caller_skips(self):
        player = Player(self.clip, 10)
        player.run(0.0, 10)
        number, next_at = self.index(player, 5.05)      # frame 50
        self.assertEqual(number, 50 % 3)
        self.assertAlmostEqual(next_at, 5.1)

    def test_hold_run_and_speed_keep_the_position(self):
        player = Player(self.clip, 10)
        player.run(0.0, 10)
        player.hold(0.15)
        self.assertEqual(self.index(player, 99.0), (1, None))
        player.run(100.0, 10)
        number, next_at = self.index(player, 100.0)
        self.assertEqual(number, 1)
        self.assertAlmostEqual(next_at, 100.05)
        player.run(100.0, 1)        # slower: the remaining half frame lasts 0.5 s
        self.assertAlmostEqual(self.index(player, 100.0)[1], 100.5)

    def test_still_has_no_deadline(self):
        player = Player(clip([RED, RED], [RED, RED]), 10)
        player.run(0.0, 10)
        self.assertIsNone(player.frame(3.0).next_at)

    def test_battery_cap(self):
        self.assertEqual([effective_fps(25, False), effective_fps(25, True),
                          effective_fps(5, True)], [25, 8, 5])


if __name__ == "__main__":
    unittest.main()
