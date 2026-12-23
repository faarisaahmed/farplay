"""The capture card on the Pi: finding it, the video structures, and the link over a real localhost connection."""

import json
import logging
import os
import shutil
import socket
import sys
import tempfile
import threading
import time
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.dirname(HERE))

from farplay_pad import cards, v4l2 as V  # noqa: E402

try:
    from farplay_pad import cardlink as L, cardserver as S
except ImportError:
    L = S = None

KEY = bytes(range(32))

logging.getLogger("farplay_pad").setLevel(logging.CRITICAL)


class FindTests(unittest.TestCase):
    def setUp(self):
        self.root = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, self.root)

    def write(self, path, text):
        with open(path, "w") as f:
            f.write(text + "\n")

    def device(self, usb, cls, node, name=None, index=None, vendor=None):
        """One device under /sys/class, on USB interface `usb` ("1-1:1.0"), or None for one of the Pi's own."""
        parts = ["pci", "usb1", usb.split(":")[0], usb] if usb else ["platform", node]
        real = os.path.join(self.root, "devices", *parts)
        os.makedirs(real, exist_ok=True)
        if vendor:
            self.write(os.path.join(os.path.dirname(real), "idVendor"), vendor)
        d = os.path.join(self.root, "class", cls, node)
        os.makedirs(d)
        os.symlink(real, os.path.join(d, "device"))
        if name is not None:
            self.write(os.path.join(d, "name"), name)
        if index is not None:
            self.write(os.path.join(d, "index"), index)

    def test_card_with_its_sound_among_the_pis_own_devices(self):
        self.device(None, "video4linux", "video10", "bcm2835-codec-decode", "0")
        self.device("1-2:1.0", "video4linux", "video2", "USB3.0 Video: USB3.0 Video", "0")
        self.device("1-2:1.0", "video4linux", "video3", "USB3.0 Video: USB3.0 Video", "1")
        self.device(None, "sound", "card0")
        self.device("1-2:1.2", "sound", "card11")
        self.assertEqual(cards.find_cards(self.root), [cards.Card("USB3.0 Video", "/dev/video2", 11, True)])

    def test_a_webcam_is_never_a_guess_and_comes_last(self):
        self.device("1-1:1.0", "video4linux", "video0", "HD Pro Webcam C920", "0")
        self.device("1-2:1.0", "video4linux", "video2", "Mystery box", "0", vendor="345f")
        self.assertEqual([(c.name, c.guess) for c in cards.find_cards(self.root)],
                         [("Mystery box", True), ("HD Pro Webcam C920", False)])

    def test_nothing(self):
        self.assertIsNone(cards.best_card(self.root))


class V4L2Tests(unittest.TestCase):
    @unittest.skipUnless(sys.maxsize > 1 << 32, "64-bit numbers")
    def test_ioctl_numbers_match_the_kernels(self):
        self.assertEqual([V.ENUM_FMT, V.S_FMT, V.REQBUFS, V.QUERYBUF, V.QBUF, V.DQBUF, V.STREAMON, V.STREAMOFF, V.S_PARM,
                          V.ENUM_FRAMESIZES, V.ENUM_FRAMEINTERVALS],
                         [0xC0405602, 0xC0D05605, 0xC0145608, 0xC0585609, 0xC058560F, 0xC0585611, 0x40045612, 0x40045613,
                          0xC0CC5616, 0xC02C564A, 0xC034564B])

    def test_ladder(self):
        M = V.Mode
        got = V.ladder([M(3840, 2160, 30.0), M(1920, 1080, 30.0), M(1920, 1080, 60.0), M(1280, 720, 60.0), M(640, 480, 60.0),
                        M(1280, 720, 30.0), M(1920, 1080, 5.0)])
        self.assertEqual(got, [M(1920, 1080, 60.0), M(1280, 720, 60.0), M(1280, 720, 30.0)])
        self.assertEqual(V.ladder([]), [])
        self.assertEqual(V.ladder([M(640, 480, 10.0)]), [M(640, 480, 10.0)])

    def test_missing_huffman_tables_are_put_in(self):
        scan = b"\xff\xda\x00\x04ab" + b"x" * 100
        bare = b"\xff\xd8\xff\xe0\x00\x04ab" + scan
        self.assertEqual(V.complete_jpeg(bare), bare[:8] + V.DHT + scan)
        full = b"\xff\xd8" + V.DHT + scan
        self.assertIs(V.complete_jpeg(full), full)
        for broken in (b"", b"\xff\xd8", b"\0" * 200, b"\xff\xd8\xff\xe0\xff\xff" + b"\0" * 200):
            self.assertIsNone(V.complete_jpeg(broken))


class Source:
    """Pictures of a chosen size, 60 a second."""

    name = "Unit test card"

    def __init__(self, size=1000, fail_after=None):
        self.steps = [V.Mode(1920, 1080, 60.0), V.Mode(1280, 720, 60.0)]
        self.size, self.fail_after = size, fail_after
        self.n, self.step, self.closed = 0, 0, False

    def open(self):
        pass

    def start(self, step):
        self.step = step
        return self.steps[step]

    def read(self, timeout):
        time.sleep(1 / 60)
        self.n += 1
        if self.fail_after and self.n > self.fail_after:
            raise S.CardProblem("no-card", "The capture card was unplugged from the Pi.")
        return self.n.to_bytes(4, "big") + b"p" * (self.size if self.step == 0 else 1000), 1

    def stop(self):
        pass

    def close(self):
        self.closed = True

    def sound_command(self):
        return [sys.executable, "-c", "import sys, time\nwhile 1:\n sys.stdout.buffer.write(b'ab' * 960)\n"
                " sys.stdout.buffer.flush()\n time.sleep(.01)"]


@unittest.skipUnless(L, "python cryptography not installed")
class LinkTests(unittest.TestCase):
    def serve(self, find):
        server = S.CardServer(KEY, find, bind=("127.0.0.1", 0))
        t = threading.Thread(target=server.serve_forever, daemon=True)
        t.start()
        self.addCleanup(t.join, 5)
        self.addCleanup(server.close)
        return server

    def open(self, server, audio=True):
        link = L.connect(server.address, KEY)
        self.addCleanup(link.sock.close)
        link.send_json(L.START, {"audio": audio})
        return link

    def test_picture_and_sound(self):
        source = Source()
        link = self.open(self.serve(lambda: source))
        kind, body = link.recv()
        self.assertEqual(kind, L.INFO)
        self.assertEqual(json.loads(body), {"v": 1, "name": "Unit test card", "width": 1920, "height": 1080, "fps": 60.0,
                                            "sound": True})
        numbers, sound = [], 0
        end = time.monotonic() + 10
        while (len(numbers) < 20 or sound < 20) and time.monotonic() < end:
            kind, body = link.recv()
            if kind == L.VIDEO:
                numbers.append(int.from_bytes(body[:4], "big"))
            elif kind == L.AUDIO:
                self.assertEqual(body, b"ab" * 960)
                sound += 1
        self.assertGreaterEqual(len(numbers), 20)
        self.assertGreaterEqual(sound, 20)
        self.assertEqual(numbers, sorted(set(numbers)))
        link.sock.close()
        for _ in range(100):
            if source.closed:
                break
            time.sleep(0.05)
        self.assertTrue(source.closed, "the card is let go when the Mac leaves")

    def test_wrong_key_gets_nothing(self):
        server = self.serve(Source)
        with self.assertRaises((L.LinkError, OSError)):
            L.connect(server.address, bytes(32))
        # The right key id, but no proof: closed without a single record.
        s = socket.create_connection(server.address, timeout=5)
        self.addCleanup(s.close)
        s.sendall(L.MAGIC + b"\x01" + L.P.key_id(KEY) + b"n" * 32)
        L.recv_exact(s, L.ANSWER_LEN)
        s.sendall(b"\0" * 32)
        self.assertEqual(s.recv(1), b"")
        self.assertIsNone(server.current)

    def test_the_picture_is_sealed_on_the_network(self):
        link = self.open(self.serve(Source))
        raw = L.recv_exact(link.sock, 4000)  # past the info record, into the pictures
        self.assertNotIn(b"pppppppp", raw)
        self.assertNotIn(b"Unit test", raw)

    def test_no_card_and_unplugged(self):
        def none():
            raise S.CardProblem("no-card", "The Pi doesn't see a capture card. Check its USB cable.")

        kind, body = self.open(self.serve(none)).recv()
        self.assertEqual((kind, json.loads(body)["code"]), (L.ERROR, "no-card"))
        link = self.open(self.serve(lambda: Source(fail_after=5)))
        kind = None
        while kind != L.ERROR:
            kind, body = link.recv()
        self.assertIn("unplugged", json.loads(body)["message"])

    def test_a_new_connection_takes_over(self):
        server = self.serve(Source)
        first = self.open(server)
        first.recv()
        second = self.open(server)
        self.assertEqual(second.recv()[0], L.INFO)
        with self.assertRaises((L.LinkError, OSError)):
            while True:
                first.recv()

    def test_slow_network_skips_pictures_then_shrinks_them(self):
        self.addCleanup(setattr, S, "WINDOW_S", S.WINDOW_S)
        S.WINDOW_S = 0.8
        link = self.open(self.serve(lambda: Source(size=400_000)), audio=False)
        self.assertEqual(json.loads(link.recv()[1])["height"], 1080)
        kind, newest, skipped, end = None, 0, 0, time.monotonic() + 15
        while time.monotonic() < end:
            kind, body = link.recv()
            if kind == L.INFO:
                break
            n = int.from_bytes(body[:4], "big")
            skipped += n - newest - 1
            newest = n
            time.sleep(0.08)  # about 12 pictures a second
            link.send(L.PING)
        self.assertEqual(kind, L.INFO, "switched to a smaller picture")
        self.assertEqual(json.loads(body)["height"], 720)
        self.assertGreater(skipped, 10)


if __name__ == "__main__":
    unittest.main()
