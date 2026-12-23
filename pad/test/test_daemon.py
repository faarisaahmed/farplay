"""Daemon behaviour over a real localhost UDP socket, with the fake backend."""

import json
import logging
import os
import socket
import sys
import time
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.dirname(HERE))

from farplay_pad import protocol as P  # noqa: E402
from farplay_pad.backend import NEUTRAL, FakeBackend, PadInput  # noqa: E402
from farplay_pad.cards import Card  # noqa: E402
from farplay_pad.daemon import PadDaemon  # noqa: E402

KEY = bytes(range(32))
OTHER_KEY = bytes(range(1, 33))

logging.getLogger("farplay_pad").setLevel(logging.CRITICAL)


class Clock:
    """Controllable wall clock (ms) and monotonic clock (s)."""

    def __init__(self):
        self.wall = 1764547200000
        self.mono = 1000.0

    def ms(self):
        return self.wall

    def monotonic(self):
        return self.mono

    def advance(self, seconds):
        self.mono += seconds
        self.wall += int(seconds * 1000)


class DaemonTestCase(unittest.TestCase):
    def setUp(self):
        self.clock = Clock()
        self.backend = FakeBackend()
        self.card = None
        self.daemon = PadDaemon(KEY, self.backend, bind=("127.0.0.1", 0), hostname="pi-test",
                                clock_ms=self.clock.ms, monotonic=self.clock.monotonic,
                                find_card=lambda: self.card)
        self.mac = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        self.mac.bind(("127.0.0.1", 0))
        self.mac.settimeout(1.0)
        self.t = self.clock.wall

    def tearDown(self):
        self.daemon.sock.close()
        self.mac.close()

    # helpers ------------------------------------------------------------

    def next_time(self):
        self.t += 1
        return self.t

    def send(self, msg_type, body=b"", key=KEY, time_ms=None, pump=True):
        if time_ms is None:
            time_ms = self.next_time()
        self.mac.sendto(P.build(key, msg_type, time_ms, body), self.daemon.address)
        if pump:
            self.daemon.poll(timeout=1.0)

    def send_state(self, buttons=0, lx=0, ly=0, rx=0, ry=0, flags=0, **kw):
        self.send(P.STATE, P.pack_state(buttons, lx, ly, rx, ry, flags), **kw)

    def recv_status(self, timeout=1.0):
        self.mac.settimeout(timeout)
        data, addr = self.mac.recvfrom(2048)
        self.assertEqual(addr, self.daemon.address)
        dg = P.parse(KEY, data)
        self.assertEqual(dg.type, P.STATUS)
        return json.loads(dg.body.decode("utf-8"))

    def assertNoDatagram(self, timeout=0.15):
        self.mac.settimeout(timeout)
        with self.assertRaises(socket.timeout):
            self.mac.recvfrom(2048)


class CardTests(DaemonTestCase):
    def test_a_capture_card_coming_and_going_is_reported(self):
        self.send(P.FIND)
        self.assertIsNone(self.recv_status()["card"])
        self.card = Card("USB3.0 Video", "/dev/video0", 1, True)
        self.clock.advance(2.1)
        self.daemon.poll(timeout=0)
        self.assertEqual(self.recv_status()["card"], {"name": "USB3.0 Video", "guess": True, "port": 47811})
        self.card = None
        self.clock.advance(2.1)
        self.daemon.poll(timeout=0)
        self.assertIsNone(self.recv_status()["card"])


class FindTests(DaemonTestCase):
    def test_find_gets_status(self):
        self.backend.set_status("connected", True)
        self.send(P.FIND)
        st = self.recv_status()
        self.assertEqual(st, {"v": 1, "name": "pi-test", "pad": "0.2.0",
                              "switch": "connected", "paired": True, "error": None, "card": None})
        self.assertEqual(self.daemon.mac_addr, self.mac.getsockname())

    def test_error_status_has_text(self):
        self.backend.set_status("error", False, "Bluetooth is off")
        self.send(P.FIND)
        st = self.recv_status()
        self.assertEqual((st["switch"], st["error"]), ("error", "Bluetooth is off"))

    def test_wrong_key_is_ignored(self):
        self.send(P.FIND, key=OTHER_KEY)
        self.assertNoDatagram()
        self.assertIsNone(self.daemon.mac_addr)

    def test_bad_tag_is_ignored(self):
        dg = bytearray(P.build(KEY, P.FIND, self.next_time()))
        dg[-3] ^= 1
        self.mac.sendto(bytes(dg), self.daemon.address)
        self.daemon.poll(timeout=1.0)
        self.assertNoDatagram()

    def test_stale_and_replayed_find_ignored(self):
        self.send(P.FIND, time_ms=self.clock.wall - 6000)
        self.assertNoDatagram()
        self.send(P.FIND, time_ms=self.clock.wall + 6000)
        self.assertNoDatagram()
        raw = P.build(KEY, P.FIND, self.next_time())
        self.mac.sendto(raw, self.daemon.address)
        self.daemon.poll(timeout=1.0)
        self.recv_status()
        self.clock.advance(1.0)  # past the status rate limit
        self.mac.sendto(raw, self.daemon.address)  # replay
        self.daemon.poll(timeout=1.0)
        self.assertNoDatagram()

    def test_status_datagram_from_mac_is_ignored(self):
        self.send(P.STATUS, b'{"v":1}')
        self.assertNoDatagram()

    def test_status_rate_limited(self):
        self.send(P.FIND)
        self.recv_status()
        self.clock.advance(0.1)
        self.send(P.FIND)
        self.assertNoDatagram()  # owed, but only 100 ms since the last one
        self.clock.advance(0.2)
        self.daemon.tick()
        self.recv_status()

    def test_status_on_change_goes_to_last_mac(self):
        self.send(P.FIND)
        self.recv_status()
        self.clock.advance(1.0)
        self.backend.set_status("connected", True)
        self.daemon.tick()
        self.assertEqual(self.recv_status()["switch"], "connected")
        self.daemon.tick()
        self.assertNoDatagram()  # no change, nothing sent

    def test_change_is_rate_limited_not_lost(self):
        self.send(P.FIND)
        self.recv_status()
        self.backend.set_status("connecting", True)
        self.daemon.tick()
        self.assertNoDatagram()
        self.clock.advance(0.25)
        self.daemon.tick()
        self.assertEqual(self.recv_status()["switch"], "connecting")


class StateTests(DaemonTestCase):
    def test_state_applied(self):
        b = P.button("A", "ZR", "DPAD_LEFT")
        self.send_state(b, 32767, -32767, 0, 1234)
        self.assertEqual(self.backend.inputs, [PadInput(b, 100, -100, 0, 4)])
        self.recv_status()  # first contact from this address is answered
        self.clock.advance(1.0)
        self.send_state(b)
        self.assertNoDatagram()  # later states are not

    def test_only_changes_applied(self):
        self.send_state(P.button("A"))
        self.send_state(P.button("A"))
        self.send_state(P.button("A"), lx=10)  # scales to 0: same input
        self.send_state(P.button("A", "B"))
        self.assertEqual(self.backend.inputs, [PadInput(1, 0, 0, 0, 0), PadInput(3, 0, 0, 0, 0)])

    def test_unknown_bits_ignored(self):
        self.send_state(0xFFFC0000)
        self.assertEqual(self.backend.inputs, [])
        self.send_state(0xFFFFFFFF)
        self.assertEqual(self.backend.current.buttons, P.BUTTON_MASK)

    def test_release_all_flag(self):
        self.send_state(P.button("B"), lx=32767)
        self.send_state(P.button("B"), lx=32767, flags=P.FLAG_RELEASE_ALL)
        self.assertEqual(self.backend.current, NEUTRAL)
        self.assertEqual(len(self.backend.inputs), 2)

    def test_release_after_500ms_without_state(self):
        self.send_state(P.button("A"), ly=32767)
        self.clock.advance(0.45)
        self.daemon.tick()
        self.assertEqual(self.backend.current, PadInput(1, 0, 100, 0, 0))
        self.send_state(P.button("A"), ly=32767)  # refreshes the 500 ms timer
        self.clock.advance(0.45)
        self.daemon.tick()
        self.assertEqual(self.backend.current, PadInput(1, 0, 100, 0, 0))
        self.clock.advance(0.06)
        self.daemon.tick()
        self.assertEqual(self.backend.current, NEUTRAL)
        self.daemon.tick()
        self.assertEqual(len(self.backend.inputs), 2)  # released once

    def test_invalid_state_does_not_refresh_timer(self):
        accepted = self.next_time()
        self.send_state(P.button("A"), time_ms=accepted)
        self.clock.advance(0.3)
        self.send_state(P.button("A"), key=OTHER_KEY)
        self.send_state(P.button("A"), time_ms=accepted)  # replayed time
        self.send_state(P.button("A"), time_ms=self.clock.wall - 5001)  # stale
        self.clock.advance(0.25)
        self.daemon.tick()
        self.assertEqual(self.backend.current, NEUTRAL)

    def test_rejected_state_not_applied(self):
        self.send_state(P.button("X"), key=OTHER_KEY)
        dg = bytearray(P.build(KEY, P.STATE, self.next_time(), P.pack_state(P.button("Y"))))
        dg[20] ^= 0x04
        self.mac.sendto(bytes(dg), self.daemon.address)
        self.daemon.poll(timeout=1.0)
        self.send_state(P.button("A"), time_ms=self.clock.wall + 5001)
        self.assertEqual(self.backend.inputs, [])

    def test_out_of_order_state_dropped(self):
        t = self.next_time()
        self.send_state(P.button("B"), time_ms=t + 1)
        self.send_state(P.button("A"), time_ms=t)
        self.assertEqual(self.backend.current.buttons, P.button("B"))

    def test_release_timer_with_real_time(self):
        backend = FakeBackend()
        daemon = PadDaemon(KEY, backend, bind=("127.0.0.1", 0))
        try:
            now = int(time.time() * 1000)
            self.mac.sendto(P.build(KEY, P.STATE, now, P.pack_state(P.button("HOME"))),
                            daemon.address)
            daemon.poll(timeout=1.0)
            self.assertEqual(backend.current.buttons, P.button("HOME"))
            start = time.monotonic()
            while backend.current != NEUTRAL and time.monotonic() - start < 2:
                daemon.poll()
            elapsed = time.monotonic() - start
            self.assertEqual(backend.current, NEUTRAL)
            self.assertGreaterEqual(elapsed, 0.45)
            self.assertLess(elapsed, 0.7)
        finally:
            daemon.sock.close()


class CommandTests(DaemonTestCase):
    def test_pair(self):
        self.send(P.COMMAND, b'{"c":"pair"}')
        self.assertEqual(self.backend.commands, ["pair"])
        self.assertEqual(self.recv_status()["switch"], "pairing")

    def test_forget(self):
        self.backend.set_status("connected", True)
        self.send(P.COMMAND, b'{"c":"forget"}')
        self.assertEqual(self.backend.commands, ["forget"])
        st = self.recv_status()
        self.assertEqual((st["switch"], st["paired"]), ("unpaired", False))

    def test_unknown_or_bad_command_still_answers(self):
        self.send(P.COMMAND, b'{"c":"dance"}')
        self.recv_status()
        self.clock.advance(1)
        self.send(P.COMMAND, b"not json")
        self.recv_status()
        self.assertEqual(self.backend.commands, [])

    def test_replayed_command_ignored(self):
        raw = P.build(KEY, P.COMMAND, self.next_time(), b'{"c":"forget"}')
        self.mac.sendto(raw, self.daemon.address)
        self.daemon.poll(timeout=1.0)
        self.recv_status()
        self.clock.advance(1)
        self.mac.sendto(raw, self.daemon.address)
        self.daemon.poll(timeout=1.0)
        self.assertEqual(self.backend.commands, ["forget"])
        self.assertNoDatagram()

    def test_command_with_wrong_key_ignored(self):
        self.send(P.COMMAND, b'{"c":"forget"}', key=OTHER_KEY)
        self.assertEqual(self.backend.commands, [])
        self.assertNoDatagram()


class CloseTests(DaemonTestCase):
    def test_close_releases(self):
        self.send_state(P.button("ZL"))
        self.daemon.close()
        self.assertEqual(self.backend.current, NEUTRAL)


if __name__ == "__main__":
    unittest.main()
