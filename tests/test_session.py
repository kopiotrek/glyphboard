import time
import unittest

from glyphboard.session import IDLE, IDLE_PATH, SAVER, SAVER_PATH, SessionMonitor

from test_power import BusCase


class SessionTest(BusCase):
    def setUp(self):
        super().setUp()
        self.seen = []

    def monitor(self):
        monitor = SessionMonitor(lambda *args: self.seen.append(args), self.address)
        self.addCleanup(monitor.stop)
        self.assertTrue(monitor.start())

    def own(self):
        self.system.own(IDLE, IDLE_PATH)
        self.system.own(SAVER, SAVER_PATH)

    def fire(self, watch):
        self.system.emit(IDLE, "WatchFired", "(u)", watch)

    def test_idle_cycle(self):
        self.own()
        self.monitor()
        self.assertEqual(self.seen, [(False, False)])
        self.assertEqual(self.system.watches, [("AddIdleWatch", 300000)])
        self.fire(99)                     # somebody else's watch
        for active_watch in (2, 3):       # the idle watch repeats, active ones do not
            self.fire(1)
            self.wait(lambda: self.seen[-1] == (True, False))
            self.assertEqual(self.system.watches[active_watch - 1:], [("AddUserActiveWatch",)])
            self.fire(active_watch)
            self.wait(lambda: self.seen[-1] == (False, False))
        self.assertEqual(len(self.seen), 5)

    def test_lock(self):
        self.system.locked = True
        self.own()
        self.monitor()
        self.assertEqual(self.seen, [(False, True)])
        self.system.emit(SAVER, "ActiveChanged", "(b)", False)
        self.wait(lambda: self.seen[-1] == (False, False))
        self.system.emit(SAVER, "ActiveChanged", "(b)", True)
        self.wait(lambda: self.seen[-1] == (False, True))
        self.system.disown(SAVER)
        self.wait(lambda: self.seen[-1] == (False, False))

    def test_services_appear_late_while_idle(self):
        self.monitor()
        self.assertEqual(self.seen, [(False, False)])
        self.system.idle_time = 400000
        self.own()
        self.wait(lambda: self.seen[-1] == (True, False))
        self.fire(1)                      # reported although already known
        time.sleep(0.05)
        self.assertEqual(len(self.system.watches), 2)
        self.system.disown(IDLE)
        self.wait(lambda: self.seen[-1] == (False, False))

    def test_no_bus(self):
        self.address = "unix:path=/nonexistent"
        with self.assertLogs("glyphboard.power", "WARNING"):
            self.monitor()
        self.assertEqual(self.seen, [(False, False)])


if __name__ == "__main__":
    unittest.main()
