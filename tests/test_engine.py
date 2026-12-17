import tempfile
import threading
import time
import unittest
from pathlib import Path

from glyphboard.engine import Conflict, Engine
from glyphboard.state import NotFound, Schema, StateError, Store, load_layout

from test_anim import BLACK, BLUE, GREEN, RED, animation, clip

EFFECTS = {"wave": {"color": False, "direction": True, "speed": True},
           "breathing": {"color": True, "direction": False, "speed": True}}


class Bench:
    """Stands in for both controllers, across reopenings."""

    def __init__(self):
        self.calls = []
        self.opened = self.closed = 0
        self.error = None        # raised when opening
        self.write_errors = []   # raised by the next writes
        self.gate = threading.Event()
        self.gate.set()
        self.delay = 0.0         # seconds per write

    def __call__(self):
        if self.error:
            raise self.error
        self.opened += 1
        return self

    def _record(self, *call):
        self.gate.wait(5)
        time.sleep(self.delay)
        if self.write_errors:
            raise self.write_errors.pop(0)
        self.calls.append(call)

    def show(self, matrix, brightness):
        self._record("show", matrix, brightness)

    def show_rows(self, rows, brightness):
        self._record("rows", rows, brightness)

    def effect(self, name, **options):
        self._record("effect", name, options)

    def set(self, rgb, brightness):
        self._record("set", rgb, brightness)

    def off(self):
        self._record("off")

    def close(self):
        self.closed += 1


class CountingStore(Store):
    saves = 0

    def save(self, state):
        self.saves += 1
        super().save(state)


def wait_until(check, timeout=3.0):
    deadline = time.monotonic() + timeout
    while not check():
        if time.monotonic() > deadline:
            raise AssertionError("timed out")
        time.sleep(0.005)


class EngineCase(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.schema = Schema(load_layout(), EFFECTS)
        self.store = CountingStore(self.schema, Path(tmp.name) / "state.json")
        self.kb, self.bar = Bench(), Bench()

    def make(self, start=True, save_delay=0.05, close_delay=0.05):
        engine = Engine(self.schema, self.store, self.kb, self.bar, save_delay, close_delay)
        self.addCleanup(engine.stop)
        if start:
            engine.start()
            wait_until(lambda: self.bar.calls or self.bar.error)
        return engine


class EngineTest(EngineCase):
    def test_start_applies_state_then_closes_devices(self):
        self.make()
        self.assertEqual(self.kb.calls, [("show", {}, 30)])
        self.assertEqual(self.bar.calls, [("set", (0x38, 8, 255), 40)])
        wait_until(lambda: self.kb.closed == 1 and self.bar.closed == 1)
        self.assertEqual(self.store.saves, 0)

    def test_paint_uses_layout_and_overrides(self):
        engine = self.make()
        engine.patch({"colors": {"esc": "#ff0000", "f1": "#00ff00"},
                      "led_overrides": {"f1": ["2,3", "2,4"]}})
        green = (0, 255, 0)
        wait_until(lambda: self.kb.calls[-1] == (
            "show", {(5, 0): (255, 0, 0), (2, 3): green, (2, 4): green}, 30))
        self.assertEqual(len(self.bar.calls), 1)   # unchanged, so not rewritten

    def test_modes(self):
        engine = self.make()
        engine.patch({"mode": "effect"})
        wait_until(lambda: self.kb.calls[-1] == ("effect", "wave", {
            "speed": 5, "brightness": 30, "color": None, "direction": "right"}))
        engine.patch({"effect": {"name": "breathing"}})
        wait_until(lambda: self.kb.calls[-1] == ("effect", "breathing", {
            "speed": 5, "brightness": 30, "color": (255, 0, 0), "direction": None}))
        engine.patch({"mode": "off", "lightbar": {"on": False}})
        wait_until(lambda: self.kb.calls[-1] == ("off",) and self.bar.calls[-1] == ("off",))

    def test_burst_coalesces_and_saves_once(self):
        engine = self.make(save_delay=0.3)
        self.kb.gate.clear()
        for i in range(100):
            engine.patch({"colors": {"esc": f"#0000{i:02x}"}})
        self.kb.gate.set()
        wait_until(lambda: self.kb.calls[-1] == ("show", {(5, 0): (0, 0, 99)}, 30))
        self.assertLessEqual(len(self.kb.calls), 4)
        self.assertEqual(self.store.saves, 0)
        wait_until(lambda: self.store.saves)
        time.sleep(0.4)
        self.assertEqual(self.store.saves, 1)
        self.assertEqual(self.store.load()["colors"], {"esc": "#000063"})

    def test_stop_flushes(self):
        engine = self.make(save_delay=60, close_delay=60)
        engine.patch({"brightness": 7})
        engine.stop()
        self.assertEqual(self.store.load()["brightness"], 7)
        self.assertEqual(self.kb.calls[-1], ("show", {}, 7))   # lights left on
        self.assertEqual(self.kb.opened, self.kb.closed)

    def test_power_sleep_and_wake(self):
        engine = self.make(close_delay=60)
        engine.set_power(True, "power-saver")
        wait_until(lambda: self.kb.closed and self.bar.closed)
        self.assertEqual((self.kb.calls[-1], self.bar.calls[-1]), (("off",), ("off",)))
        self.assertTrue(engine.snapshot()["power"]["sleeping"])
        count = len(self.kb.calls), self.kb.opened
        engine.patch({"colors": {"esc": "#ffffff"}})
        wait_until(lambda: self.store.saves)
        self.assertEqual((len(self.kb.calls), self.kb.opened), count)   # saved, not sent
        engine.set_power(False, "power-saver")
        wait_until(lambda: self.kb.calls[-1] == ("show", {(5, 0): (255, 255, 255)}, 30))
        wait_until(lambda: self.bar.calls[-1][0] == "set")

    def test_override_lives_as_long_as_the_condition(self):
        engine = self.make()
        self.assertFalse(engine.set_override(True)["power"]["override"])
        engine.set_power(True, "power-saver")
        wait_until(lambda: self.kb.calls[-1] == ("off",))
        self.assertTrue(engine.set_override(True)["power"]["override"])
        wait_until(lambda: self.kb.calls[-1][0] == "show")
        engine.set_power(False, "power-saver")
        self.assertFalse(engine.snapshot()["power"]["override"])
        engine.set_power(True, "power-saver")
        self.assertTrue(engine.snapshot()["power"]["sleeping"])

    def test_suspend_acknowledges_after_lights_off_and_resume_reapplies(self):
        engine = self.make(save_delay=60)
        engine.patch({"brightness": 9})
        wait_until(lambda: self.kb.calls[-1] == ("show", {}, 9))
        seen = threading.Event()
        order = []

        def done():
            order.append((self.kb.calls[-1], self.bar.calls[-1], self.store.saves))
            seen.set()

        engine.set_suspended(True, done)
        self.assertTrue(seen.wait(3))
        self.assertEqual(order, [(("off",), ("off",), 1)])
        engine.set_suspended(False, lambda: None)
        wait_until(lambda: self.kb.calls[-1] == ("show", {}, 9)
                   and self.bar.calls[-1][0] == "set")

    def test_fast_resume_still_rewrites(self):
        engine = self.make()
        before = len(self.kb.calls)
        engine.set_suspended(False, lambda: None)
        wait_until(lambda: len(self.kb.calls) == before + 1)

    def test_missing_lightbar_does_not_break_the_keyboard(self):
        self.bar.error = OSError("no lightbar")
        engine = self.make()
        wait_until(lambda: engine.snapshot()["hw"]["lightbar"] == "no lightbar")
        self.assertEqual(engine.snapshot()["hw"]["keyboard"], "ok")
        engine.patch({"colors": {"esc": "#ffffff"}})
        wait_until(lambda: self.kb.calls[-1][1])
        self.bar.error = None
        engine.patch({"brightness": 31})    # any next change retries
        wait_until(lambda: self.bar.calls)
        wait_until(lambda: engine.snapshot()["hw"]["lightbar"] == "ok")

    def test_missing_keyboard_does_not_break_the_lightbar(self):
        self.kb.error = OSError("no keyboard")
        engine = self.make()
        wait_until(lambda: engine.snapshot()["hw"]["keyboard"] == "no keyboard")
        self.assertEqual(self.bar.calls[-1][0], "set")

    def test_stale_handle_is_reopened_once(self):
        engine = self.make(close_delay=60)
        self.kb.write_errors = [OSError("gone")]
        engine.patch({"brightness": 5})
        wait_until(lambda: self.kb.calls[-1] == ("show", {}, 5))
        self.assertEqual(self.kb.opened, 2)
        self.assertEqual(engine.snapshot()["hw"]["keyboard"], "ok")

    def test_identify(self):
        engine = self.make()
        engine.identify("3,4")
        wait_until(lambda: self.kb.calls[-1][1] == {(3, 4): (255, 255, 255)})
        engine.patch({"led_overrides": {"esc": ["3,4"]}})   # calibration goes on
        time.sleep(0.05)
        self.assertEqual(self.kb.calls[-1][1], {(3, 4): (255, 255, 255)})
        engine.identify(None)
        wait_until(lambda: self.kb.calls[-1][1] == {})
        engine.set_power(True, "power-saver")
        with self.assertRaises(Conflict):
            engine.identify("3,4")

    def test_listeners(self):
        engine = self.make()
        version, _ = engine.snapshot_json()
        results = []
        thread = threading.Thread(
            target=lambda: results.append(engine.wait_change(version, lambda: False)))
        thread.start()
        engine.patch({"brightness": 30})    # no difference, no event
        time.sleep(0.05)
        self.assertEqual(results, [])
        engine.patch({"brightness": 31})
        thread.join(3)
        self.assertEqual(results, [True])
        engine.stop()
        self.assertFalse(engine.wait_change(engine.snapshot_json()[0], lambda: False))

    def test_idle_worker_waits_without_timeout(self):
        engine = self.make()
        wait_until(lambda: self.kb.closed and self.bar.closed)
        waits = []
        original = engine._cond.wait
        engine._cond.wait = lambda timeout=None: (waits.append(timeout), original(timeout))[1]
        engine.patch({"brightness": 3})
        wait_until(lambda: waits and waits[-1] is None)
        count = len(waits)
        time.sleep(0.3)
        self.assertEqual(len(waits), count)


THREE = [[RED, BLACK], [GREEN, BLACK], [BLUE, BLACK]]


class AnimationTest(EngineCase):
    def play(self, frames=THREE, fps=25, **kwargs):
        engine = self.make(**kwargs)
        engine.save_animation("x", animation(frames, fps=fps))
        engine.play_animation("x")
        wait_until(lambda: self.kb.calls[-1][0] == "rows")
        return engine

    def frames_in(self, seconds):
        before = len(self.kb.calls)
        time.sleep(seconds)
        return len(self.kb.calls) - before

    def status(self, engine):
        anim = engine.snapshot()["anim"]
        return anim["playing"], anim["paused"], anim["fps"]

    def test_plays_in_order_with_the_device_open(self):
        engine = self.play()
        self.assertAlmostEqual(self.frames_in(1.0), 25, delta=3)
        rows = [call[1] for call in self.kb.calls if call[0] == "rows"]
        expected = clip(*THREE).rows
        self.assertEqual(rows, [expected[i % 3] for i in range(len(rows))])
        self.assertEqual(self.status(engine), (True, None, 25))
        self.assertEqual(self.kb.opened - self.kb.closed, 1)
        self.assertEqual(self.bar.opened, self.bar.closed)
        self.assertEqual(len(self.bar.calls), 1)        # the lightbar is not animated
        self.assertEqual(self.kb.calls[-1][2], 30)

    def test_no_events_per_frame(self):
        engine = self.play()
        time.sleep(0.1)
        version = engine.snapshot_json()[0]
        self.assertGreater(self.frames_in(0.3), 3)
        self.assertEqual(engine.snapshot_json()[0], version)

    def test_one_frame_is_shown_once_and_closed(self):
        engine = self.play([[RED, GREEN]])
        wait_until(lambda: self.kb.opened == self.kb.closed)
        self.assertEqual(self.frames_in(0.3), 0)
        self.assertIsNone(engine._play_at)
        self.assertEqual(self.status(engine), (True, None, 25))

    def test_battery_caps_speed(self):
        engine = self.play()
        engine.set_power(True, "balanced")
        self.assertEqual(self.status(engine), (True, None, 8))
        self.assertAlmostEqual(self.frames_in(1.0), 8, delta=2)
        self.assertEqual(engine.snapshot()["state"]["animation"]["fps"], 25)

    def test_changes_act_at_once(self):
        engine = self.play(fps=1)
        engine.patch({"brightness": 11})
        wait_until(lambda: self.kb.calls[-1][2] == 11, 0.5)
        engine.patch({"animation": {"fps": 25}})
        self.assertGreater(self.frames_in(0.4), 5)
        engine.patch({"mode": "paint"})
        wait_until(lambda: self.kb.calls[-1][0] == "show", 0.5)
        self.assertEqual(self.frames_in(0.2), 0)
        wait_until(lambda: self.kb.opened == self.kb.closed)

    def test_dark_pauses_and_resumes(self):
        engine = self.play()
        for go_dark, light in (
            (lambda: engine.set_power(True, "power-saver"),
             lambda: engine.set_power(False, "power-saver")),
            (lambda: engine.patch({"brightness": 0}), lambda: engine.patch({"brightness": 9})),
            (lambda: engine.set_suspended(True, lambda: None),
             lambda: engine.set_suspended(False, lambda: None)),
        ):
            go_dark()
            wait_until(lambda: self.kb.calls[-1] == ("off",), 0.5)
            self.assertEqual(self.status(engine)[:2], (False, "dark"))
            self.assertEqual(self.frames_in(0.2), 0)
            wait_until(lambda: self.kb.opened == self.kb.closed)
            light()
            wait_until(lambda: self.kb.calls[-1][0] == "rows", 0.5)
            self.assertEqual(self.status(engine)[:2], (True, None))

    def test_absence_pauses_and_return_redraws(self):
        engine = self.play(fps=5)
        for away, reason in (((True, False), "idle"), ((False, True), "locked"),
                             ((True, True), "locked")):
            engine.set_presence(*away)
            self.assertEqual(self.status(engine)[:2], (False, reason))
            wait_until(lambda: self.kb.opened == self.kb.closed)
            opened = self.kb.opened
            self.assertEqual(self.frames_in(0.4), 0)
            self.assertEqual(self.kb.calls[-1][0], "rows")   # stays lit
            before = len(self.kb.calls)
            engine.set_presence(False, False)
            # Redrawn at once on a new handle, so with the mode report and every row.
            wait_until(lambda: len(self.kb.calls) > before, 0.15)
            self.assertEqual(self.kb.opened, opened + 1)

    def test_absence_while_the_device_is_still_open(self):
        engine = self.play([[RED, GREEN]], close_delay=60)
        opened, calls = self.kb.opened, len(self.kb.calls)
        engine.set_presence(True, False)
        time.sleep(0.05)
        self.assertEqual(len(self.kb.calls), calls)
        engine.set_presence(False, False)
        wait_until(lambda: len(self.kb.calls) == calls + 1)
        self.assertEqual(self.kb.opened, opened + 1)

    def test_absence_never_touches_a_painting(self):
        engine = self.make()
        version, calls = engine.snapshot_json()[0], len(self.kb.calls)
        engine.set_presence(True, True)
        engine.set_presence(False, False)
        time.sleep(0.05)
        self.assertEqual((engine.snapshot_json()[0], len(self.kb.calls)), (version, calls))

    def test_slow_device_lowers_the_rate(self):
        engine = self.play()
        self.kb.delay = 0.1         # 2.5 frame periods
        time.sleep(0.15)
        self.assertLessEqual(self.frames_in(1.0), 10)
        started = time.monotonic()
        engine.patch({"lightbar": {"brightness": 77}})
        self.assertLess(time.monotonic() - started, 0.05)     # HTTP is not held up
        wait_until(lambda: self.bar.calls[-1][2] == 77, 0.5)
        started = time.monotonic()
        engine.stop()
        self.assertLess(time.monotonic() - started, 0.4)
        self.assertEqual(self.kb.calls[-1][0], "rows")
        self.assertEqual(self.kb.opened, self.kb.closed)

    def test_device_failure_stops_playback_until_the_next_change(self):
        engine = self.play()
        self.kb.error = OSError("gone")
        self.kb.write_errors = [OSError("gone")]
        wait_until(lambda: engine.snapshot()["hw"]["keyboard"] == "gone")
        self.assertEqual(self.status(engine)[0], False)
        self.assertIsNone(engine._play_at)
        self.kb.error = None
        self.assertEqual(self.frames_in(0.2), 0)
        engine.patch({})
        wait_until(lambda: self.kb.calls[-1][0] == "rows")
        self.assertGreater(self.frames_in(0.3), 3)

    def test_overrides_and_new_content_are_picked_up(self):
        engine = self.play([[RED, GREEN]])
        engine.patch({"led_overrides": {"f1": ["2,3"]}})
        wanted = clip([RED, GREEN], overrides={"f1": ["2,3"]}).rows[0]
        wait_until(lambda: self.kb.calls[-1][1] == wanted)
        rev = engine.snapshot()["animations"]["x"]["rev"]
        engine.save_animation("x", animation([[BLUE, GREEN]]))
        self.assertNotEqual(engine.snapshot()["animations"]["x"]["rev"], rev)
        wanted = clip([BLUE, GREEN], overrides={"f1": ["2,3"]}).rows[0]
        wait_until(lambda: self.kb.calls[-1][1] == wanted)

    def test_identify_interrupts(self):
        engine = self.play()
        engine.identify("3,4")
        wait_until(lambda: self.kb.calls[-1][0] == "show")
        self.assertEqual(self.frames_in(0.2), 0)
        self.assertFalse(self.status(engine)[0])
        engine.identify(None)
        wait_until(lambda: self.kb.calls[-1][0] == "rows")

    def test_delete_current(self):
        engine = self.play()
        state = engine.delete_animation("x")["state"]
        self.assertEqual((state["mode"], state["animation"]["name"]), ("paint", None))
        wait_until(lambda: self.kb.calls[-1][0] == "show")
        for call in (engine.delete_animation, engine.play_animation, engine.read_animation):
            with self.assertRaises(NotFound):
                call("x")

    def test_patch_rules(self):
        engine = self.make()
        for body in ({"mode": "anim"}, {"animation": {"name": "x"}}, {"animation": {"fps": 26}},
                     {"animation": {"name": ""}}):
            with self.subTest(body=body), self.assertRaises(StateError):
                engine.patch(body)
        engine.save_animation("x", animation(THREE))
        engine.patch({"mode": "anim", "animation": {"name": "x", "fps": 3}})
        self.assertEqual(self.status(engine), (True, None, 3))
        self.assertEqual(engine.patch({"animation": {"name": None}})["state"]["mode"], "paint")

    def test_restart_resumes_and_missing_file_falls_back(self):
        engine = self.play()
        engine.stop()
        again = Engine(self.schema, self.store, self.kb, self.bar)
        self.assertEqual(again.snapshot()["state"]["mode"], "anim")
        next((self.store.path.parent / "animations").iterdir()).unlink()
        with self.assertLogs("glyphboard.engine", "WARNING"):
            again = Engine(self.schema, self.store, self.kb, self.bar)
        state = again.snapshot()["state"]
        self.assertEqual((state["mode"], state["animation"]["name"]), ("paint", None))
        self.assertFalse(self.store.path.with_name("state.json.bad").exists())

    def test_damaged_body_falls_back_to_paint(self):
        engine = self.make()
        engine.save_animation("x", animation(THREE))
        path = next((self.store.path.parent / "animations").iterdir())
        path.write_bytes(path.read_bytes()[:-9])
        with self.assertLogs("glyphboard.engine", "WARNING"):
            engine.play_animation("x")
            wait_until(lambda: engine.snapshot()["state"]["mode"] == "paint")

    def test_limit(self):
        engine = self.make()
        for i in range(50):
            engine.save_animation(str(i), animation([[RED, RED]]))
        with self.assertRaises(StateError):
            engine.save_animation("one more", animation([[RED, RED]]))
        engine.save_animation("0", animation([[RED, BLUE]]))


if __name__ == "__main__":
    unittest.main()
