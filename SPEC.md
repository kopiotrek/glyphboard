# glyphboard - shared contract

Local web app that paints a per-key RGB keyboard as ASCII art. One machine: XMG NEO 16 A25,
Swedish ISO keyboard, Ubuntu 24.04, GNOME/Wayland, /usr/bin/python3 3.12.
GPL-2.0-or-later (protocol knowledge derived from ../keyRGB; keep attribution).
NO third-party deps: Python stdlib + system `python3-gi` (Gio/GLib for D-Bus only). Web: plain
HTML/CSS/JS, no build step, no CDN, no external fonts or network requests.

## Design rules (energy)
- ZERO periodic wakeups when idle: no polling, no timeouts in blocking waits, no timers. Threads block
  on accept()/Condition/GLib poll. (`serve_forever` polls every 0.5 s: do NOT use it as is.)
- No software animation. Animation = firmware effects, which cost no CPU.
- SLEEP state = `on_battery AND active_profile == "power-saver"`: both controllers turned off, device fds
  closed, nothing running. Wake when either condition ends. Edits while asleep are saved, not sent.
- `override`: user may force the lights on during such a period; cleared when the condition ends.
- System suspend (logind PrepareForSleep true): turn off; on resume re-apply full state.
- Also turn off and close cleanly on SIGTERM? NO: leave lights as they are, just close fds.

## File ownership (agents must only write their own files)
- A: glyphboard/hw.py, tests/test_hw.py
- B: glyphboard/{__init__,__main__,server,state,power,engine}.py, tests/test_{server,state,power,engine}.py,
     install.sh, uninstall.sh, glyphboard.service, README.md
- C: web/*  (index.html, app.js, style.css, optional extra js modules, web/tests)
- glyphboard/layout_se.json and SPEC.md are read-only for everyone.

## layout_se.json
`cols`=95 character columns, `rows`=7 key rows. Each key: `id`, `code` (KeyboardEvent.code), `label`,
`alt` (shifted legends), `rects` [{x,row,w,h}] in char columns / key rows (Enter has two rects; numpad + and
Enter have h=2), `leds` ["row,col"] controller positions, first one is the primary.
User calibration can override leds per key id (`led_overrides`).

## hw.py (A)
```python
class HwError(Exception)          # device missing / permission / IO, message is user readable
class Keyboard:                   # hidraw 048d:600b, interface 1
    def __init__(self, path=None) # discovers via sysfs; raises HwError
    def show(self, matrix, brightness)  # matrix: dict[(row,col)] -> (r,g,b); others black. brightness 0-50; 0 = off.
    def effect(self, name, *, speed, brightness, color=None, direction=None) # firmware effect; speed 1(slow)-10(fast)
    def off(self); def close(self)
class Lightbar:                   # hidraw 048d:7001
    def set(self, rgb, brightness)      # brightness 0-100; 0 = off
    def off(self); def close(self)
EFFECTS: dict[str, dict]          # name -> {"color": bool, "direction": bool, "speed": bool}
class FakeKeyboard / FakeLightbar # same API, record calls in .calls; no IO
```
## state.py (B)
Persisted atomically at `$XDG_CONFIG_HOME/glyphboard/state.json`, saved on change only (debounce by
coalescing in the engine worker, not with a periodic timer).
```json
{"mode":"paint|effect|off", "brightness":30,
 "colors":{"<keyid>":"#rrggbb"}, "glyphs":{"<keyid>":"#"},
 "effect":{"name":"wave","speed":5,"color":"#ff0000","direction":"right"},
 "lightbar":{"on":true,"color":"#3808ff","brightness":40},
 "led_overrides":{"<keyid>":["r,c"]},
 "power_sleep":true,
 "art":{"<name>":{"colors":{},"glyphs":{}}}}
```
Missing key in colors = unlit. Validate everything; reject unknown key ids, bad hex, glyph length != 1,
names over 60 chars or over 200 saved arts. Corrupt file: move aside to state.json.bad, start with defaults.

## HTTP API (B serves, C consumes), http://127.0.0.1:7373
- GET  /                -> web/index.html; other web files served statically (no traversal)
- GET  /api/layout      -> layout_se.json
- GET  /api/state       -> {"state":<state>, "power":{"on_battery":bool,"profile":"balanced","sleeping":bool,
                            "override":bool,"suspended":bool}, "hw":{"keyboard":"ok|error text","lightbar":"ok|error text"},
                            "effects":<EFFECTS>}
- PATCH /api/state      -> deep-merges known top-level fields except `colors`,`glyphs` (which merge per key; null deletes
                            the key) and `art` (use below). `led_overrides` merges per key, null deletes.
                            Returns same shape as GET.
- PUT  /api/paint       -> {"colors":{},"glyphs":{}} replaces the whole painting, sets mode=paint
- POST /api/override    -> {"on":bool}
- PUT  /api/art/<name> (body {"colors","glyphs"}), DELETE /api/art/<name>; POST /api/art/<name>/load
- POST /api/identify    -> {"led":"r,c"} lights ONLY that LED white (calibration; ignored while asleep -> 409);
                            {"led":null} restores the normal picture
- GET  /api/events      -> SSE; sends one `data: <same JSON as GET /api/state>` on connect and upon every change.
                            No keepalive comments/timers.
Errors: {"error":"message"} with 4xx/5xx. Security: bind 127.0.0.1 only; reject Host other than
127.0.0.1:7373/localhost:7373 (403, DNS rebinding); non-GET needs Content-Type application/json and, when an
Origin header exists, same-origin (403); body limit 256 KiB.

## engine.py (B)
Single worker thread owning the devices; coalesces bursts (latest state wins; a drag may produce ~30 PATCH/s).
Reopens devices on demand after errors (next change, resume, wake) - no retry loops.
