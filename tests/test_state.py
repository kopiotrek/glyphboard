import json
import os
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from glyphboard.state import (MAX_ARTS, NotFound, Schema, StateError, Store, default_path,
                              load_layout)

EFFECTS = {"wave": {"color": False, "direction": True, "speed": True},
           "breathing": {"color": True, "direction": False, "speed": True}}


class SchemaTest(unittest.TestCase):
    def setUp(self):
        self.schema = Schema(load_layout(), EFFECTS)
        self.state = self.schema.defaults()

    def test_defaults_validate(self):
        state, problems = self.schema.salvage(json.loads(json.dumps(self.state)))
        self.assertEqual((state, problems), (self.state, []))

    def test_colors_merge_and_null_deletes(self):
        one = self.schema.patch(self.state, {"colors": {"esc": "#FF0000", "f1": "#00ff00"}})
        two = self.schema.patch(one, {"colors": {"esc": None, "f2": "#0000ff"}})
        self.assertEqual(one["colors"], {"esc": "#ff0000", "f1": "#00ff00"})
        self.assertEqual(two["colors"], {"f1": "#00ff00", "f2": "#0000ff"})
        self.assertEqual(self.state["colors"], {})

    def test_groups_merge_deeply(self):
        new = self.schema.patch(self.state, {"lightbar": {"on": False}, "effect": {"speed": 9}})
        self.assertEqual(new["lightbar"], {"on": False, "color": "#3808ff", "brightness": 40})
        self.assertEqual(new["effect"]["speed"], 9)
        self.assertEqual(new["effect"]["name"], "wave")

    def test_rejects(self):
        for body in (
            [], None, "x", {"nope": 1}, {"art": {}}, {"mode": "disco"}, {"mode": []},
            {"brightness": 51}, {"brightness": -1}, {"brightness": True}, {"brightness": 1.5},
            {"power_sleep": 1}, {"colors": []}, {"colors": {"zzz": "#ffffff"}},
            {"colors": {"zzz": None}}, {"colors": {"esc": "red"}}, {"colors": {"esc": "#fff"}},
            {"colors": {"esc": "#ffffff\n"}}, {"glyphs": {"esc": ""}}, {"glyphs": {"esc": "ab"}},
            {"glyphs": {"esc": "\n"}}, {"glyphs": {"esc": "\ud800"}},
            {"effect": {"name": "plaid"}}, {"effect": {"speed": 0}}, {"effect": {"x": 1}},
            {"effect": {"direction": "sideways"}}, {"lightbar": {"brightness": 101}},
            {"lightbar": None}, {"led_overrides": {"esc": ["6,0"]}},
            {"led_overrides": {"esc": ["0,21"]}}, {"led_overrides": {"esc": ["-1,0"]}},
            {"led_overrides": {"esc": "0,0"}}, {"led_overrides": {"esc": ["0,0"] * 9}},
        ):
            with self.subTest(body=body), self.assertRaises(StateError):
                self.schema.patch(self.state, body)

    def test_overrides_merge(self):
        new = self.schema.patch(self.state, {"led_overrides": {"esc": ["0,0", "5,20"], "f1": []}})
        new = self.schema.patch(new, {"led_overrides": {"f1": None}})
        self.assertEqual(new["led_overrides"], {"esc": ["0,0", "5,20"]})

    def test_paint_replaces(self):
        state = self.schema.patch(self.state, {"mode": "off", "colors": {"f1": "#111111"}})
        state = self.schema.paint(state, {"colors": {"esc": "#222222"}, "glyphs": {"esc": "å"}})
        self.assertEqual(state["colors"], {"esc": "#222222"})
        self.assertEqual(state["mode"], "paint")
        for body in ({"colors": {"esc": None}}, {"mode": "off"}, []):
            with self.subTest(body=body), self.assertRaises(StateError):
                self.schema.paint(state, body)

    def test_art(self):
        art = {"colors": {"esc": "#222222"}, "glyphs": {}}
        state = self.schema.save_art(self.state, "My / art", art)
        state = self.schema.load_art(self.schema.paint(state, {}), "My / art")
        self.assertEqual(state["colors"], art["colors"])
        self.assertEqual(self.schema.delete_art(state, "My / art")["art"], {})
        with self.assertRaises(NotFound):
            self.schema.delete_art(state, "other")
        for name in ("", "  ", "x" * 61, "a\nb"):
            with self.subTest(name=name), self.assertRaises(StateError):
                self.schema.save_art(state, name, art)

    def test_art_limit(self):
        state = {**self.state, "art": {str(i): {"colors": {}, "glyphs": {}}
                                       for i in range(MAX_ARTS)}}
        with self.assertRaises(StateError):
            self.schema.save_art(state, "one more", {})
        self.schema.save_art(state, "0", {})   # overwriting is fine


class StoreTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.path = Path(tmp.name) / "glyphboard" / "state.json"
        self.schema = Schema(load_layout(), EFFECTS)
        self.store = Store(self.schema, self.path)

    def test_round_trip(self):
        self.assertEqual(self.store.load(), self.schema.defaults())
        state = self.schema.paint(self.schema.defaults(), {"glyphs": {"esc": "█"}})
        self.store.save(state)
        self.assertEqual(self.store.load(), state)
        self.assertEqual(os.listdir(self.path.parent), ["state.json"])
        self.assertEqual(self.path.stat().st_mode & 0o777, 0o600)

    def test_corrupt_file_is_moved_aside(self):
        self.path.parent.mkdir()
        for data in (b"{nope", b"\xff\xfe", b"[1]", b"[" * 100000, b""):
            with self.subTest(data=data[:8]), self.assertLogs(level="WARNING"):
                self.path.write_bytes(data)
                self.assertEqual(self.store.load(), self.schema.defaults())
                self.assertFalse(self.path.exists())
                self.assertEqual((self.path.parent / "state.json.bad").read_bytes(), data)

    def test_one_bad_field_keeps_the_rest(self):
        self.path.parent.mkdir()
        self.path.write_text(json.dumps({"brightness": 999, "colors": {"esc": "#010203"}}))
        with self.assertLogs(level="WARNING"):
            state = self.store.load()
        self.assertEqual((state["brightness"], state["colors"]), (30, {"esc": "#010203"}))
        self.assertTrue((self.path.parent / "state.json.bad").exists())

    def test_default_path(self):
        with mock.patch.dict(os.environ, {"XDG_CONFIG_HOME": "/x"}):
            self.assertEqual(default_path(), Path("/x/glyphboard/state.json"))
        with mock.patch.dict(os.environ, {"XDG_CONFIG_HOME": "relative", "HOME": "/h"}):
            self.assertEqual(default_path(), Path("/h/.config/glyphboard/state.json"))


if __name__ == "__main__":
    unittest.main()
