# glyphboard

Paint the per-key RGB keyboard and the lightbar of an XMG NEO 16 A25 (Swedish ISO layout) from
the browser, as ASCII art. A small local daemon talks to the two ITE controllers
(`048d:600b`, `048d:7001`) and serves the page on <http://127.0.0.1:7373>.
It uses Python's standard library and the system package `python3-gi`, nothing else.

## Install

Run this in a terminal, as yourself and without `sudo`:

```sh
curl -fsSL https://raw.githubusercontent.com/kopiotrek/glyphboard/main/install.sh | bash
```

Or download the repository and run `./install.sh`; the folder can be deleted afterwards. Then open
"glyphboard" in the app menu or <http://127.0.0.1:7373>. It starts by itself at every login.

The installer

- checks that the laptop has the supported controllers (`lsusb` shows `048d:600b` or `048d:7001`);
- asks before using `sudo`, which it needs only if `python3-gi` is missing or if no udev rule
  gives you access to the controllers;
- asks before replacing KeyRGB, because the two would overwrite each other. KeyRGB stays installed;
- copies the program to `~/.local/share/glyphboard` and sets up a systemd user service.

Run it again to update; your settings are kept. `| bash -s -- --yes` answers every question with yes.
Tested on Ubuntu 24.04 with GNOME. Other distributions with systemd should work but are untested.

The drawn layout is the Swedish one of the XMG NEO 16 A25. On another layout or a similar laptop with
the same controllers, keys may light in the wrong place: use calibration in the page.

### Uninstall

```sh
~/.local/share/glyphboard/uninstall.sh    # --purge also deletes settings, art and animations
```

This also turns KeyRGB's autostart on again if the installer had turned it off. If you use
KeyRGB's udev rule and remove KeyRGB later, run the installer again to create glyphboard's own.

## Use

Open the launcher or <http://127.0.0.1:7373>. Settings live in
`~/.config/glyphboard/state.json`. A damaged file is moved to `state.json.bad`.

```sh
systemctl --user status glyphboard
journalctl --user -u glyphboard
/usr/bin/python3 -m glyphboard --fake --port 7400 --verbose   # try it without hardware
/usr/bin/python3 -m unittest discover -s tests -v
```

`--fake` still uses your real settings file. Set `XDG_CONFIG_HOME` to a scratch folder to
keep it separate.

## Power

- On battery **and** with the power mode "Power Saver", both controllers are turned off. They come
  back when either condition ends. Changes made meanwhile are saved and shown on wake-up.
- "Override" turns the lights on anyway until that period ends. `power_sleep: false` disables
  the behaviour.
- Lights go off before suspend and are restored after resume.
- The daemon never polls. It waits for D-Bus signals and requests, effects run in the
  keyboard's firmware, and the devices are closed about two seconds after the last change.
  The exception is a custom animation while it is playing, see below.

## Animations

The page turns a picture, text or painted frames into an animation of up to 480 frames. The
daemon stores it in `~/.config/glyphboard/animations/` (one file each, at most 50) and plays it.

- Unlike firmware effects this costs power: the daemon wakes for every picture change, and a full
  frame takes about 34 ms to send. Lower the speed or keep parts of the picture still to save some.
- Speed is 1 to 25 frames per second, at most 8 on battery. If the keyboard can not keep up,
  frames are skipped.
- Playback pauses, with no wakeups at all, while the lights are off, the screen is locked, or
  nobody has used the computer for five minutes (GNOME only). The last picture stays until the
  firmware blanks it. Paintings are never paused.
- An animation whose frames are all equal is sent once.
- The lightbar is not animated.

## Calibration

If a key lights the wrong LED, use calibration in the page: it lights one controller position at
a time and you say which key that is. The result is stored as `led_overrides` and
takes precedence over `glyphboard/layout_se.json`.

## API

| Request | Body | Effect |
| --- | --- | --- |
| `GET /api/state` | | state, power, hardware status, effects |
| `GET /api/layout` | | key geometry and default LEDs |
| `GET /api/events` | | the same as `/api/state`, as server-sent events |
| `PATCH /api/state` | partial state | merge; `null` deletes a key's entry |
| `PUT /api/paint` | `{"colors":{},"glyphs":{}}` | replace the painting |
| `PUT`, `DELETE /api/art/<name>` | painting / none | save, delete |
| `POST /api/art/<name>/load` | | show saved art |
| `GET /api/anim/<name>` | | the stored animation |
| `PUT`, `DELETE /api/anim/<name>` | animation (max 1 MiB) / none | save, delete |
| `POST /api/anim/<name>/play` | | play it; `PATCH` `animation.fps` changes the speed |
| `POST /api/override` | `{"on":true}` | lights on despite power saving |
| `POST /api/identify` | `{"led":"r,c"}` or `{"led":null}` | light one LED / stop |

```sh
curl -X PATCH -H 'Content-Type: application/json' \
     -d '{"lightbar":{"color":"#00ff88"}}' http://127.0.0.1:7373/api/state
```

Every request except `GET` needs that Content-Type, `DELETE` included. The server listens on
loopback only and rejects foreign `Host` and `Origin` headers. There is no login: other local
users of the computer can reach it.

## Credits and licence

GPL-2.0-or-later. The controller protocol knowledge comes from
[KeyRGB](https://github.com/Rainexn0b/keyRGB) (GPL-2.0-or-later).
