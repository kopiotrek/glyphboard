"""Power awareness, entirely signal driven: nothing here polls.

SPDX-License-Identifier: GPL-2.0-or-later

`decide` is the pure sleep policy. `PowerMonitor` runs a GLib main loop in one thread and
forwards UPower, power-profiles-daemon and logind signals to callbacks.
"""

from __future__ import annotations

import logging
import os
import threading
from typing import Callable, NamedTuple

log = logging.getLogger(__name__)

POWER_SAVER = "power-saver"


class Decision(NamedTuple):
    sleeping: bool    # dark because of battery + power saver
    override: bool    # override after clearing a stale one
    lights_off: bool  # sleeping, or the machine is suspending


def decide(*, on_battery: bool, profile: str, power_sleep: bool,
           override: bool, suspended: bool) -> Decision:
    """The sleep policy. An override only lives as long as the condition it overrides."""
    saving = on_battery and profile == POWER_SAVER
    override = override and saving
    sleeping = saving and power_sleep and not override
    return Decision(sleeping, override, sleeping or suspended)


UPOWER = "org.freedesktop.UPower"
UPOWER_PATH = "/org/freedesktop/UPower"
# (bus name == interface, object path), preferred name first.
PROFILE_SERVICES = (
    ("org.freedesktop.UPower.PowerProfiles", "/org/freedesktop/UPower/PowerProfiles"),
    ("net.hadess.PowerProfiles", "/net/hadess/PowerProfiles"),
)
LOGIN = "org.freedesktop.login1"
LOGIN_PATH = "/org/freedesktop/login1"
LOGIN_MANAGER = "org.freedesktop.login1.Manager"
PROPERTIES = "org.freedesktop.DBus.Properties"

CALL_TIMEOUT_MS = 5000
# A restarting service disappears briefly. Its last value is kept this long (one-shot
# timer) so that the lights do not flash on and an override is not lost.
VANISH_GRACE_MS = 5000


class BusMonitor:
    """A thread with a GLib loop and a private connection to one message bus."""

    thread_name = "bus"
    unavailable = "D-Bus is unavailable"

    def __init__(self, bus_address: str | None = None):
        self._address = bus_address
        self._ready = threading.Event()
        self._thread: threading.Thread | None = None
        self._loop = None
        self._bus = None

    def start(self, timeout: float = 10.0) -> bool:
        """Start, and return once the first readings have been reported."""
        self._thread = threading.Thread(target=self._run, name=self.thread_name, daemon=True)
        self._thread.start()
        return self._ready.wait(timeout)

    def stop(self) -> None:
        if self._loop is not None:
            self._loop.quit()
        if self._thread is not None:
            self._thread.join(5)

    def _bus_type(self, Gio):
        return Gio.BusType.SYSTEM

    def _subscribe(self) -> None:
        raise NotImplementedError

    def _report(self) -> None:
        raise NotImplementedError

    def _cleanup(self) -> None:
        pass

    def _run(self) -> None:
        try:
            from gi.repository import Gio, GLib
            self._Gio, self._GLib = Gio, GLib
            context = GLib.MainContext.new()
            context.push_thread_default()
            address = self._address or Gio.dbus_address_get_for_bus_sync(
                self._bus_type(Gio), None)
            flags = (Gio.DBusConnectionFlags.AUTHENTICATION_CLIENT
                     | Gio.DBusConnectionFlags.MESSAGE_BUS_CONNECTION)
            # A private connection: the shared one would kill the process if the bus went away.
            self._bus = Gio.DBusConnection.new_for_address_sync(address, flags, None, None)
            self._loop = GLib.MainLoop.new(context, False)
            self._subscribe()
        except Exception as exc:  # noqa: BLE001 - lighting must work without D-Bus
            log.warning("%s: %s", self.unavailable, exc)
            self._report()
            self._ready.set()
            return
        self._report()
        self._ready.set()
        try:
            self._loop.run()
        finally:
            self._cleanup()
            self._bus.close_sync(None)
            context.pop_thread_default()


class PowerMonitor(BusMonitor):
    """Calls on_power(on_battery, profile) and on_suspend(suspending, done).

    When suspending is true, `done` must be called once the lights are off: it releases
    the logind delay inhibitor, which lets the suspend go ahead. Callbacks run in the
    monitor thread and must not block.
    """

    thread_name = "power"
    unavailable = "power awareness is unavailable"

    def __init__(self, on_power: Callable[[bool, str], None],
                 on_suspend: Callable[[bool, Callable[[], None]], None],
                 bus_address: str | None = None,
                 vanish_grace_ms: int = VANISH_GRACE_MS):
        super().__init__(bus_address)
        self._on_power = on_power
        self._on_suspend = on_suspend
        self._grace = vanish_grace_ms
        self._on_battery: bool | None = None
        self._profiles: dict[str, str] = {}
        self._reported: tuple[bool, str] | None = None
        self._forget: dict[str, object] = {}   # bus name -> pending one-shot GLib source
        self._inhibitor: int | None = None

    @property
    def on_battery(self) -> bool:
        return bool(self._on_battery)

    @property
    def profile(self) -> str:
        for name, _path in PROFILE_SERVICES:
            if name in self._profiles:
                return self._profiles[name]
        return "unknown"

    # -- monitor thread -----------------------------------------------------------------

    def _cleanup(self) -> None:
        self._release(self._take_inhibitor())

    def _subscribe(self) -> None:
        Gio = self._Gio
        none = Gio.DBusSignalFlags.NONE
        # Subscribe before reading, so that no change can fall in between.
        for name, path in ((UPOWER, UPOWER_PATH), *PROFILE_SERVICES):
            self._bus.signal_subscribe(name, PROPERTIES, "PropertiesChanged", path, name,
                                       none, self._properties_changed)
            self._bus.signal_subscribe("org.freedesktop.DBus", "org.freedesktop.DBus",
                                       "NameOwnerChanged", "/org/freedesktop/DBus", name,
                                       none, self._owner_changed)
            self._read(name, path)
        self._bus.signal_subscribe(LOGIN, LOGIN_MANAGER, "PrepareForSleep", LOGIN_PATH, None,
                                   none, self._prepare_for_sleep)
        self._inhibit()

    def _read(self, name: str, path: str) -> None:
        GLib = self._GLib
        prop = "OnBattery" if name == UPOWER else "ActiveProfile"
        try:
            reply = self._bus.call_sync(
                name, path, PROPERTIES, "Get", GLib.Variant("(ss)", (name, prop)),
                GLib.VariantType("(v)"), self._Gio.DBusCallFlags.NONE, CALL_TIMEOUT_MS, None)
        except GLib.Error as exc:
            log.info("%s is not available: %s", name, exc.message)
            return
        self._store(name, {prop: reply.unpack()[0]})

    def _store(self, name: str, changed: dict) -> None:
        if name == UPOWER and isinstance(changed.get("OnBattery"), bool):
            self._on_battery = changed["OnBattery"]
        elif name != UPOWER and isinstance(changed.get("ActiveProfile"), str):
            self._profiles[name] = changed["ActiveProfile"]

    def _report(self) -> None:
        current = (self.on_battery, self.profile)
        if current != self._reported:
            self._reported = current
            log.info("power: on_battery=%s profile=%s", *current)
            self._on_power(*current)

    def _properties_changed(self, _bus, _sender, path, _iface, _signal, params) -> None:
        name, changed, invalidated = params.unpack()
        self._store(name, changed)
        if "OnBattery" in invalidated or "ActiveProfile" in invalidated:
            self._read(name, path)
        self._report()

    def _owner_changed(self, _bus, _sender, _path, _iface, _signal, params) -> None:
        name, _old, new = params.unpack()
        pending = self._forget.pop(name, None)
        if pending is not None:
            pending.destroy()
        if new:
            self._read(name, dict(((UPOWER, UPOWER_PATH), *PROFILE_SERVICES))[name])
            self._report()
            return
        source = self._GLib.timeout_source_new(self._grace)
        source.set_callback(self._vanished, name)
        source.attach(self._loop.get_context())
        self._forget[name] = source

    def _vanished(self, name: str) -> bool:
        self._forget.pop(name, None)
        if name == UPOWER:
            self._on_battery = None
        else:
            self._profiles.pop(name, None)
        self._report()
        return False  # one-shot

    # -- suspend --------------------------------------------------------------------------

    def _inhibit(self) -> None:
        GLib = self._GLib
        try:
            reply, fds = self._bus.call_with_unix_fd_list_sync(
                LOGIN, LOGIN_PATH, LOGIN_MANAGER, "Inhibit",
                GLib.Variant("(ssss)", ("sleep", "glyphboard",
                                        "Turn keyboard lights off before suspend", "delay")),
                GLib.VariantType("(h)"), self._Gio.DBusCallFlags.NONE, CALL_TIMEOUT_MS,
                None, None)
            self._inhibitor = fds.get(reply.unpack()[0])
        except GLib.Error as exc:
            log.warning("no suspend inhibitor: %s", exc.message)

    def _take_inhibitor(self) -> int | None:
        fd, self._inhibitor = self._inhibitor, None
        return fd

    @staticmethod
    def _release(fd: int | None) -> None:
        if fd is not None:
            os.close(fd)

    def _prepare_for_sleep(self, _bus, _sender, _path, _iface, _signal, params) -> None:
        suspending = params.unpack()[0]
        log.info("system is %s", "suspending" if suspending else "resuming")
        if suspending:
            # Bound to this one fd, so a late call can not release the next inhibitor.
            held = [self._take_inhibitor()]
            lock = threading.Lock()

            def done() -> None:
                with lock:
                    fd, held[0] = held[0], None
                self._release(fd)

            self._on_suspend(True, done)
        else:
            if self._inhibitor is None:
                self._inhibit()
            self._on_suspend(False, lambda: None)
