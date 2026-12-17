# SPDX-License-Identifier: GPL-2.0-or-later
"""No test here opens a real device: sysfs and /dev are temp directories, and the
ioctl/write/sleep calls are replaced by a recorder."""

import errno
import inspect
import os
import struct
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from glyphboard import hw

VENDOR_DESC = bytes.fromhex("0603ff0902a10115002600ff7508954009208102092191020922 9508b102c0")
BOOT_DESC = bytes.fromhex("05010906a101050719e029e715002501750195088102050819012905910295017503 9101c0")


class Sandbox(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.sys, self.dev = self.root / "sys", self.root / "dev"
        (self.sys / "class/hidraw").mkdir(parents=True)
        (self.sys / "bus/usb/devices").mkdir(parents=True)
        self.dev.mkdir()
        self.roots = {"sysfs_root": self.sys, "dev_root": self.dev}

        # Wire recorder: ("F", bytes) feature report, ("O", bytes) output report.
        self.sent = []
        self.fail_at = None  # (index of report, errno)
        self.short_write = False

        def record(kind, data):
            if self.fail_at and self.fail_at[0] == len(self.sent):
                code = self.fail_at[1]
                self.fail_at = None
                raise OSError(code, os.strerror(code))
            self.sent.append((kind, bytes(data)))

        def ioctl(_fd, request, data, _mutate):
            self.assertEqual(request, 0xC0004806 | len(data) << 16)  # HIDIOCSFEATURE(len)
            record("F", data)
            return len(data)

        def write(_fd, data):
            record("O", data)
            return len(data) - self.short_write

        self.sleep = mock.Mock()
        for target, name, new in (
            (hw.fcntl, "ioctl", ioctl),
            (hw.os, "write", write),
            (hw.time, "sleep", self.sleep),
        ):
            patcher = mock.patch.object(target, name, new)
            patcher.start()
            self.addCleanup(patcher.stop)

    def add_usb(self, port, pid):
        usb = self.sys / "devices/usb5" / port
        usb.mkdir(parents=True)
        (usb / "idVendor").write_text("048d\n")
        (usb / "idProduct").write_text(f"{pid:04x}\n")
        (self.sys / "bus/usb/devices" / port).symlink_to(usb)
        return usb

    def add_hidraw(self, name, parent, pid, interface, desc, number=True):
        iface = parent / f"{parent.name}:1.{interface}"
        hid = iface / f"0003:048D:{pid:04X}.000{interface}"
        hid.mkdir(parents=True)
        if number:
            (iface / "bInterfaceNumber").write_text(f"{interface:02d}\n")
        (hid / "uevent").write_text(f"DRIVER=hid-generic\nHID_ID=0003:0000048D:0000{pid:04X}\nHID_NAME=ITE\n")
        (hid / "report_descriptor").write_bytes(desc)
        node = self.sys / "class/hidraw" / name
        node.mkdir()
        (node / "device").symlink_to(hid)
        (self.dev / name).touch()

    def open(self, cls):
        node = self.dev / "node"
        node.touch()
        device = cls(node)
        self.addCleanup(device.close)
        return device

    def take(self):
        sent, self.sent = self.sent, []
        return sent


class DiscoveryTest(Sandbox):
    def find(self, pid=hw.KEYBOARD_PID):
        return hw.find_hidraw(pid, "keyboard", **self.roots)

    def test_picks_interface_1_of_the_right_product(self):
        kbd, bar = self.add_usb("5-1.1", 0x600B), self.add_usb("5-1.3", 0x7001)
        self.add_hidraw("hidraw0", kbd, 0x600B, 0, BOOT_DESC)
        self.add_hidraw("hidraw1", bar, 0x7001, 1, VENDOR_DESC)
        self.add_hidraw("hidraw2", kbd, 0x600B, 1, VENDOR_DESC)
        self.assertEqual(self.find(), self.dev / "hidraw2")
        self.assertEqual(self.find(hw.LIGHTBAR_PID), self.dev / "hidraw1")
        hw.Keyboard(**self.roots).close()
        hw.Lightbar(**self.roots).close()
        self.assertEqual(self.sent, [])  # opening and closing must not change the lights

    def test_falls_back_to_report_descriptor(self):
        kbd = self.add_usb("5-1.1", 0x600B)
        self.add_hidraw("hidraw0", kbd, 0x600B, 0, BOOT_DESC, number=False)
        self.add_hidraw("hidraw1", kbd, 0x600B, 1, VENDOR_DESC, number=False)
        self.assertEqual(self.find(), self.dev / "hidraw1")

    def test_held_by_another_program(self):
        kbd = self.add_usb("5-1.1", 0x600B)
        for with_interface_0 in (False, True):
            if with_interface_0:
                self.add_hidraw("hidraw0", kbd, 0x600B, 0, BOOT_DESC)
            with self.subTest(with_interface_0), self.assertRaisesRegex(hw.HwError, "KeyRGB is holding the keyboard"):
                hw.Keyboard(**self.roots)

    def orphan(self):
        kbd = self.add_usb("5-1.1", 0x600B)
        (kbd / "busnum").write_text("5\n")
        (kbd / "devnum").write_text("3\n")
        (kbd / "5-1.1:1.1").mkdir()
        node = self.dev / "bus/usb/005/003"
        node.parent.mkdir(parents=True)
        node.touch()
        return kbd

    def test_reattaches_an_interface_without_driver(self):
        kbd = self.orphan()
        requests = []

        def connect(_fd, request, data, _mutate):
            requests.append((request, struct.unpack("iiP", data)))
            (kbd / "5-1.1:1.1").rmdir()
            self.add_hidraw("hidraw1", kbd, 0x600B, 1, VENDOR_DESC)

        with mock.patch.object(hw.fcntl, "ioctl", connect):
            hw.Keyboard(**self.roots).close()
        self.assertEqual(requests, [(0xC0105512, (1, 0x5517, 0))])

    def test_never_reattaches_an_interface_in_use(self):
        kbd = self.orphan()
        (kbd / "5-1.1:1.1/driver").mkdir()
        with mock.patch.object(hw.fcntl, "ioctl") as ioctl:
            with self.assertRaisesRegex(hw.HwError, "is holding the keyboard"):
                hw.Keyboard(**self.roots)
        ioctl.assert_not_called()

    def test_absent(self):
        self.add_usb("5-1.3", 0x7001)
        with self.assertRaisesRegex(hw.HwError, "not found"):
            self.find()

    def test_malformed_sysfs_is_skipped(self):
        for name, uevent in (("hidraw0", "HID_ID=junk"), ("hidraw1", "X=1"), ("hidraw2", None)):
            device = self.sys / "class/hidraw" / name / "device"
            device.mkdir(parents=True)
            if uevent:
                (device / "uevent").write_text(uevent)
        with self.assertRaisesRegex(hw.HwError, "not found"):
            self.find()

    def test_open_errors(self):
        with self.assertRaisesRegex(hw.HwError, "disconnected"):
            hw.Keyboard(self.dev / "missing")
        with mock.patch.object(hw.os, "open", side_effect=PermissionError(errno.EACCES, "denied")):
            with self.assertRaisesRegex(hw.HwError, "permission.*udev"):
                hw.Keyboard(self.dev / "x")


class KeyboardTest(Sandbox):
    def setUp(self):
        super().setUp()
        self.kbd = self.open(hw.Keyboard)

    def effect_packets(self, name, **kwargs):
        self.kbd.effect(name, **{"speed": 5, "brightness": 25, **kwargs})
        return [data.hex() for _kind, data in self.take()]

    def test_show_bytes(self):
        self.kbd.show({(0, 0): (1, 2, 3), (5, 20): (4, 5, 6)}, 30)
        self.assertEqual(self.sent[0], ("F", bytes.fromhex("080233001e000000")))
        self.assertEqual(len(self.sent), 13)
        for row in range(6):
            self.assertEqual(self.sent[1 + 2 * row], ("F", bytes([0x16, 0, row, 0, 0, 0, 0, 0])))
            expected = bytearray(65)
            if row == 0:
                expected[44], expected[23], expected[2] = 1, 2, 3
            if row == 5:
                expected[64], expected[43], expected[22] = 4, 5, 6
            self.assertEqual(self.sent[2 + 2 * row], ("O", bytes(expected)))
        self.assertEqual(self.sleep.call_count, 13)

    def test_unchanged_rows_are_skipped(self):
        self.kbd.show({(2, 3): (9, 9, 9)}, 30)
        self.take()
        self.kbd.show({(2, 3): (9, 9, 9)}, 10)
        self.assertEqual(self.take(), [("F", bytes.fromhex("080233000a000000"))])
        self.kbd.show({(2, 3): (9, 9, 8)}, 10)
        self.assertEqual([data[:3].hex() for _k, data in self.take()], ["080233", "160002", "000000"])

    def test_rows_send_only_differences(self):
        packer = hw.RowPacker({(0, 0): 0, (0, 1): 0, (5, 20): 1}, 2)
        one, two = packer.pack(bytes((1, 2, 3, 4, 5, 6))), packer.pack(bytes((1, 2, 3, 0, 0, 0)))
        self.kbd.show_rows(one, 30)
        first = self.take()
        self.kbd.show({(0, 0): (1, 2, 3), (0, 1): (1, 2, 3), (5, 20): (4, 5, 6)}, 30)
        self.assertEqual(self.take(), first[:1])            # same rows; show() repeats the mode
        self.assertEqual(len(first), 13)
        self.kbd.show_rows(one, 30)
        self.assertEqual(self.take(), [])
        self.kbd.show_rows(two, 30)
        self.assertEqual(self.take(), [("F", bytes([0x16, 0, 5, 0, 0, 0, 0, 0])), ("O", bytes(65))])
        self.kbd.show_rows(two, 9)
        self.assertEqual(self.take(), [("F", bytes.fromhex("0802330009000000"))])
        self.kbd.off()
        self.take()
        self.kbd.show_rows(two, 9)
        self.assertEqual(len(self.take()), 13)
        self.kbd.show_rows(two, 0)
        self.assertEqual(self.take()[0][1][:2], bytes((8, 1)))

    def test_packer_rejects(self):
        for leds in ({(6, 0): 0}, {(0, 21): 0}, {(0, 0): 1}):
            with self.assertRaises(ValueError):
                hw.RowPacker(leds, 1)
        with self.assertRaises(ValueError):
            hw.RowPacker({}, 1).pack(b"1234")

    def test_cache_dropped_after_off_and_effect(self):
        for change in (
            self.kbd.off,
            lambda: self.kbd.show({}, 0),
            lambda: self.kbd.effect("wave", speed=1, brightness=1),
        ):
            self.kbd.show({}, 30)
            change()
            self.take()
            self.kbd.show({}, 30)
            self.assertEqual(len(self.take()), 13)

    def test_cache_dropped_after_io_error(self):
        for failing in (0, 1, 2):  # mode, row announce, row data
            with self.subTest(failing):
                self.kbd.show({}, 30)
                self.take()
                self.fail_at = (failing, errno.EIO)
                with self.assertRaisesRegex(hw.HwError, "did not respond"):
                    self.kbd.show({(0, 0): (failing + 1, 0, 0)}, 30)
                self.take()
                self.kbd.show({}, 30)
                self.assertEqual(len(self.take()), 13)

    def test_short_write_and_unplug(self):
        self.short_write = True
        with self.assertRaisesRegex(hw.HwError, "part"):
            self.kbd.show({}, 30)
        self.take()
        self.fail_at = (0, errno.ENODEV)
        with self.assertRaisesRegex(hw.HwError, "disconnected"):
            self.kbd.off()

    def test_off(self):
        self.kbd.off()
        self.kbd.show({}, 0)
        self.kbd.effect("wave", speed=5, brightness=0)
        self.assertEqual(self.take(), [("F", bytes.fromhex("0801000000000000"))] * 3)

    def test_effect_with_color_uses_palette_slot(self):
        self.assertEqual(
            self.effect_packets("breathing", color=(1, 2, 3), speed=10),
            ["1400010102030000", "0802020119010000"],
        )

    def test_effect_without_color(self):
        restore = "140001ff00000000"
        self.assertEqual(self.effect_packets("ripple"), [restore, "0802060619080000"])
        self.assertEqual(self.effect_packets("random", color=(1, 2, 3)), [restore, "0802040619080000"])
        self.assertEqual(self.effect_packets("rainbow", color=(1, 2, 3)), [restore, "0802050019000000"])

    def test_black_is_a_color(self):
        self.assertEqual(self.effect_packets("aurora", color=(0, 0, 0))[0], "1400010000000000")

    def test_speed_is_inverted(self):
        speeds = [self.effect_packets("marquee", speed=speed)[1][6:8] for speed in (1, 5, 10)]
        self.assertEqual(speeds, ["0a", "06", "01"])

    def test_direction(self):
        for direction, code in ((None, "01"), ("right", "01"), ("left", "02"), ("up", "03"), ("down", "04")):
            self.assertEqual(self.effect_packets("wave", direction=direction)[1], f"080203061900{code}00")
        self.assertEqual(self.effect_packets("ripple", direction="left")[1][12:14], "00")

    def test_every_effect_never_saves(self):
        self.assertEqual(set(hw.EFFECTS), set(hw._EFFECT_IDS))
        for name in hw.EFFECTS:
            packets = self.effect_packets(name, color=(1, 2, 3), direction="up")
            self.assertEqual(len(packets), 2)
            self.assertTrue(packets[1].endswith("00"), name)

    def test_invalid_input_sends_nothing(self):
        bad_effects = (
            {"name": "nope"}, {"speed": 0}, {"speed": 11}, {"speed": 1.5}, {"brightness": 51},
            {"color": (1, 2)}, {"color": "#ff0000"}, {"color": (0, 0, 256)}, {"direction": "sideways"},
        )  # fmt: skip
        for device in (self.kbd, hw.FakeKeyboard()):
            for matrix in ({(6, 0): (0, 0, 0)}, {(0, 21): (0, 0, 0)}, {(0, -1): (0, 0, 0)}, {"0,0": (0, 0, 0)},
                           {(0, 0): (256, 0, 0)}, {(0, 0): (1, 2)}):  # fmt: skip
                with self.subTest(matrix), self.assertRaises(ValueError):
                    device.show(matrix, 10)
            for brightness in (-1, 51, 1.0, True, None):
                with self.subTest(brightness), self.assertRaises(ValueError):
                    device.show({}, brightness)
            for bad in bad_effects:
                with self.subTest(bad), self.assertRaises(ValueError):
                    device.effect(**{"name": "wave", "speed": 5, "brightness": 5, **bad})
        self.assertEqual(self.sent, [])

    def test_close(self):
        self.kbd.close()
        self.kbd.close()
        self.assertEqual(self.sent, [])
        with self.assertRaisesRegex(hw.HwError, "closed"):
            self.kbd.show({}, 10)


class LightbarTest(Sandbox):
    OFF = ["1200030000000000", "0805000000000000", "0801000000000000", "1a00000000000001"]

    def setUp(self):
        super().setUp()
        self.bar = self.open(hw.Lightbar)

    def test_set_is_unscaled(self):
        self.bar.set((0x38, 0x08, 0xFF), 40)
        self.assertEqual(
            self.sent,
            [("F", bytes.fromhex("1400013808ff0000")), ("F", bytes.fromhex("0822010128010000"))],
        )
        self.assertEqual(self.sleep.call_count, 2)

    def test_off(self):
        self.bar.off()
        self.assertEqual([data.hex() for _k, data in self.take()], self.OFF)
        self.bar.set((1, 2, 3), 0)
        self.assertEqual([data.hex() for _k, data in self.take()], self.OFF)

    def test_invalid_input_sends_nothing(self):
        for rgb, brightness in (((1, 2), 5), ((0, 0, 300), 5), ((0, 0, 0), 101), ((0, 0, 0), -1)):
            for device in (self.bar, hw.FakeLightbar()):
                with self.subTest((rgb, brightness)), self.assertRaises(ValueError):
                    device.set(rgb, brightness)
        self.assertEqual(self.sent, [])


class FakeTest(unittest.TestCase):
    def test_same_api(self):
        for real, fake in ((hw.Keyboard, hw.FakeKeyboard), (hw.Lightbar, hw.FakeLightbar)):
            for name, method in inspect.getmembers(real, inspect.isfunction):
                if not name.startswith("_"):
                    self.assertEqual(inspect.signature(method), inspect.signature(getattr(fake, name)))

    def test_calls_are_bounded(self):
        kbd = hw.FakeKeyboard()
        for _ in range(3 * kbd.MAX_CALLS):
            kbd.show_rows((), 1)
        self.assertLessEqual(len(kbd.calls), kbd.MAX_CALLS)

    def test_records(self):
        kbd, bar = hw.FakeKeyboard(), hw.FakeLightbar()
        kbd.show({(0, 0): (1, 2, 3)}, 10)
        kbd.effect("wave", speed=5, brightness=20, direction="left")
        kbd.off()
        kbd.close()
        bar.set([1, 2, 3], 40)
        self.assertEqual(
            kbd.calls,
            [
                ("show", {(0, 0): (1, 2, 3)}, 10),
                ("effect", "wave", {"speed": 5, "brightness": 20, "color": None, "direction": "left"}),
                ("off",),
                ("close",),
            ],
        )
        self.assertEqual(bar.calls, [("set", (1, 2, 3), 40)])
        with self.assertRaises(hw.HwError):
            kbd.off()
        bar.error = "gone"
        with self.assertRaisesRegex(hw.HwError, "gone"):
            bar.off()


if __name__ == "__main__":
    unittest.main()
