"""Custom animations: validation, one-file-per-animation storage and playback timing.

SPDX-License-Identifier: GPL-2.0-or-later

The browser compiles an animation into finished frames; this module never draws anything.
Frames are turned into ready device rows once, when an animation is loaded.
"""

from __future__ import annotations

import base64
import binascii
import hashlib
import json
import logging
import math
import os
from bisect import bisect_right
from pathlib import Path
from typing import NamedTuple

from .hw import RowPacker
from .state import Schema, StateError, atomic_write, parse_led

log = logging.getLogger(__name__)

VERSION = 1
MIN_FPS, MAX_FPS = 1, 25
BATTERY_FPS = 8
MAX_FRAMES = 480
MAX_RECIPE = 200 * 1024
MAX_ANIMATIONS = 50
SUFFIX = ".anim"


def effective_fps(fps: int, on_battery: bool) -> int:
    return min(fps, BATTERY_FPS) if on_battery else fps


# --- validation ----------------------------------------------------------------------------


def _encode(value) -> bytes:
    return json.dumps(value, separators=(",", ":")).encode()


def validate(schema: Schema, body) -> tuple[dict, list[bytes]]:
    """Check an animation object strictly. Returns it with its decoded frames."""
    if not isinstance(body, dict):
        raise StateError("animation must be an object")
    unknown = set(body) - {"version", "fps", "keys", "frames", "recipe"}
    if unknown:
        raise StateError(f"animation: unknown field {min(unknown)[:40]!r}")
    version, fps, keys, frames = (body.get(k) for k in ("version", "fps", "keys", "frames"))
    if isinstance(version, bool) or version != VERSION or not isinstance(version, int):
        raise StateError(f"version must be {VERSION}")
    if isinstance(fps, bool) or not isinstance(fps, int) or not MIN_FPS <= fps <= MAX_FPS:
        raise StateError(f"fps must be a whole number from {MIN_FPS} to {MAX_FPS}")
    if not isinstance(keys, list) or not keys:
        raise StateError("keys must be a list of key ids")
    for key in keys:
        if not isinstance(key, str) or key not in schema.key_ids:
            raise StateError(f"keys: unknown key id {repr(key)[:40]}")
    if len(set(keys)) != len(keys):
        raise StateError("keys: the same key id appears twice")
    if not isinstance(frames, list) or not 1 <= len(frames) <= MAX_FRAMES:
        raise StateError(f"frames must be a list of 1 to {MAX_FRAMES} frames")
    decoded = []
    for number, frame in enumerate(frames):
        try:
            data = base64.b64decode(frame, validate=True) if isinstance(frame, str) else None
        except (binascii.Error, ValueError):
            data = None
        if data is None:
            raise StateError(f"frame {number} is not valid base64")
        if len(data) != 3 * len(keys):
            raise StateError(
                f"frame {number} has {len(data)} bytes, expected {3 * len(keys)}")
        decoded.append(data)
    recipe = body.get("recipe", {})
    if not isinstance(recipe, dict):
        raise StateError("recipe must be an object")
    size = len(json.dumps(recipe, ensure_ascii=False, separators=(",", ":"))
               .encode("utf-8", "surrogatepass"))
    if size > MAX_RECIPE:
        raise StateError(f"recipe is larger than {MAX_RECIPE // 1024} KiB")
    return {"version": VERSION, "fps": fps, "keys": keys, "frames": frames,
            "recipe": recipe}, decoded


# --- storage ----------------------------------------------------------------------------------


class AnimStore:
    """A directory of files. Each has two lines: a small JSON header (name, frames, fps, rev),
    so that listing needs no full parse, and the animation object itself.

    Not locked: the engine serialises writers, and readers are safe because files are only
    ever replaced atomically.
    """

    def __init__(self, schema: Schema, directory: Path):
        self.schema = schema
        self.directory = directory

    def _path(self, name: str) -> Path:
        digest = hashlib.sha256(name.encode()).hexdigest()
        return self.directory / (digest[:32] + SUFFIX)

    def index(self) -> dict[str, dict]:
        """{name: {"frames", "fps", "rev"}} of every readable animation."""
        found = {}
        try:
            paths = sorted(self.directory.glob("*" + SUFFIX))
        except OSError as exc:
            log.error("cannot list %s: %s", self.directory, exc)
            return found
        for path in paths:
            try:
                with path.open("rb") as handle:
                    header = json.loads(handle.readline(4096))
                name = self.schema.art_name(header["name"])
                if self._path(name) != path:
                    raise ValueError("file name and animation name do not match")
                meta = {key: header[key] for key in ("frames", "fps", "rev")}
                if not all(type(value) is int for value in meta.values()) \
                        or not MIN_FPS <= meta["fps"] <= MAX_FPS:
                    raise ValueError("bad header")
            except (OSError, ValueError, KeyError, TypeError, RecursionError) as exc:
                log.warning("skipping damaged animation file %s: %s", path, exc)
                continue
            found[name] = meta
        return dict(sorted(found.items()))

    def save(self, name: str, animation: dict) -> dict:
        """Write a validated animation and return its header data. Raises OSError."""
        body = _encode(animation)
        # 48 bits of the content hash: changes with the content, exact as a JS number.
        rev = int.from_bytes(hashlib.sha256(body).digest()[:6], "big")
        meta = {"frames": len(animation["frames"]), "fps": animation["fps"], "rev": rev}
        atomic_write(self._path(name), _encode({"name": name, **meta}) + b"\n" + body)
        return meta

    def delete(self, name: str) -> None:
        self._path(name).unlink(missing_ok=True)

    def read(self, name: str) -> bytes:
        """The stored animation object, as JSON text. Raises OSError."""
        return self._path(name).read_bytes().partition(b"\n")[2]

    def load(self, name: str) -> tuple[dict, list[bytes]]:
        """Raises OSError or StateError."""
        try:
            body = json.loads(self.read(name))
        except (ValueError, RecursionError):
            raise StateError("the file is damaged") from None
        return validate(self.schema, body)


# --- playback -------------------------------------------------------------------------------------


class Frame(NamedTuple):
    rows: tuple[bytes, ...]
    next_at: float | None   # when the picture changes; None = never


class Clip:
    """Device-ready frames. Equal neighbours are merged, so holding a picture costs nothing."""

    def __init__(self, keys: list[str], frames: list[bytes], key_leds: dict, overrides: dict):
        leds = {parse_led(led): index for index, key in enumerate(keys)
                for led in overrides.get(key, key_leds[key])}
        packer = RowPacker(leds, len(keys))
        self.count = len(frames)
        self.starts: list[int] = []
        self.rows: list[tuple[bytes, ...]] = []
        for number, frame in enumerate(frames):
            rows = packer.pack(frame)
            if not self.rows or rows != self.rows[-1]:
                self.starts.append(number)
                self.rows.append(rows)

    @property
    def still(self) -> bool:
        return len(self.rows) == 1


class Player:
    """Maps the clock to a frame. Purely a function of time, so a late caller simply gets
    the frame that is due now: frames are skipped, never replayed in a burst."""

    def __init__(self, clip: Clip, fps: int):
        self.clip = clip
        self._fps = fps
        self._position = 0.0              # in frames, while held
        self._epoch: float | None = None  # clock time of frame 0, while running

    def _now(self, now: float) -> float:
        if self._epoch is None:
            return self._position
        return (now - self._epoch) * self._fps

    def hold(self, now: float) -> None:
        self._position = self._now(now) % self.clip.count
        self._epoch = None

    def run(self, now: float, fps: int) -> None:
        """Start or go on, at this speed, from the current position."""
        if self._epoch is None or fps != self._fps:
            self.hold(now)
            self._fps = fps
            self._epoch = now - self._position / fps

    def replace(self, clip: Clip) -> None:
        """Same animation for other LEDs: keep the position."""
        self.clip = clip

    def frame(self, now: float) -> Frame:
        clip = self.clip
        # The small bias makes a wake-up exactly on the deadline land in the new frame.
        number = math.floor(self._now(now) + 1e-3)
        index = number % clip.count
        run = bisect_right(clip.starts, index) - 1
        if self._epoch is None or clip.still:
            return Frame(clip.rows[run], None)
        end = clip.starts[run + 1] if run + 1 < len(clip.starts) else clip.count
        return Frame(clip.rows[run], self._epoch + (number - index + end) / self._fps)
