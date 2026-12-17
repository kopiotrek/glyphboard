# SPDX-License-Identifier: GPL-2.0-or-later
# Protocol knowledge derived from KeyRGB (https://github.com/Rainexn0b/keyRGB),
# GPL-2.0-or-later: the ite8291r3, ite8291 and ite8233 backends.
"""hidraw drivers for the ITE 8291 keyboard (048d:600b) and ITE 8233 lightbar (048d:7001).

Everything is synchronous and runs only when called: no threads, timers or polling.
Invalid arguments raise ValueError before any IO; device problems raise HwError.
The objects are not thread safe (one engine worker thread owns them).
"""

import errno
import fcntl
import operator
import os
import struct
import time
from pathlib import Path

VENDOR_ID = 0x048D
KEYBOARD_PID = 0x600B
LIGHTBAR_PID = 0x7001
LED_INTERFACE = 1  # interface 0 of both chips is a boot keyboard

NUM_ROWS = 6
NUM_COLS = 21
KEYBOARD_BRIGHTNESS_MAX = 50
LIGHTBAR_BRIGHTNESS_MAX = 100
SPEED_MIN, SPEED_MAX = 1, 10

REPORT_DELAY_S = 0.001  # the controllers need a short pause between reports

CONTROL_LEN = 8
ROW_LEN = 65  # report id 0, one pad byte, then 21 blue, 21 green, 21 red
ROW_BLUE, ROW_GREEN, ROW_RED = 2, 23, 44

USER_MODE = 0x33
PALETTE_SLOT = 1
PALETTE_SLOT_DEFAULT = (255, 0, 0)  # firmware's own colour for that slot
COLOR_RANDOM = 8

DIRECTIONS = {"right": 1, "left": 2, "up": 3, "down": 4}

_EFFECT_IDS = {
    "breathing": 0x02,
    "wave": 0x03,
    "random": 0x04,
    "rainbow": 0x05,
    "ripple": 0x06,
    "marquee": 0x09,
    "raindrop": 0x0A,
    "aurora": 0x0E,
    "fireworks": 0x11,
}

# Which options each effect uses. Options an effect does not use are ignored.
EFFECTS = {
    "breathing": {"color": True, "direction": False, "speed": True},
    "wave": {"color": False, "direction": True, "speed": True},
    "random": {"color": False, "direction": False, "speed": True},
    "rainbow": {"color": False, "direction": False, "speed": False},
    "ripple": {"color": True, "direction": False, "speed": True},
    "marquee": {"color": False, "direction": False, "speed": True},
    "raindrop": {"color": True, "direction": False, "speed": True},
    "aurora": {"color": True, "direction": False, "speed": True},
    "fireworks": {"color": True, "direction": False, "speed": True},
}


class HwError(Exception):
    """Device missing, busy, not permitted or failing. The message is user readable."""


# --- argument validation -------------------------------------------------------------


def _check_int(value, low, high, what):
    if isinstance(value, bool) or not isinstance(value, int) or not low <= value <= high:
        raise ValueError(f"{what} must be an integer from {low} to {high}")
    return value


def _check_rgb(color):
    if not isinstance(color, (tuple, list)) or len(color) != 3:
        raise ValueError("color must be (red, green, blue)")
    return tuple(_check_int(channel, 0, 255, "color channel") for channel in color)


def _check_matrix(matrix):
    clean = {}
    for key, color in matrix.items():
        if not isinstance(key, tuple) or len(key) != 2:
            raise ValueError("matrix keys must be (row, col)")
        _check_int(key[0], 0, NUM_ROWS - 1, "row")
        _check_int(key[1], 0, NUM_COLS - 1, "col")
        clean[key] = _check_rgb(color)
    return clean


def _check_effect(name, speed, brightness, color, direction):
    if name not in EFFECTS:
        raise ValueError(f"unknown effect: {name!r}")
    _check_int(speed, SPEED_MIN, SPEED_MAX, "speed")
    _check_int(brightness, 0, KEYBOARD_BRIGHTNESS_MAX, "brightness")
    if direction is not None and direction not in DIRECTIONS:
        raise ValueError(f"unknown direction: {direction!r}")
    return None if color is None else _check_rgb(color)


# --- packets -------------------------------------------------------------------------


def _control(*values):
    return bytes(values).ljust(CONTROL_LEN, b"\0")


def _set_effect(effect, speed, brightness, color=0, direction=0):
    # Last byte is the firmware "save" flag. It stays 0: saving wears the flash.
    return _control(0x08, 0x02, effect, speed, brightness, color, direction, 0)


def _palette(color):
    return _control(0x14, 0x00, PALETTE_SLOT, *color)


def _row_data(matrix, row):
    data = bytearray(ROW_LEN)
    for col in range(NUM_COLS):
        red, green, blue = matrix.get((row, col), (0, 0, 0))
        data[ROW_BLUE + col] = blue
        data[ROW_GREEN + col] = green
        data[ROW_RED + col] = red
    return bytes(data)


class RowPacker:
    """Turns packed R G B bytes (one triple per key) into the six row reports.

    `leds` maps (row, col) to the index of the triple; other LEDs are black. The byte order
    is resolved here once, so packing a frame is only a table lookup.
    """

    def __init__(self, leds, count):
        self._size = 3 * count
        tables = [[self._size] * ROW_LEN for _ in range(NUM_ROWS)]  # default: the zero byte
        for (row, col), index in leds.items():
            _check_int(row, 0, NUM_ROWS - 1, "row")
            _check_int(col, 0, NUM_COLS - 1, "col")
            _check_int(index, 0, count - 1, "index")
            for channel, start in enumerate((ROW_RED, ROW_GREEN, ROW_BLUE)):
                tables[row][start + col] = 3 * index + channel
        self._getters = [operator.itemgetter(*table) for table in tables]

    def pack(self, frame):
        if len(frame) != self._size:
            raise ValueError(f"frame must be {self._size} bytes")
        source = bytes(frame) + b"\0"
        return tuple(bytes(getter(source)) for getter in self._getters)


_KEYBOARD_OFF = _control(0x08, 0x01)
_LIGHTBAR_OFF = (
    _control(0x12, 0x00, 0x03),
    _control(0x08, 0x05),
    _control(0x08, 0x01),
    _control(0x1A, 0, 0, 0, 0, 0, 0, 0x01),
)


# --- discovery -----------------------------------------------------------------------


def _read_hex(path):
    try:
        return int(path.read_text().strip(), 16)
    except (OSError, ValueError):
        return None


def _hid_ids(hid_dir):
    """(vendor, product) from the HID device's uevent, or None."""
    try:
        text = (hid_dir / "uevent").read_text(errors="replace")
    except OSError:
        return None
    for line in text.splitlines():
        if line.startswith("HID_ID="):
            try:
                _bus, vendor, product = line[7:].split(":")
                return int(vendor, 16), int(product, 16)
            except ValueError:
                return None
    return None


def _interface_number(hid_dir):
    """USB interface number: the HID device's parent directory is the interface."""
    try:
        return _read_hex(hid_dir.resolve().parent / "bInterfaceNumber")
    except OSError:
        return None


def _has_output_report(hid_dir):
    """Walk the report descriptor's short items looking for an Output main item.

    Vendor usage page required too, because a boot keyboard has an Output item for its LEDs.
    """
    try:
        desc = (hid_dir / "report_descriptor").read_bytes()
    except OSError:
        return False
    pos, vendor_page, output = 0, False, False
    while pos < len(desc):
        prefix = desc[pos]
        if prefix == 0xFE:  # long item
            pos += 3 + (desc[pos + 1] if pos + 1 < len(desc) else 0)
            continue
        size = (0, 1, 2, 4)[prefix & 3]
        if prefix & 0xFC == 0x04:
            vendor_page = vendor_page or int.from_bytes(desc[pos + 1 : pos + 1 + size], "little") >= 0xFF00
        elif prefix & 0xFC == 0x90:
            output = True
        pos += 1 + size
    return vendor_page and output


def _usb_device_present(sysfs_root, product_id):
    for vendor_file in (sysfs_root / "bus/usb/devices").glob("*/idVendor"):
        if _read_hex(vendor_file) == VENDOR_ID and _read_hex(vendor_file.parent / "idProduct") == product_id:
            return True
    return False


def find_hidraw(product_id, what, *, sysfs_root="/sys", dev_root="/dev"):
    """Return the device node of the LED interface. Only reads sysfs; raises HwError."""
    sysfs_root = Path(sysfs_root)
    for node in sorted((sysfs_root / "class/hidraw").glob("hidraw*")):
        hid_dir = node / "device"
        if _hid_ids(hid_dir) != (VENDOR_ID, product_id):
            continue
        interface = _interface_number(hid_dir)
        if interface == LED_INTERFACE or (interface is None and _has_output_report(hid_dir)):
            return Path(dev_root) / node.name
    usb_id = f"{VENDOR_ID:04x}:{product_id:04x}"
    if _usb_device_present(sysfs_root, product_id):
        raise HwError(
            f"Another program such as KeyRGB is holding the {what} ({usb_id}). Quit that program and try again."
        )
    raise HwError(f"The {what} ({usb_id}) was not found.")


# KeyRGB detaches the kernel driver and does not put it back when it is stopped by a signal.
# The interface is then left without any driver, and hence without a hidraw node.
_USBDEVFS_IOCTL = 0xC0105512  # _IOWR('U', 18, struct { int ifno; int code; void *data; })
_USBDEVFS_CONNECT = 0x5517  # _IO('U', 23)
REATTACH_TRIES, REATTACH_WAIT_S = 20, 0.05


def _orphaned_usb_node(product_id, sysfs_root, dev_root):
    """usbfs node of the device if nobody, not even another program, owns its LED interface."""
    for vendor_file in (Path(sysfs_root) / "bus/usb/devices").glob("*/idVendor"):
        usb = vendor_file.parent
        if _read_hex(vendor_file) != VENDOR_ID or _read_hex(usb / "idProduct") != product_id:
            continue
        for interface in usb.glob(f"{usb.name}:*.{LED_INTERFACE}"):
            # A program using the interface through libusb shows up as the driver "usbfs".
            if (interface / "driver").exists():
                return None
            try:
                bus, dev = (int((usb / name).read_text()) for name in ("busnum", "devnum"))
            except (OSError, ValueError):
                return None
            return Path(dev_root) / f"bus/usb/{bus:03d}/{dev:03d}"
    return None


def _find_or_reattach(product_id, what, sysfs_root, dev_root):
    roots = {"sysfs_root": sysfs_root, "dev_root": dev_root}
    try:
        return find_hidraw(product_id, what, **roots)
    except HwError:
        node = _orphaned_usb_node(product_id, sysfs_root, dev_root)
        if node is None:
            raise
    try:
        fd = os.open(node, os.O_RDWR | os.O_CLOEXEC)
        try:
            request = struct.pack("iiP", LED_INTERFACE, _USBDEVFS_CONNECT, 0)
            fcntl.ioctl(fd, _USBDEVFS_IOCTL, bytearray(request), True)
        finally:
            os.close(fd)
    except OSError as exc:
        raise HwError(f"The {what} has no driver and it could not be reattached ({exc.strerror}). "
                      "Restarting the computer fixes this.") from exc
    # Bounded wait for the kernel to create the node and udev to grant access to it.
    for _ in range(REATTACH_TRIES):
        try:
            path = find_hidraw(product_id, what, **roots)
            if os.access(path, os.R_OK | os.W_OK):
                return path
        except HwError:
            pass
        time.sleep(REATTACH_WAIT_S)
    return find_hidraw(product_id, what, **roots)


# --- device IO -----------------------------------------------------------------------


def _hidiocsfeature(length):
    return (3 << 30) | (length << 16) | (ord("H") << 8) | 0x06


class _Hidraw:
    """An open hidraw node. The only code that touches a device."""

    def __init__(self, path, what):
        self._what = what
        self._fd = None
        try:
            self._fd = os.open(path, os.O_RDWR | os.O_CLOEXEC)
        except OSError as exc:
            raise self._error(exc, path) from exc

    def _error(self, exc, path=None):
        if exc.errno in (errno.EACCES, errno.EPERM):
            return HwError(f"No permission to use the {self._what} ({path or 'hidraw'}). Check the udev rule.")
        if exc.errno in (errno.ENOENT, errno.ENODEV, errno.ENXIO):
            return HwError(f"The {self._what} has been disconnected or taken over by another program.")
        return HwError(f"The {self._what} did not respond: {exc.strerror or exc}")

    def _require_open(self):
        if self._fd is None:
            raise HwError(f"The {self._what} is closed.")
        return self._fd

    def feature(self, report):
        fd = self._require_open()
        try:
            fcntl.ioctl(fd, _hidiocsfeature(len(report)), bytearray(report), True)
        except OSError as exc:
            raise self._error(exc) from exc
        time.sleep(REPORT_DELAY_S)

    def output(self, report):
        fd = self._require_open()
        try:
            written = os.write(fd, report)
        except OSError as exc:
            raise self._error(exc) from exc
        if written != len(report):
            raise HwError(f"The {self._what} accepted only part of the data.")
        time.sleep(REPORT_DELAY_S)

    def close(self):
        fd, self._fd = self._fd, None
        if fd is not None:
            try:
                os.close(fd)
            except OSError:
                pass  # the descriptor is gone either way


class Keyboard:
    def __init__(self, path=None, *, sysfs_root="/sys", dev_root="/dev"):
        if path is None:
            path = _find_or_reattach(KEYBOARD_PID, "keyboard", sysfs_root, dev_root)
        self._io = _Hidraw(path, "keyboard")
        self._forget_rows()

    def _forget_rows(self):
        self._rows = [None] * NUM_ROWS
        self._user_brightness = None  # of user mode, when that is active

    def show(self, matrix, brightness):
        """Show {(row, col): (r, g, b)}; other LEDs are black. Brightness 0-50, 0 = off."""
        matrix = _check_matrix(matrix)
        if _check_int(brightness, 0, KEYBOARD_BRIGHTNESS_MAX, "brightness") == 0:
            self.off()
            return
        self._user_brightness = None  # always send the mode report
        self.show_rows([_row_data(matrix, row) for row in range(NUM_ROWS)], brightness)

    def show_rows(self, rows, brightness):
        """Show row reports made by RowPacker. Sends only what differs from what this
        object sent before, the mode report included, so it suits animation frames.
        """
        if brightness == 0:
            self.off()
            return
        try:
            if brightness != self._user_brightness:
                self._io.feature(_set_effect(USER_MODE, 0, brightness))
                self._user_brightness = brightness
            for row, data in enumerate(rows):
                if data == self._rows[row]:
                    continue
                self._io.feature(_control(0x16, 0x00, row))
                self._io.output(data)
                self._rows[row] = data
        except HwError:
            self._forget_rows()
            raise

    def effect(self, name, *, speed, brightness, color=None, direction=None):
        """Start a firmware effect. Speed 1 (slow) - 10 (fast), brightness 0-50 (0 = off).

        Without a color, effects that take one use random colours.
        """
        color = _check_effect(name, speed, brightness, color, direction)
        if brightness == 0:
            self.off()
            return
        uses = EFFECTS[name]
        if not uses["color"]:
            color = None
        self._forget_rows()
        # Without a custom colour put the slot's own colour back, so that multi-colour
        # effects do not inherit the colour of an earlier effect.
        self._io.feature(_palette(color or PALETTE_SLOT_DEFAULT))
        if color:
            color_index = PALETTE_SLOT
        elif uses["color"] or name == "random":
            color_index = COLOR_RANDOM
        else:
            color_index = 0
        self._io.feature(
            _set_effect(
                _EFFECT_IDS[name],
                SPEED_MAX + SPEED_MIN - speed if uses["speed"] else 0,  # firmware: low = fast
                brightness,
                color_index,
                DIRECTIONS[direction or "right"] if uses["direction"] else 0,
            )
        )

    def off(self):
        self._forget_rows()
        self._io.feature(_KEYBOARD_OFF)

    def close(self):
        """Release the device, leaving the lights as they are. Safe to call twice."""
        self._io.close()


class Lightbar:
    def __init__(self, path=None, *, sysfs_root="/sys", dev_root="/dev"):
        if path is None:
            path = find_hidraw(LIGHTBAR_PID, "lightbar", sysfs_root=sysfs_root, dev_root=dev_root)
        self._io = _Hidraw(path, "lightbar")

    def set(self, rgb, brightness):
        """Static colour. Brightness 0-100, 0 = off."""
        rgb = _check_rgb(rgb)
        if _check_int(brightness, 0, LIGHTBAR_BRIGHTNESS_MAX, "brightness") == 0:
            self.off()
            return
        # The controller applies the brightness, so the colour is sent unscaled.
        self._io.feature(_control(0x14, 0x00, 0x01, *rgb))
        self._io.feature(_control(0x08, 0x22, 0x01, 0x01, brightness, 0x01))

    def off(self):
        for report in _LIGHTBAR_OFF:
            self._io.feature(report)

    def close(self):
        """Release the device, leaving the lights as they are. Safe to call twice."""
        self._io.close()


# --- fakes ---------------------------------------------------------------------------


class _Fake:
    """Validates like the real device and records calls as (method, args...) tuples.

    Set `.error` to a message to make every call except close() raise HwError.
    """

    MAX_CALLS = 10000  # an animation played by `--fake` must not grow without end

    def __init__(self, path=None, *, sysfs_root=None, dev_root=None):
        self.calls = []
        self.closed = False
        self.error = None

    def _record(self, *call):
        if self.error:
            raise HwError(self.error)
        if self.closed:
            raise HwError("The device is closed.")
        if len(self.calls) >= self.MAX_CALLS:
            del self.calls[: self.MAX_CALLS // 2]
        self.calls.append(call)

    def off(self):
        self._record("off")

    def close(self):
        if not self.closed:
            self.closed = True
            self.calls.append(("close",))


class FakeKeyboard(_Fake):
    """Records ("show", matrix, brightness), ("rows", rows, brightness),
    ("effect", name, options), ("off",), ("close",)."""

    def show(self, matrix, brightness):
        matrix = _check_matrix(matrix)
        _check_int(brightness, 0, KEYBOARD_BRIGHTNESS_MAX, "brightness")
        self._record("show", matrix, brightness)

    def show_rows(self, rows, brightness):
        _check_int(brightness, 0, KEYBOARD_BRIGHTNESS_MAX, "brightness")
        self._record("rows", tuple(rows), brightness)

    def effect(self, name, *, speed, brightness, color=None, direction=None):
        color = _check_effect(name, speed, brightness, color, direction)
        options = {"speed": speed, "brightness": brightness, "color": color, "direction": direction}
        self._record("effect", name, options)


class FakeLightbar(_Fake):
    """Records ("set", rgb, brightness), ("off",), ("close",)."""

    def set(self, rgb, brightness):
        rgb = _check_rgb(rgb)
        _check_int(brightness, 0, LIGHTBAR_BRIGHTNESS_MAX, "brightness")
        self._record("set", rgb, brightness)
