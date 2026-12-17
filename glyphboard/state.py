"""Persisted application state: validation, pure update functions, atomic storage.

SPDX-License-Identifier: GPL-2.0-or-later

States are treated as immutable: every update returns a new top-level dict that shares
the unchanged parts with the old one. Readers may therefore keep a reference without
holding a lock.
"""

from __future__ import annotations

import json
import logging
import os
import re
import tempfile
from pathlib import Path

log = logging.getLogger(__name__)

MODES = ("paint", "effect", "anim", "off")
DIRECTIONS = ("left", "right", "up", "down")
MAX_ARTS = 200
MAX_NAME = 60
MAX_LEDS_PER_KEY = 8
MAX_KEYBOARD_BRIGHTNESS = 50
MAX_LIGHTBAR_BRIGHTNESS = 100

_HEX = re.compile(r"#[0-9a-fA-F]{6}")
_LED = re.compile(r"[0-9]{1,2},[0-9]{1,2}")


class StateError(ValueError):
    """Invalid input; the message is safe to show to the user."""


class NotFound(LookupError):
    """The named art does not exist."""


def load_layout(path: Path | None = None) -> dict:
    path = path or Path(__file__).with_name("layout_se.json")
    return json.loads(path.read_text(encoding="utf-8"))


def parse_color(value: str) -> tuple[int, int, int]:
    return int(value[1:3], 16), int(value[3:5], 16), int(value[5:7], 16)


def parse_led(value: str) -> tuple[int, int]:
    row, col = value.split(",")
    return int(row), int(col)


def _short(value) -> str:
    text = repr(value)
    return text if len(text) <= 40 else text[:37] + "..."


def _object(value, what: str) -> dict:
    if not isinstance(value, dict):
        raise StateError(f"{what} must be an object")
    return value


def _bool(value, what: str) -> bool:
    if not isinstance(value, bool):
        raise StateError(f"{what} must be true or false")
    return value


def _int(value, low: int, high: int, what: str) -> int:
    if isinstance(value, bool) or not isinstance(value, int) or not low <= value <= high:
        raise StateError(f"{what} must be a whole number from {low} to {high}")
    return value


def _choice(value, choices, what: str) -> str:
    if not isinstance(value, str) or value not in choices:
        raise StateError(f"{what} must be one of: {', '.join(choices)}")
    return value


def _color(value, what: str) -> str:
    if not isinstance(value, str) or not _HEX.fullmatch(value):
        raise StateError(f"{what} must look like #rrggbb, got {_short(value)}")
    return value.lower()


def _glyph(value, what: str) -> str:
    if not isinstance(value, str) or len(value) != 1 or not value.isprintable():
        raise StateError(f"{what} must be exactly one printable character")
    return value


def atomic_write(path: Path, data: bytes) -> None:
    """Replace `path` so that a crash leaves either the old or the new file. Raises OSError."""
    path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    fd, tmp = tempfile.mkstemp(prefix=".tmp-", dir=path.parent)
    try:
        with os.fdopen(fd, "wb") as handle:
            handle.write(data)
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(tmp, path)
    except BaseException:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise


class Schema:
    """Validation rules for one layout and one set of firmware effects."""

    def __init__(self, layout: dict, effects: dict[str, dict]):
        self.layout = layout
        self.effects = effects
        self.key_ids = frozenset(key["id"] for key in layout["keys"])
        self.led_rows = layout["led_rows"]
        self.led_cols = layout["led_cols"]

    # -- defaults ---------------------------------------------------------------

    def defaults(self) -> dict:
        effect = "wave" if "wave" in self.effects or not self.effects else next(iter(self.effects))
        return {
            "mode": "paint",
            "brightness": 30,
            "colors": {},
            "glyphs": {},
            "effect": {"name": effect, "speed": 5, "color": "#ff0000", "direction": "right"},
            "lightbar": {"on": True, "color": "#3808ff", "brightness": 40},
            "led_overrides": {},
            "power_sleep": True,
            "animation": {"name": None, "fps": 12},
            "art": {},
        }

    # -- field validators ---------------------------------------------------------

    def led(self, value) -> str:
        if not isinstance(value, str) or not _LED.fullmatch(value):
            raise StateError(f'led must look like "row,col", got {_short(value)}')
        row, col = parse_led(value)
        if row >= self.led_rows or col >= self.led_cols:
            raise StateError(
                f"led {value} is outside the {self.led_rows}x{self.led_cols} matrix")
        return f"{row},{col}"

    def _leds(self, value, what: str) -> list[str]:
        if not isinstance(value, list) or len(value) > MAX_LEDS_PER_KEY:
            raise StateError(f"{what} must be a list of at most {MAX_LEDS_PER_KEY} leds")
        return [self.led(item) for item in value]

    def _key_map(self, value, what: str, check) -> dict:
        out = {}
        for key, item in _object(value, what).items():
            if key not in self.key_ids:
                raise StateError(f"{what}: unknown key id {_short(key)}")
            out[key] = check(item, f"{what}.{key}")
        return out

    def _merge_key_map(self, old: dict, patch, what: str, check) -> dict:
        _object(patch, what)
        removed = {key for key, item in patch.items() if item is None}
        unknown = removed - self.key_ids
        if unknown:
            raise StateError(f"{what}: unknown key id {_short(min(unknown))}")
        added = self._key_map(
            {key: item for key, item in patch.items() if item is not None}, what, check)
        merged = {key: item for key, item in old.items() if key not in removed}
        merged.update(added)
        return merged

    def _merge_group(self, old: dict, patch, what: str, checks: dict) -> dict:
        merged = dict(old)
        for field, value in _object(patch, what).items():
            if field not in checks:
                raise StateError(f"{what}: unknown field {_short(field)}")
            merged[field] = checks[field](value, f"{what}.{field}")
        return merged

    def _merge_effect(self, old: dict, patch) -> dict:
        return self._merge_group(old, patch, "effect", {
            "name": lambda v, w: _choice(v, self.effects, w),
            "speed": lambda v, w: _int(v, 1, 10, w),
            "color": _color,
            "direction": lambda v, w: _choice(v, DIRECTIONS, w),
        })

    def _merge_lightbar(self, old: dict, patch) -> dict:
        return self._merge_group(old, patch, "lightbar", {
            "on": _bool,
            "color": _color,
            "brightness": lambda v, w: _int(v, 0, MAX_LIGHTBAR_BRIGHTNESS, w),
        })

    def _merge_animation(self, old: dict, patch) -> dict:
        # Whether the name exists is for the engine to check.
        return self._merge_group(old, patch, "animation", {
            "name": lambda v, w: None if v is None else self.art_name(v),
            "fps": lambda v, w: _int(v, 1, 25, w),
        })

    def _merge_field(self, state: dict, field: str, value):
        """Validated new value of one patchable top-level field."""
        old = state[field]
        if field == "mode":
            return _choice(value, MODES, "mode")
        if field == "brightness":
            return _int(value, 0, MAX_KEYBOARD_BRIGHTNESS, "brightness")
        if field == "power_sleep":
            return _bool(value, "power_sleep")
        if field == "colors":
            return self._merge_key_map(old, value, "colors", _color)
        if field == "glyphs":
            return self._merge_key_map(old, value, "glyphs", _glyph)
        if field == "led_overrides":
            return self._merge_key_map(old, value, "led_overrides", self._leds)
        if field == "effect":
            return self._merge_effect(old, value)
        if field == "lightbar":
            return self._merge_lightbar(old, value)
        if field == "animation":
            return self._merge_animation(old, value)
        raise StateError(f"unknown field {_short(field)}")

    def painting(self, body, what: str = "painting") -> dict:
        """A complete painting: {"colors": {...}, "glyphs": {...}}."""
        _object(body, what)
        for field in body:
            if field not in ("colors", "glyphs"):
                raise StateError(f"{what}: unknown field {_short(field)}")
        return {
            "colors": self._key_map(body.get("colors", {}), "colors", _color),
            "glyphs": self._key_map(body.get("glyphs", {}), "glyphs", _glyph),
        }

    def art_name(self, name) -> str:
        if not isinstance(name, str) or not name.strip() or not name.isprintable():
            raise StateError("name must be printable text")
        if len(name) > MAX_NAME:
            raise StateError(f"name must be at most {MAX_NAME} characters")
        return name

    # -- updates --------------------------------------------------------------------

    def patch(self, state: dict, body) -> dict:
        new = dict(state)
        for field, value in _object(body, "body").items():
            if field == "art":
                raise StateError("art cannot be patched, use /api/art/<name>")
            if field not in state:
                raise StateError(f"unknown field {_short(field)}")
            new[field] = self._merge_field(state, field, value)
        return new

    def paint(self, state: dict, body) -> dict:
        return {**state, **self.painting(body), "mode": "paint"}

    def save_art(self, state: dict, name: str, body) -> dict:
        name = self.art_name(name)
        if name not in state["art"] and len(state["art"]) >= MAX_ARTS:
            raise StateError(f"at most {MAX_ARTS} arts can be saved, delete one first")
        return {**state, "art": {**state["art"], name: self.painting(body)}}

    def delete_art(self, state: dict, name: str) -> dict:
        if name not in state["art"]:
            raise NotFound(f"no saved art called {_short(name)}")
        return {**state, "art": {k: v for k, v in state["art"].items() if k != name}}

    def load_art(self, state: dict, name: str) -> dict:
        if name not in state["art"]:
            raise NotFound(f"no saved art called {_short(name)}")
        return {**state, **state["art"][name], "mode": "paint"}

    def salvage(self, raw) -> tuple[dict, list[str]]:
        """Build a state from stored data. Returns it with the problems found.

        Fields which do not validate fall back to their defaults, so one bad value
        does not cost the user every saved painting.
        """
        state = self.defaults()
        if not isinstance(raw, dict):
            return state, ["not a JSON object"]
        problems = []
        for field, value in raw.items():
            try:
                if field == "art":
                    for name, art in _object(value, "art").items():
                        state = self.save_art(state, name, art)
                else:
                    state = self.patch(state, {field: value})
            except StateError as exc:
                problems.append(str(exc))
        return state, problems


def default_path() -> Path:
    base = os.environ.get("XDG_CONFIG_HOME", "")
    # The XDG spec says relative values must be ignored.
    root = Path(base) if os.path.isabs(base) else Path.home() / ".config"
    return root / "glyphboard" / "state.json"


class Store:
    """Loads and atomically saves the state file."""

    def __init__(self, schema: Schema, path: Path | None = None):
        self.schema = schema
        self.path = path or default_path()

    def load(self) -> dict:
        try:
            data = self.path.read_bytes()
        except FileNotFoundError:
            return self.schema.defaults()
        except OSError as exc:
            log.error("cannot read %s: %s; using defaults", self.path, exc)
            return self.schema.defaults()
        try:
            raw = json.loads(data)
        except (ValueError, RecursionError) as exc:
            state, problems = self.schema.defaults(), [f"not valid JSON: {exc}"]
        else:
            state, problems = self.schema.salvage(raw)
        if problems:
            self._set_aside(problems)
        return state

    def _set_aside(self, problems: list[str]) -> None:
        bad = self.path.with_name(self.path.name + ".bad")
        log.warning("%s has problems (%s); moving it to %s",
                    self.path, "; ".join(problems[:5]), bad)
        try:
            os.replace(self.path, bad)
        except OSError as exc:
            log.error("cannot move %s aside: %s", self.path, exc)

    def save(self, state: dict) -> None:
        """Raises OSError."""
        data = json.dumps(state, ensure_ascii=False, separators=(",", ":")).encode()
        atomic_write(self.path, data)
