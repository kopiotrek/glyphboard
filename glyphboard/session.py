"""Tells whether the user is away: idle for a while, or the screen is locked.

SPDX-License-Identifier: GPL-2.0-or-later

Signal driven like power.py, on the session bus. GNOME's compositor does the idle timing;
this process sleeps until it is told. Elsewhere the services are absent and the user
simply counts as present.
"""

from __future__ import annotations

import logging
from typing import Callable

from .power import CALL_TIMEOUT_MS, BusMonitor

log = logging.getLogger(__name__)

IDLE_AFTER_MS = 5 * 60 * 1000

IDLE = "org.gnome.Mutter.IdleMonitor"
IDLE_PATH = "/org/gnome/Mutter/IdleMonitor/Core"
SAVER = "org.gnome.ScreenSaver"
SAVER_PATH = "/org/gnome/ScreenSaver"


class SessionMonitor(BusMonitor):
    """Calls on_presence(idle, locked), from its own thread, at the start and upon changes."""

    thread_name = "session"
    unavailable = "idle and lock detection is unavailable"

    def __init__(self, on_presence: Callable[[bool, bool], None],
                 bus_address: str | None = None, idle_after_ms: int = IDLE_AFTER_MS):
        super().__init__(bus_address)
        self._on_presence = on_presence
        self._idle_after = idle_after_ms
        self._idle = self._locked = False
        self._reported: tuple[bool, bool] | None = None
        self._idle_watch: int | None = None     # fires each time the user goes idle
        self._active_watch: int | None = None   # fires once, when the user returns

    def _bus_type(self, Gio):
        return Gio.BusType.SESSION

    def _report(self) -> None:
        current = (self._idle, self._locked)
        if current != self._reported:
            self._reported = current
            log.debug("user: idle=%s locked=%s", *current)
            self._on_presence(*current)

    def _subscribe(self) -> None:
        none = self._Gio.DBusSignalFlags.NONE
        self._bus.signal_subscribe(IDLE, IDLE, "WatchFired", IDLE_PATH, None, none,
                                   self._watch_fired)
        self._bus.signal_subscribe(SAVER, SAVER, "ActiveChanged", SAVER_PATH, None, none,
                                   self._active_changed)
        for name in (IDLE, SAVER):
            self._bus.signal_subscribe("org.freedesktop.DBus", "org.freedesktop.DBus",
                                       "NameOwnerChanged", "/org/freedesktop/DBus", name, none,
                                       self._owner_changed)
        self._watch_idle()
        self._read_locked()

    def _call(self, name: str, path: str, method: str, args=None):
        """First result value, or None when the service is not there."""
        GLib = self._GLib
        try:
            reply = self._bus.call_sync(name, path, name, method, args, None,
                                        self._Gio.DBusCallFlags.NO_AUTO_START,
                                        CALL_TIMEOUT_MS, None)
        except GLib.Error as exc:
            log.info("%s.%s is not available: %s", name, method, exc.message)
            return None
        return reply.unpack()[0]

    def _watch_idle(self) -> None:
        self._idle = False
        self._active_watch = None
        self._idle_watch = self._call(IDLE, IDLE_PATH, "AddIdleWatch",
                                      self._GLib.Variant("(t)", (self._idle_after,)))
        if self._idle_watch is not None:
            idle_time = self._call(IDLE, IDLE_PATH, "GetIdletime")
            if idle_time is not None and idle_time >= self._idle_after:
                self._went_idle()

    def _went_idle(self) -> None:
        if self._idle:
            return
        self._active_watch = self._call(IDLE, IDLE_PATH, "AddUserActiveWatch")
        # Without a way to hear about the return, do not pause at all.
        self._idle = self._active_watch is not None

    def _read_locked(self) -> None:
        self._locked = bool(self._call(SAVER, SAVER_PATH, "GetActive"))

    def _watch_fired(self, _bus, _sender, _path, _iface, _signal, params) -> None:
        # The signal goes to every client; the numbers tell which watch it is.
        watch = params.unpack()[0]
        if watch == self._idle_watch:
            self._went_idle()
        elif watch == self._active_watch:
            self._active_watch = None
            self._idle = False
        self._report()

    def _active_changed(self, _bus, _sender, _path, _iface, _signal, params) -> None:
        self._locked = bool(params.unpack()[0])
        self._report()

    def _owner_changed(self, _bus, _sender, _path, _iface, _signal, params) -> None:
        name, _old, new = params.unpack()
        if name == IDLE:
            if new:
                self._watch_idle()
            else:
                self._idle, self._idle_watch, self._active_watch = False, None, None
        elif new:
            self._read_locked()
        else:
            self._locked = False
        self._report()
