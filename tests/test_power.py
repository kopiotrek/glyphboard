import itertools
import os
import shutil
import subprocess
import threading
import time
import unittest

from glyphboard import power
from glyphboard.power import Decision, PowerMonitor, decide


class DecideTest(unittest.TestCase):
    def check(self, expected, **overrides):
        args = {"on_battery": True, "profile": "power-saver", "power_sleep": True,
                "override": False, "suspended": False, **overrides}
        self.assertEqual(decide(**args), Decision(*expected))

    def test_policy(self):
        self.check((True, False, True))
        self.check((False, False, False), on_battery=False)
        self.check((False, False, False), profile="balanced")
        self.check((False, False, False), profile="unknown")
        self.check((False, False, False), power_sleep=False)
        self.check((False, True, False), override=True)
        self.check((False, False, False), override=True, on_battery=False)
        self.check((False, False, False), override=True, profile="performance")
        self.check((False, False, True), suspended=True, on_battery=False)
        self.check((False, True, True), suspended=True, override=True)

    def test_invariants(self):
        for battery, profile, setting, override, suspended in itertools.product(
                (False, True), ("power-saver", "balanced"), *[(False, True)] * 3):
            result = decide(on_battery=battery, profile=profile, power_sleep=setting,
                            override=override, suspended=suspended)
            saving = battery and profile == "power-saver"
            self.assertEqual(result.override, override and saving)
            self.assertEqual(result.lights_off, suspended or result.sleeping)
            self.assertFalse(result.sleeping and (result.override or not saving))


INTERFACES = """<node>
<interface name='org.freedesktop.UPower'>
  <property name='OnBattery' type='b' access='read'/></interface>
<interface name='org.freedesktop.UPower.PowerProfiles'>
  <property name='ActiveProfile' type='s' access='read'/></interface>
<interface name='net.hadess.PowerProfiles'>
  <property name='ActiveProfile' type='s' access='read'/></interface>
<interface name='org.freedesktop.login1.Manager'>
  <method name='Inhibit'><arg type='s' direction='in'/><arg type='s' direction='in'/>
    <arg type='s' direction='in'/><arg type='s' direction='in'/>
    <arg type='h' direction='out'/></method></interface>
<interface name='org.gnome.Mutter.IdleMonitor'>
  <method name='GetIdletime'><arg type='t' direction='out'/></method>
  <method name='AddIdleWatch'><arg type='t' direction='in'/>
    <arg type='u' direction='out'/></method>
  <method name='AddUserActiveWatch'><arg type='u' direction='out'/></method></interface>
<interface name='org.gnome.ScreenSaver'>
  <method name='GetActive'><arg type='b' direction='out'/></method></interface>
</node>"""


class FakeSystem:
    """UPower, power-profiles-daemon, logind and GNOME's session services on a private bus."""

    def __init__(self, address):
        from gi.repository import Gio, GLib
        self.Gio, self.GLib = Gio, GLib
        self.address = address
        self.values = {"OnBattery": GLib.Variant("b", False),
                       "ActiveProfile": GLib.Variant("s", "balanced")}
        self.idle_time, self.locked, self.watches = 0, False, []
        self.inhibitors = []    # read ends; EOF means released
        self.context = GLib.MainContext.new()
        self.loop = GLib.MainLoop.new(self.context, False)
        self.buses = {}
        self.ready = threading.Event()
        threading.Thread(target=self._run, daemon=True).start()
        self.ready.wait(5)

    def _run(self):
        self.context.push_thread_default()
        self.node = self.Gio.DBusNodeInfo.new_for_xml(INTERFACES)
        self.ready.set()
        self.loop.run()

    def call(self, function, *args):
        """Run in the service thread."""
        done = threading.Event()

        def run():
            function(*args)
            done.set()
            return False

        self.context.invoke_full(self.GLib.PRIORITY_DEFAULT, run)
        if not done.wait(5):
            raise AssertionError("fake system is stuck")

    def own(self, name, path, interface=None):
        self.call(self._own, name, path, interface or name)

    def _own(self, name, path, interface):
        flags = (self.Gio.DBusConnectionFlags.AUTHENTICATION_CLIENT
                 | self.Gio.DBusConnectionFlags.MESSAGE_BUS_CONNECTION)
        bus = self.Gio.DBusConnection.new_for_address_sync(self.address, flags, None, None)
        bus.register_object(path, self.node.lookup_interface(interface), self._method,
                            lambda _b, _s, _p, _i, prop: self.values[prop], None)
        bus.call_sync("org.freedesktop.DBus", "/org/freedesktop/DBus", "org.freedesktop.DBus",
                      "RequestName", self.GLib.Variant("(su)", (name, 0)), None, 0, -1, None)
        self.buses[name] = bus, path

    def disown(self, name):
        bus, _path = self.buses.pop(name)
        bus.close_sync(None)

    def _method(self, _bus, _sender, _path, _iface, method, params, invocation):
        if method != "Inhibit":
            if method.startswith("Add"):
                self.watches.append((method, *params.unpack()))
            kind, value = {"GetIdletime": ("(t)", self.idle_time),
                           "GetActive": ("(b)", self.locked)}.get(
                               method, ("(u)", len(self.watches)))
            invocation.return_value(self.GLib.Variant(kind, (value,)))
            return
        assert params.unpack()[0::3] == ("sleep", "delay")
        read, write = os.pipe()
        fds = self.Gio.UnixFDList.new()
        fds.append(write)
        os.close(write)
        self.inhibitors.append(read)
        invocation.return_value_with_unix_fd_list(self.GLib.Variant("(h)", (0,)), fds)

    def change(self, name, prop, value):
        self.values[prop] = value
        bus, path = self.buses[name]
        bus.emit_signal(None, path, "org.freedesktop.DBus.Properties", "PropertiesChanged",
                        self.GLib.Variant("(sa{sv}as)", (name, {prop: value}, [])))

    def emit(self, name, signal, kind, value):
        bus, path = self.buses[name]
        bus.emit_signal(None, path, name, signal, self.GLib.Variant(kind, (value,)))

    def prepare_for_sleep(self, suspending):
        bus, path = self.buses[power.LOGIN]
        bus.emit_signal(None, path, power.LOGIN_MANAGER, "PrepareForSleep",
                        self.GLib.Variant("(b)", (suspending,)))

    def close(self):
        for name in list(self.buses):
            self.disown(name)
        self.loop.quit()
        for fd in self.inhibitors:
            os.close(fd)


@unittest.skipUnless(shutil.which("dbus-daemon"), "needs dbus-daemon")
class BusCase(unittest.TestCase):
    def setUp(self):
        daemon = subprocess.Popen(
            ["dbus-daemon", "--session", "--nofork", "--print-address"],
            stdout=subprocess.PIPE, text=True)
        self.addCleanup(daemon.stdout.close)
        self.addCleanup(daemon.wait)
        self.addCleanup(daemon.terminate)
        self.address = daemon.stdout.readline().strip()
        self.system = FakeSystem(self.address)
        self.addCleanup(self.system.close)

    def wait(self, check):
        deadline = time.monotonic() + 3
        while not check():
            self.assertLess(time.monotonic(), deadline)
            time.sleep(0.01)


class MonitorTest(BusCase):
    def setUp(self):
        super().setUp()
        self.power, self.suspend = [], []

    def monitor(self, grace=100):
        monitor = PowerMonitor(lambda *args: self.power.append(args),
                               lambda *args: self.suspend.append(args), self.address, grace)
        self.addCleanup(monitor.stop)
        self.assertTrue(monitor.start())
        return monitor

    def own_all(self, *profile_names):
        self.system.own(power.UPOWER, power.UPOWER_PATH)
        for name in profile_names:
            self.system.own(name, dict(power.PROFILE_SERVICES)[name])
        self.system.own(power.LOGIN, power.LOGIN_PATH, power.LOGIN_MANAGER)

    def set(self, name, value):
        GLib = self.system.GLib
        if isinstance(value, bool):
            self.system.change(name, "OnBattery", GLib.Variant("b", value))
        else:
            self.system.change(name, "ActiveProfile", GLib.Variant("s", value))

    def test_both_profile_names(self):
        for name, _path in power.PROFILE_SERVICES:
            with self.subTest(name=name):
                self.power.clear()
                self.own_all(name)
                monitor = self.monitor()
                self.assertEqual(self.power, [(False, "balanced")])
                self.set(power.UPOWER, True)
                self.set(name, "power-saver")
                self.wait(lambda: self.power[-1] == (True, "power-saver"))
                monitor.stop()
                self.set(name, "balanced")
                self.set(power.UPOWER, False)
                for owned in list(self.system.buses):
                    self.system.disown(owned)

    def test_absent_services_then_appearing(self):
        self.monitor()
        self.assertEqual(self.power, [(False, "unknown")])
        self.system.values["ActiveProfile"] = self.system.GLib.Variant("s", "power-saver")
        self.own_all("net.hadess.PowerProfiles")
        self.wait(lambda: self.power[-1] == (False, "power-saver"))

    def test_restart_is_invisible_but_removal_is_not(self):
        name = "net.hadess.PowerProfiles"
        self.own_all(name)
        self.monitor(grace=500)
        self.set(name, "power-saver")
        self.wait(lambda: self.power[-1] == (False, "power-saver"))
        count = len(self.power)
        self.system.disown(name)
        self.system.own(name, dict(power.PROFILE_SERVICES)[name])
        time.sleep(0.7)
        self.assertEqual(len(self.power), count)
        self.set(name, "balanced")     # the new owner is listened to
        self.wait(lambda: self.power[-1] == (False, "balanced"))
        self.system.disown(name)
        self.wait(lambda: self.power[-1] == (False, "unknown"))

    def test_suspend_inhibitor_cycle(self):
        self.own_all()
        self.monitor()
        held = self.system.inhibitors
        self.assertEqual(len(held), 1)
        os.set_blocking(held[0], False)
        self.system.prepare_for_sleep(True)
        self.wait(lambda: self.suspend)
        suspending, done = self.suspend[0]
        self.assertTrue(suspending)
        with self.assertRaises(BlockingIOError):
            os.read(held[0], 1)        # still held until the lights are off
        done()
        done()                         # harmless twice
        self.assertEqual(os.read(held[0], 1), b"")
        self.system.prepare_for_sleep(False)
        self.wait(lambda: len(held) == 2 and len(self.suspend) == 2)
        self.assertFalse(self.suspend[1][0])

    def test_no_bus(self):
        self.address = "unix:path=/nonexistent"
        with self.assertLogs("glyphboard.power", "WARNING"):
            self.monitor()
        self.assertEqual(self.power, [(False, "unknown")])


if __name__ == "__main__":
    unittest.main()
