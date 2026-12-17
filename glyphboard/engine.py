"""The engine: owns the state, the power decision and, in one worker thread, the devices.

SPDX-License-Identifier: GPL-2.0-or-later

Every input (HTTP, D-Bus) only swaps in new values under the lock and wakes the worker,
which then compares what the devices should show with what they show. Bursts therefore
coalesce by themselves. When nothing is pending the worker waits without a timeout. Timed
waits are one-shot deadlines after a change (save the state, close the fds) and, only while
a custom animation is really playing, the moment its picture changes next.
"""

from __future__ import annotations

import json
import logging
import threading
import time
from typing import Callable

from . import power
from .anim import MAX_ANIMATIONS, AnimStore, Clip, Player, effective_fps, validate
from .state import NotFound, Schema, StateError, Store, parse_color, parse_led

log = logging.getLogger(__name__)

SAVE_DELAY = 2.0    # at most one state write per this many seconds while dragging
CLOSE_DELAY = 2.0   # open hidraw fds keep the USB interface polling, so do not hold them
IDENTIFY_BRIGHTNESS = 40
MIN_REST = 0.005    # between animation frames, when the device is slower than the animation


class Conflict(Exception):
    """The request makes sense but not right now (HTTP 409)."""


class StorageError(Exception):
    """An animation file could not be read or written (HTTP 500)."""


class _Device:
    """One controller: opened on demand, closed when quiet, independent of the other one."""

    def __init__(self, name: str, factory: Callable[[], object],
                 write: Callable[[object, tuple], None]):
        self.name = name
        self.status = "ok"
        self.handle = None
        self._factory = factory
        self._write = write
        self._shown: tuple | None = None   # None = unknown

    def invalidate(self) -> None:
        self._shown = None

    def show(self, target: tuple) -> bool:
        """Bring the device to `target`. Returns whether anything was attempted."""
        if target == self._shown:
            return False
        was_open = self.handle is not None
        try:
            try:
                self._send(target)
            except Exception:
                if not was_open:
                    raise
                # The fd may be stale (device re-enumerated): one fresh try, no loop.
                self.close()
                self._send(target)
        except Exception as exc:  # noqa: BLE001 - one broken device must not stop the other
            self.close()
            self._shown = None
            message = str(exc) or type(exc).__name__
            if message != self.status:
                log.warning("%s: %s", self.name, message,
                            exc_info=log.isEnabledFor(logging.DEBUG))
            self.status = message
        else:
            if self.status != "ok":
                log.info("%s: working again", self.name)
            self.status = "ok"
            if self._shown is None or self._shown[0] != target[0] or target[0] != "rows":
                log.debug("%s: %s", self.name, target[0])
            self._shown = target
        return True

    def _send(self, target: tuple) -> None:
        if self.handle is None:
            self.handle = self._factory()
        self._write(self.handle, target)

    def close(self) -> None:
        handle, self.handle = self.handle, None
        if handle is not None:
            try:
                handle.close()
            except Exception as exc:  # noqa: BLE001
                log.debug("%s: close failed: %s", self.name, exc)


def _write_keyboard(device, target: tuple) -> None:
    kind = target[0]
    if kind == "off":
        device.off()
    elif kind == "rows":
        device.show_rows(target[1], target[2])
    elif kind == "show":
        device.show(target[1], target[2])
    else:
        _kind, name, speed, brightness, color, direction = target
        device.effect(name, speed=speed, brightness=brightness, color=color,
                      direction=direction)


def _write_lightbar(device, target: tuple) -> None:
    if target[0] == "off":
        device.off()
    else:
        device.set(target[1], target[2])


OFF = ("off",)


class Engine:
    def __init__(self, schema: Schema, store: Store,
                 keyboard_factory: Callable[[], object],
                 lightbar_factory: Callable[[], object],
                 save_delay: float = SAVE_DELAY, close_delay: float = CLOSE_DELAY):
        self.schema = schema
        self._store = store
        self._save_delay = save_delay
        self._close_delay = close_delay
        self._key_leds = {key["id"]: key["leds"] for key in schema.layout["keys"]}
        self._keyboard = _Device("keyboard", keyboard_factory, _write_keyboard)
        self._lightbar = _Device("lightbar", lightbar_factory, _write_lightbar)

        self._anim_store = AnimStore(schema, store.path.parent / "animations")
        self._files = threading.Lock()          # one writer of animation files at a time

        # Used by the worker thread only.
        self._player: Player | None = None
        self._clip_id: tuple | None = None      # what the player has loaded
        self._play_at: float | None = None      # next picture change; None = not playing
        self._play_brightness = 0
        self._held = False                      # paused because the user is away

        self._cond = threading.Condition()      # guards everything below
        self._animations = self._anim_store.index()   # replaced, never modified
        self._state = self._usable(store.load())
        self._idle = self._locked = False
        self._on_battery = False
        self._profile = "unknown"
        self._override = False
        self._suspended = False
        self._identify: str | None = None
        self._hw = {"keyboard": "ok", "lightbar": "ok"}
        self._dirty = True                      # devices may need a write
        self._force = False                     # devices have lost their contents
        self._unsaved = False
        self._save_at: float | None = None
        self._suspend_done: list[Callable[[], None]] = []
        self._stopping = False
        self._thread: threading.Thread | None = None

        # Separate condition for SSE listeners: the worker must not be woken by, or wait
        # for, readers. Lock order: _cond, then _events.
        self._events = threading.Condition()
        self._version = 0
        self._closed = False
        self._json_cache: tuple[int, bytes] | None = None

    def _usable(self, state: dict) -> dict:
        """Fall back to paint when the current animation is gone."""
        animation = state["animation"]
        if animation["name"] is not None and animation["name"] not in self._animations:
            log.warning("animation %r is missing", animation["name"])
            state = {**state, "animation": {**animation, "name": None}}
        if state["mode"] == "anim" and state["animation"]["name"] is None:
            state = {**state, "mode": "paint"}
        return state

    # -- lifecycle --------------------------------------------------------------------------

    def start(self) -> None:
        self._thread = threading.Thread(target=self._run, name="engine", daemon=True)
        self._thread.start()

    def stop(self) -> None:
        """Flush state, close the devices, leave the lights as they are."""
        with self._cond:
            self._stopping = True
            self._cond.notify()
        with self._events:
            self._closed = True
            self._events.notify_all()
        if self._thread is not None:
            self._thread.join(5)

    # -- reading ------------------------------------------------------------------------------

    def _decide(self) -> power.Decision:
        return power.decide(on_battery=self._on_battery, profile=self._profile,
                            power_sleep=self._state["power_sleep"],
                            override=self._override, suspended=self._suspended)

    def _anim_status(self) -> dict:
        state = self._state
        paused = None
        if state["mode"] == "anim":
            if not state["brightness"] or self._decide().lights_off:
                paused = "dark"
            elif self._locked:
                paused = "locked"
            elif self._idle:
                paused = "idle"
        return {
            "playing": (state["mode"] == "anim" and paused is None
                        and self._identify is None and self._hw["keyboard"] == "ok"),
            "paused": paused,
            "fps": effective_fps(state["animation"]["fps"], self._on_battery),
        }

    def snapshot(self) -> dict:
        with self._cond:
            return self._snapshot()

    def _snapshot(self) -> dict:
        return {
            "state": self._state,
            "power": {
                "on_battery": self._on_battery,
                "profile": self._profile,
                "sleeping": self._decide().sleeping,
                "override": self._override,
                "suspended": self._suspended,
            },
            "hw": dict(self._hw),
            "effects": self.schema.effects,
            "animations": self._animations,
            "anim": self._anim_status(),
        }

    def snapshot_json(self) -> tuple[int, bytes]:
        """(version, encoded snapshot); encoded once per version however many listen."""
        with self._cond:
            version, cached = self._version, self._json_cache
            if cached is not None and cached[0] == version:
                return cached
            snapshot = self._snapshot()
        # States are immutable, so encoding is safe outside the lock.
        encoded = version, json.dumps(snapshot, separators=(",", ":")).encode()
        with self._cond:
            if self._version == version:
                self._json_cache = encoded
        return encoded

    def wait_change(self, seen: int, cancelled: Callable[[], bool]) -> bool:
        """Block (no timeout) until the version differs from `seen`. False = give up."""
        with self._events:
            self._events.wait_for(
                lambda: self._closed or cancelled() or self._version != seen)
            return not (self._closed or cancelled())

    def wake_listeners(self) -> None:
        with self._events:
            self._events.notify_all()

    # -- changes (lock held) ---------------------------------------------------------------------

    def _changed(self) -> None:
        with self._events:
            self._version += 1
            self._events.notify_all()

    def _kick(self) -> None:
        self._dirty = True
        self._cond.notify()

    def _settle_power(self) -> None:
        """Re-evaluate the policy after one of its inputs changed."""
        decision = self._decide()
        self._override = decision.override
        if decision.lights_off:
            self._identify = None

    def _update(self, change: Callable[[dict], dict], keep_identify: bool = False) -> dict:
        with self._cond:
            new = change(self._state)
            if not keep_identify:
                self._identify = None
            if new != self._state:
                self._state = new
                self._settle_power()
                self._unsaved = True
                if self._save_at is None:
                    self._save_at = time.monotonic() + self._save_delay
                self._changed()
            self._kick()   # even when equal: it retries a device that failed
            return self._snapshot()

    # -- commands ------------------------------------------------------------------------------------

    def patch(self, body) -> dict:
        # Saving a calibration result must not end the calibration.
        calibrating = isinstance(body, dict) and set(body) <= {"led_overrides"}

        def change(state: dict) -> dict:
            new = self.schema.patch(state, body)
            name = new["animation"]["name"]
            if name is None and new["mode"] == "anim":
                if "mode" in body:
                    raise StateError("choose an animation first")
                new["mode"] = "paint"
            elif name is not None and name not in self._animations:
                raise StateError("animation.name: there is no such animation")
            return new

        return self._update(change, keep_identify=calibrating)

    def paint(self, body) -> dict:
        return self._update(lambda s: self.schema.paint(s, body))

    def save_art(self, name: str, body) -> dict:
        return self._update(lambda s: self.schema.save_art(s, name, body))

    def delete_art(self, name: str) -> dict:
        return self._update(lambda s: self.schema.delete_art(s, name))

    def load_art(self, name: str) -> dict:
        return self._update(lambda s: self.schema.load_art(s, name))

    # Animation files are read and written in the calling thread, outside the engine lock.

    def save_animation(self, name: str, body) -> dict:
        name = self.schema.art_name(name)
        animation, _frames = validate(self.schema, body)
        with self._files:
            if name not in self._animations and len(self._animations) >= MAX_ANIMATIONS:
                raise StateError(
                    f"at most {MAX_ANIMATIONS} animations can be saved, delete one first")
            try:
                meta = self._anim_store.save(name, animation)
            except OSError as exc:
                raise StorageError(f"cannot save the animation: {exc.strerror}") from exc
            with self._cond:
                if self._animations.get(name) != meta:
                    self._animations = dict(sorted({**self._animations, name: meta}.items()))
                    self._changed()
                    if self._state["animation"]["name"] == name:
                        self._kick()
                return self._snapshot()

    def read_animation(self, name: str) -> bytes:
        self._require_animation(name)
        try:
            return self._anim_store.read(name)
        except OSError as exc:
            raise StorageError(f"cannot read the animation: {exc.strerror}") from exc

    def delete_animation(self, name: str) -> dict:
        with self._files:
            self._require_animation(name)
            try:
                self._anim_store.delete(name)
            except OSError as exc:
                raise StorageError(f"cannot delete the animation: {exc.strerror}") from exc
            with self._cond:
                self._animations = {k: v for k, v in self._animations.items() if k != name}
                self._changed()
                if self._state["animation"]["name"] == name:
                    self._update(self._without_animation)
                return self._snapshot()

    def play_animation(self, name: str) -> dict:
        def change(state: dict) -> dict:
            fps = self._require_animation(name)["fps"]
            return {**state, "mode": "anim", "animation": {"name": name, "fps": fps}}
        return self._update(change)

    def _require_animation(self, name: str) -> dict:
        meta = self._animations.get(name)
        if meta is None:
            raise NotFound("there is no such animation")
        return meta

    @staticmethod
    def _without_animation(state: dict) -> dict:
        return {**state, "mode": "paint" if state["mode"] == "anim" else state["mode"],
                "animation": {**state["animation"], "name": None}}

    def set_presence(self, idle: bool, locked: bool) -> None:
        """The user went away or came back. Only animations care."""
        with self._cond:
            before = self._anim_status()
            self._idle, self._locked = idle, locked
            if self._anim_status() != before:
                self._changed()
                self._kick()

    def set_override(self, on: bool) -> dict:
        with self._cond:
            before = self._override
            self._override = on
            self._settle_power()     # drops it when there is nothing to override
            if self._override != before:
                self._changed()
            self._kick()
            return self._snapshot()

    def identify(self, led: str | None) -> None:
        if led is not None:
            led = self.schema.led(led)
        with self._cond:
            if led is not None and self._decide().lights_off:
                raise Conflict("The keyboard is asleep. Turn the lights on first.")
            self._identify = led
            self._kick()

    def set_power(self, on_battery: bool, profile: str) -> None:
        with self._cond:
            if (on_battery, profile) == (self._on_battery, self._profile):
                return
            self._on_battery, self._profile = on_battery, profile
            self._settle_power()
            self._changed()
            self._kick()

    def set_suspended(self, suspended: bool, done: Callable[[], None]) -> None:
        """`done` is called (from the worker) once the devices reflect the change."""
        with self._cond:
            self._suspended = suspended
            self._settle_power()
            if not suspended:
                self._force = True   # the controllers may have lost power
            self._suspend_done.append(done)
            self._changed()
            self._kick()

    # -- worker ------------------------------------------------------------------------------------------

    def _targets(self) -> tuple[tuple, tuple]:
        """What both devices should show (lock held)."""
        state = self._state
        if self._decide().lights_off:
            return OFF, OFF
        bar = state["lightbar"]
        lightbar = (("set", parse_color(bar["color"]), bar["brightness"])
                    if bar["on"] and bar["brightness"] else OFF)
        if self._identify is not None:
            return ("show", {parse_led(self._identify): (255, 255, 255)},
                    IDENTIFY_BRIGHTNESS), lightbar
        brightness = state["brightness"]
        if state["mode"] == "off" or not brightness:
            return OFF, lightbar
        if state["mode"] == "effect":
            effect = state["effect"]
            caps = self.schema.effects.get(effect["name"], {})
            return ("effect", effect["name"], effect["speed"], brightness,
                    parse_color(effect["color"]) if caps.get("color") else None,
                    effect["direction"] if caps.get("direction") else None), lightbar
        if state["mode"] == "anim":
            name = state["animation"]["name"]
            status = self._anim_status()
            return ("anim", name, self._animations[name]["rev"], status["fps"],
                    status["paused"] is not None, brightness,
                    state["led_overrides"]), lightbar
        matrix = {}
        overrides = state["led_overrides"]
        for key, color in state["colors"].items():
            rgb = parse_color(color)
            for led in overrides.get(key, self._key_leds[key]):
                matrix[parse_led(led)] = rgb
        return ("show", matrix, brightness), lightbar

    def _apply_keyboard(self, target: tuple) -> bool:
        """Show a target, starting or stopping playback. Returns whether it wrote."""
        now = time.monotonic()
        if target[0] != "anim":
            self._play_at = None
            self._held = False
            if self._player is not None:
                self._player.hold(now)
            return self._keyboard.show(target)
        _kind, name, rev, fps, held, brightness, overrides = target
        try:
            self._load_clip(name, rev, overrides)
        except (OSError, StateError) as exc:
            log.warning("cannot play animation %r: %s", name, exc)
            self._play_at = None
            with self._cond:
                animation = self._state["animation"]
                if self._state["mode"] == "anim" and animation["name"] == name \
                        and self._animations[name]["rev"] == rev:
                    self._update(self._without_animation)
            return False
        if held:
            self._player.hold(now)
        else:
            if self._held:
                # The firmware blanks the keys by itself after a while without typing, so
                # what was sent before can not be trusted: send everything again.
                self._keyboard.close()
                self._keyboard.invalidate()
            self._player.run(now, fps)
        self._held = held
        self._play_brightness = brightness
        return self._show_frame(now)

    def _load_clip(self, name: str, rev: int, overrides: dict) -> None:
        wanted = (name, rev, overrides)
        if self._clip_id == wanted:
            return
        animation, frames = self._anim_store.load(name)
        clip = Clip(animation["keys"], frames, self._key_leds, overrides)
        if self._player is not None and self._clip_id[:2] == wanted[:2]:
            self._player.replace(clip)
        else:
            self._player = Player(clip, animation["fps"])
        self._clip_id = wanted

    def _show_frame(self, now: float) -> bool:
        frame = self._player.frame(now)
        wrote = self._keyboard.show(("rows", frame.rows, self._play_brightness))
        if frame.next_at is None or self._keyboard.status != "ok":
            self._play_at = None   # a failed device waits for the next change, as always
        else:
            # A slow device misses deadlines; the player then skips to the frame that is due.
            self._play_at = max(frame.next_at, time.monotonic() + MIN_REST)
        return wrote

    def _run(self) -> None:
        close_at: float | None = None
        while True:
            with self._cond:
                while not (self._dirty or self._stopping):
                    deadlines = [t for t in (self._save_at, close_at, self._play_at) if t is not None]
                    if not deadlines:
                        self._cond.wait()
                        continue
                    remaining = min(deadlines) - time.monotonic()
                    if remaining <= 0:
                        break
                    self._cond.wait(remaining)
                stopping, dirty, force = self._stopping, self._dirty, self._force
                self._dirty = self._force = False
                if dirty:
                    keyboard, lightbar = self._targets()
                dark = self._decide().lights_off
                suspended = self._suspended
                done, self._suspend_done = self._suspend_done, []
                now = time.monotonic()
                to_save = None
                if self._unsaved and (stopping or suspended or (
                        self._save_at is not None and now >= self._save_at)):
                    to_save = self._state
                    self._unsaved = False
                    self._save_at = None

            devices = (self._keyboard, self._lightbar)
            if dirty:
                if force:
                    for device in devices:
                        device.close()
                        device.invalidate()
                wrote = self._apply_keyboard(keyboard)
                wrote = self._lightbar.show(lightbar) or wrote
                if wrote or (close_at is None and self._keyboard.handle is not None):
                    close_at = time.monotonic() + self._close_delay
                self._publish_hw()
            elif self._play_at is not None and now >= self._play_at and not stopping:
                self._show_frame(now)
                self._publish_hw()
            if dark or stopping or (close_at is not None and time.monotonic() >= close_at):
                for device in devices:
                    # A playing animation keeps the keyboard open; a later change closes it.
                    if device is self._lightbar or self._play_at is None or dark or stopping:
                        device.close()
                close_at = None
            if to_save is not None:
                self._save(to_save)
            for callback in done:
                try:
                    callback()
                except Exception:  # noqa: BLE001
                    log.exception("suspend callback failed")
            if stopping:
                return

    def _publish_hw(self) -> None:
        hw = {"keyboard": self._keyboard.status, "lightbar": self._lightbar.status}
        if hw != self._hw:   # only this thread writes it
            with self._cond:
                self._hw = hw
                self._changed()

    def _save(self, state: dict) -> None:
        try:
            self._store.save(state)
        except OSError as exc:
            log.error("cannot save the state: %s", exc)
            with self._cond:
                self._unsaved = True   # retried with the next change or at shutdown
