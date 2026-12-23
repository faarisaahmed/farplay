"""python3 -m farplay_pad.cardserver [--key-file PATH] [--port N]

Sends the picture and sound of a USB capture card on this Pi to the Mac, so the Mac can be anywhere on the home
network. It runs apart from the controller service (its own process, not root), so a busy picture can't hold up a
button press.

The card already compresses every picture by itself (MJPEG), so the Pi only passes them on. If the network can't keep
up, pictures are skipped rather than queued (a queue would be delay), and after a few seconds of that the card is
switched to a smaller size.
"""

import argparse
import collections
import errno
import glob
import json
import logging
import os
import signal
import socket
import subprocess
import sys
import threading
import time

from . import __version__
from . import cardlink as L
from .cards import CARD_PORT, Card, best_card

log = logging.getLogger("farplay_pad.card")

HANDSHAKE_S = 5.0
SILENT_S = 5.0          # the Mac pings every second; this long without one and it is gone
MAX_HANDSHAKES = 4
NO_PICTURE_S = 5.0
IDLE_S = 1.0
AUDIO_CHUNK = 1920      # 10 ms of 48 kHz stereo, 16 bit
AUDIO_WAITING = 10      # chunks kept while the network is busy (100 ms), then the oldest go
WINDOW_S = 3.0
MIN_RATE = 10           # fewer pictures a second than this from the card say nothing about the network
STRUGGLING = 0.75       # sending under this share of the pictures...
WINDOWS_BEFORE_STEP = 2  # ...for this many windows in a row: a smaller picture


class CardProblem(Exception):
    """Something the player should be told. code: "no-card" or "failed"."""

    def __init__(self, code, message):
        super().__init__(message)
        self.code, self.message = code, message


# ---------------------------------------------------------------- where pictures and sound come from


class CardSource:
    """The real capture card."""

    def __init__(self, card):
        from . import v4l2

        self.v4l2 = v4l2
        self.name = card.name
        self.node = card.node
        self.sound = "plughw:%d,0" % card.sound if isinstance(card.sound, int) else card.sound
        self.camera = None
        self.steps = []

    def open(self):
        try:
            self.camera = self.v4l2.Camera(self.node)
            self.steps = self.v4l2.ladder(self.camera.modes())
        except OSError as e:
            raise self._problem(e)
        if not self.steps:
            raise CardProblem("failed", "The capture card on the Pi only sends uncompressed pictures, which are too big "
                              "for the network. It needs a card with MJPEG (most have it).")

    def start(self, step):
        try:
            return self.camera.start(self.steps[step])
        except OSError as e:
            raise self._problem(e)

    def read(self, timeout):
        """(newest picture or None, how many the card has made since the last call)"""
        try:
            return self.camera.read(timeout)
        except OSError as e:
            raise self._problem(e)

    def stop(self):
        self.camera.stop()

    def close(self):
        if self.camera:
            self.camera.close()

    @staticmethod
    def _problem(e):
        if e.errno in (errno.ENODEV, errno.ENOENT, errno.ENXIO):
            return CardProblem("no-card", "The capture card was unplugged from the Pi.")
        if e.errno == errno.EBUSY:
            return CardProblem("failed", "Another program on the Pi is using the capture card.")
        return CardProblem("failed", "The Pi couldn't read the capture card (%s)." % (e.strerror or e))

    def sound_command(self):
        if not self.sound:
            return None
        return ["arecord", "-q", "-D", self.sound, "-f", "S16_LE", "-r", "48000", "-c", "2", "-t", "raw",
                "--period-time=10000", "--buffer-time=80000"]


_TONE = """
import math, struct, sys, time
n, t = 0, time.monotonic()
while True:
    v = [int(6000 * math.sin((n + i) * 2 * math.pi * 440 / 48000)) for i in range(480)]
    sys.stdout.buffer.write(b"".join(struct.pack("<hh", x, x) for x in v))
    sys.stdout.buffer.flush()
    n += 480
    time.sleep(max(0, t + n / 48000 - time.monotonic()))
"""


class FakeSource:
    """1080p JPEG files at 60 a second and a tone, for trying the link on any computer."""

    name = "Test card"
    fps = 60.0

    def __init__(self, folder):
        self.pictures = []
        for path in sorted(glob.glob(os.path.join(folder, "*.jpg"))):
            with open(path, "rb") as f:
                self.pictures.append(f.read())
        if not self.pictures:
            raise ValueError("no .jpg files in %s" % folder)
        self.steps = [(1920, 1080, self.fps)]
        self.started = self.taken = 0

    def open(self):
        pass

    def start(self, step):
        self.started, self.taken = time.monotonic(), 0
        return self.steps[step]

    def read(self, timeout):
        time.sleep(max(0, min(timeout, self.started + (self.taken + 1) / self.fps - time.monotonic())))
        due = int((time.monotonic() - self.started) * self.fps)
        count, self.taken = due - self.taken, due
        return (self.pictures[due % len(self.pictures)], count) if count else (None, 0)

    def stop(self):
        pass

    def close(self):
        pass

    def sound_command(self):
        return [sys.executable, "-c", _TONE]


# ---------------------------------------------------------------- one Mac watching


class Session:
    def __init__(self, link, source, want_audio):
        self.link = link
        self.source = source
        self.want_audio = want_audio
        self.cond = threading.Condition()
        self.over = False
        self.why = ""
        self.problem = None
        self.picture = None     # the newest one, not yet sent
        self.info = None        # set when the size changes; sent before the next picture
        self.sounds = collections.deque(maxlen=AUDIO_WAITING)
        self.step = 0
        self.arrived = 0        # pictures the card gave us, and pictures sent, in this window
        self.sent = 0
        self.total = 0
        self.arecord = None

    def end(self, why, problem=None):
        """Ends the session; only the first reason counts. With a problem, run() still has it to tell the Mac."""
        with self.cond:
            if self.over:
                return
            self.over, self.why, self.problem = True, why, problem
            self.cond.notify_all()
        if problem is None:
            self._hang_up()  # wakes a send or receive that is waiting on the network

    def _hang_up(self):
        try:
            self.link.sock.shutdown(socket.SHUT_RDWR)
        except OSError:
            pass

    def run(self):
        threads = []
        try:
            self.source.open()
            self._start_step(0)
            work = [self._pictures, self._listen] + ([self._sound] if self._has_sound() else [])
            threads = [threading.Thread(target=self._guard, args=(w,), daemon=True) for w in work]
            for t in threads:
                t.start()
            self._send_all()
        except CardProblem as e:
            self.end(e.message, e)
        except (OSError, L.LinkError) as e:
            self.end("the connection ended (%s)" % e)
        finally:
            self.end("finished")
            if self.problem:
                try:
                    self.link.send_json(L.ERROR, {"code": self.problem.code, "message": self.problem.message})
                except (OSError, L.LinkError):
                    pass
            self._hang_up()
            if self.arecord:
                self.arecord.kill()
            for t in threads:
                t.join(3)
            self.source.close()

    def _has_sound(self):
        return bool(self.want_audio and self.source.sound_command())

    def _guard(self, work):
        try:
            work()
        except CardProblem as e:
            self.end(e.message, e)
        except (OSError, L.LinkError) as e:
            self.end("the Mac went away (%s)" % e)
        except Exception as e:  # a bug must end the session, not leave it frozen
            log.exception("unexpected")
            self.end(str(e), CardProblem("failed", "Something went wrong on the Pi while reading the capture card."))

    def _pictures(self):
        """Takes pictures as they come, keeping only the newest, and picks a smaller size on a slow network."""
        last = window = time.monotonic()
        struggling = 0
        while not self.over:
            data, count = self.source.read(0.25)
            now = time.monotonic()
            if data:
                last = now
                with self.cond:
                    self.picture = data
                    self.arrived += count
                    self.cond.notify_all()
            elif now - last > NO_PICTURE_S:
                raise CardProblem("failed", "The capture card on the Pi isn't sending a picture. Unplug it, plug it back "
                                  "in, and check the HDMI cable from the dock.")
            if now - window < WINDOW_S:
                continue
            with self.cond:
                arrived, sent = self.arrived, self.sent
                self.arrived = self.sent = 0
            window = now
            enough = arrived >= WINDOW_S * MIN_RATE
            struggling = struggling + 1 if enough and sent < arrived * STRUGGLING else 0
            if struggling >= WINDOWS_BEFORE_STEP and self.step + 1 < len(self.source.steps):
                log.info("the network carried %d of %d pictures: using a smaller size", sent, arrived)
                self.source.stop()
                self._start_step(self.step + 1)
                struggling = 0
                last = window = time.monotonic()

    def _start_step(self, step):
        self.step = step
        width, height, fps = self.source.start(step)
        log.info("capture card at %dx%d, %g pictures a second", width, height, fps)
        with self.cond:
            self.picture = None
            self.arrived = self.sent = 0
            self.info = {"v": 1, "name": self.source.name, "width": width, "height": height, "fps": fps,
                         "sound": self._has_sound()}
            self.cond.notify_all()

    def _listen(self):
        """The Mac says something every second; silence (the socket's timeout) means it is gone."""
        while not self.over:
            self.link.recv()

    def _sound(self):
        failures = 0
        while not self.over and failures < 5:
            try:
                self.arecord = subprocess.Popen(self.source.sound_command(), stdin=subprocess.DEVNULL,
                                                stdout=subprocess.PIPE, stderr=subprocess.PIPE)
            except OSError as e:
                log.warning("no sound: %s", e)
                return
            got = False
            while not self.over:
                chunk = self.arecord.stdout.read(AUDIO_CHUNK)
                if len(chunk) < AUDIO_CHUNK:
                    break
                got = True
                with self.cond:
                    self.sounds.append(chunk)
                    self.cond.notify_all()
            self.arecord.kill()
            said = self.arecord.communicate()[1].decode("utf-8", "replace").strip()
            if self.over:
                return
            failures = 0 if got else failures + 1
            log.warning("sound stopped: %s", said.splitlines()[-1] if said else "no reason given")
            time.sleep(1)

    def _send_all(self):
        while True:
            with self.cond:
                if not (self.over or self.info or self.sounds or self.picture):
                    self.cond.wait(IDLE_S)
                if self.over:
                    return
                info, self.info = self.info, None
                sounds = list(self.sounds)
                self.sounds.clear()
                picture, self.picture = self.picture, None
            if info:
                self.link.send_json(L.INFO, info)
            for s in sounds:
                self.link.send(L.AUDIO, s)
            if picture:
                self.link.send(L.VIDEO, picture)
                with self.cond:
                    self.sent += 1
                    self.total += 1
            if not (info or sounds or picture):
                self.link.send(L.IDLE)


# ---------------------------------------------------------------- the service


class CardServer:
    """find: returns a source, or raises CardProblem."""

    def __init__(self, key, find, bind=("0.0.0.0", CARD_PORT)):
        self.key = key
        self.find = find
        self.lock = threading.Lock()      # one session at a time holds the card
        self.current = None
        self.shaking = threading.BoundedSemaphore(MAX_HANDSHAKES)
        self.sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        self.sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        self.sock.bind(bind)
        self.sock.listen(8)
        self.sock.settimeout(0.5)         # so close() is noticed
        self.address = self.sock.getsockname()
        self.running = True

    def serve_forever(self):
        log.info("Farplay capture card service %s on port %d", __version__, self.address[1])
        while self.running:
            try:
                conn, addr = self.sock.accept()
            except socket.timeout:
                continue
            except OSError:
                if self.running:
                    time.sleep(0.1)
                continue
            if not self.shaking.acquire(blocking=False):
                conn.close()
                continue
            threading.Thread(target=self._serve, args=(conn, addr), daemon=True).start()

    def _serve(self, conn, addr):
        shaking = True
        try:
            conn.settimeout(HANDSHAKE_S)
            conn.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
            # Hand the kernel only what the network is about to take: pictures waiting there would be old ones.
            if sys.platform.startswith("linux"):
                conn.setsockopt(socket.IPPROTO_TCP, socket.TCP_NOTSENT_LOWAT, 64 * 1024)
            else:
                conn.setsockopt(socket.SOL_SOCKET, socket.SO_SNDBUF, 256 * 1024)
            link = L.accept(conn, self.key)
            kind, body = link.recv()
            if kind != L.START:
                raise L.LinkError("expected start")
            try:
                want_audio = json.loads(body.decode("utf-8")).get("audio") is not False
            except (ValueError, AttributeError):
                raise L.LinkError("bad start")
            conn.settimeout(SILENT_S)
            self.shaking.release()
            shaking = False
            self._watch(link, addr, want_audio)
        except (OSError, L.LinkError) as e:
            log.info("turned away %s: %s", addr[0], e)
        finally:
            if shaking:
                self.shaking.release()
            conn.close()

    def _watch(self, link, addr, want_audio):
        # A Mac that proved it has the key takes over from an earlier connection (usually its own, half dead).
        old = self.current
        if old:
            old.end("a newer connection took over")
        with self.lock:
            try:
                source = self.find()
            except CardProblem as e:
                link.send_json(L.ERROR, {"code": e.code, "message": e.message})
                return
            session = self.current = Session(link, source, want_audio)
            log.info("%s is watching %s", addr[0], source.name)
            began = time.monotonic()
            session.run()
            self.current = None
            log.info("%s stopped: %s (%d pictures in %d s)", addr[0], session.why, session.total,
                     time.monotonic() - began)

    def close(self):
        self.running = False
        current = self.current
        if current:
            current.end("the service is stopping")
        self.sock.close()


def find_source():
    node = os.environ.get("FARPLAY_CARD_VIDEO")  # for tests: any V4L2 device, and any ALSA one
    card = Card("Test card", node, os.environ.get("FARPLAY_CARD_AUDIO"), True) if node else best_card()
    if card is None:
        raise CardProblem("no-card", "The Pi doesn't see a capture card. Check its USB cable.")
    return CardSource(card)


def main(argv=None):
    from .__main__ import DEFAULT_KEY_FILE, load_key, setup_logging

    ap = argparse.ArgumentParser(prog="farplay_pad.cardserver", description="Farplay's capture card service")
    ap.add_argument("--key-file", default=os.environ.get("FARPLAY_PAD_KEY_FILE", DEFAULT_KEY_FILE))
    ap.add_argument("--bind", default="0.0.0.0")
    ap.add_argument("--port", type=int, default=CARD_PORT)
    ap.add_argument("--fake", metavar="DIR", help="send the .jpg files in DIR and a tone instead of a capture card")
    args = ap.parse_args(argv)
    setup_logging(False)
    try:
        key = load_key(args.key_file)
        fake = FakeSource(args.fake) if args.fake else None
        server = CardServer(key, (lambda: fake) if fake else find_source, bind=(args.bind, args.port))
    except (ValueError, OSError) as e:
        log.error("%s", e)
        return 1

    def on_signal(signum, frame):
        server.running = False

    signal.signal(signal.SIGTERM, on_signal)
    signal.signal(signal.SIGINT, on_signal)
    server.serve_forever()
    server.close()
    return 0


if __name__ == "__main__":
    sys.exit(main())
