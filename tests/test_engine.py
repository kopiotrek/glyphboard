import tempfile
import threading
import time
import unittest
from pathlib import Path

from glyphboard.engine import Conflict, Engine
from glyphboard.state import Schema, Store, load_layout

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

    def __call__(self):
        if self.error:
            raise self.error
        self.opened += 1
        return self

    def _record(self, *call):
        self.gate.wait(5)
        if self.write_errors:
            raise self.write_errors.pop(0)
        self.calls.append(call)

    def show(self, matrix, brightness):
        self._record("show", matrix, brightness)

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


class EngineTest(unittest.TestCase):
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


if __name__ == "__main__":
    unittest.main()
