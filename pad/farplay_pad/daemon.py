"""The Farplay Pad daemon: one UDP socket, one thread, no surprises.

- `find`    -> remember the Mac's address, answer with `status`.
- `state`   -> apply to the controller at once (only if it changed).
- `command` -> pair / forget, answer with `status`.
- No valid `state` for 500 ms, or the release-all flag -> let go of everything.
- Backend status changes -> `status` to the last Mac address.
- `status` is sent at most every 250 ms.

Anything that fails the protocol checks is dropped (and counted in the log).
"""

import logging
import select
import socket
import time

from . import __version__
from . import protocol as P
from .backend import NEUTRAL, input_from_state
from .cards import CARD_PORT, best_card

log = logging.getLogger("farplay_pad")

RELEASE_AFTER_S = 0.5
STATUS_INTERVAL_S = 0.25
STATUS_POLL_S = 0.1
CARD_POLL_S = 2.0  # how often to look for a capture card on this Pi's USB
DROP_LOG_INTERVAL_S = 10.0
MAX_NAME = 64


def wall_ms():
    return int(time.time() * 1000)


class PadDaemon:
    def __init__(self, key, backend, bind=("0.0.0.0", P.PORT), hostname=None,
                 clock_ms=wall_ms, monotonic=time.monotonic,
                 release_after=RELEASE_AFTER_S, status_interval=STATUS_INTERVAL_S, find_card=best_card):
        self.key = key
        self.kid = P.key_id(key)
        self.backend = backend
        self.hostname = (hostname or socket.gethostname() or "farplay-pad")[:MAX_NAME]
        self.clock_ms = clock_ms
        self.mono = monotonic
        self.release_after = release_after
        self.status_interval = status_interval

        self.guard = P.ReplayGuard()
        self.sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        self.sock.bind(bind)
        self.sock.setblocking(False)

        self.mac_addr = None  # where the Mac last talked to us from
        self.applied = NEUTRAL  # what the backend is holding right now
        self.last_state_at = None
        self._status_seen = backend.status()
        self._status_sent_at = None
        self._pending = []  # addresses owed a status
        self._drops = {}
        self._drop_logged_at = None
        self._running = False
        self.find_card = find_card
        self.card = find_card()
        self._card_looked_at = monotonic()

    @property
    def address(self):
        return self.sock.getsockname()

    # ------------------------------------------------------------ status

    def status_body(self):
        st = self.backend.status()
        return {
            "v": 1,
            "name": self.hostname,
            "pad": __version__,
            "switch": st.switch,
            "paired": bool(st.paired),
            "error": (st.error or "unknown error") if st.switch == "error" else None,
            # A capture card on this Pi (cardserver.py sends its picture), or null.
            "card": {"name": self.card.name, "guess": self.card.guess, "port": CARD_PORT} if self.card else None,
        }

    def _owe_status(self, addr):
        if addr is not None and addr not in self._pending:
            self._pending.append(addr)

    def _flush_status(self, now):
        if not self._pending:
            return
        if self._status_sent_at is not None and now - self._status_sent_at < self.status_interval:
            return
        body = P.encode_json(self.status_body())
        datagram = P.build(self.key, P.STATUS, self.clock_ms(), body, self.kid)
        for addr in self._pending:
            try:
                self.sock.sendto(datagram, addr)
            except OSError as e:
                log.warning("could not send status to %s:%s: %s", addr[0], addr[1], e)
        self._pending = []
        self._status_sent_at = now

    def _watch_status(self):
        st = self.backend.status()
        if st != self._status_seen:
            if self._status_seen is not None or st.switch == "error":
                extra = (": " + st.error) if st.switch == "error" and st.error else ""
                log.info("switch: %s%s (paired: %s)", st.switch, extra, "yes" if st.paired else "no")
            self._status_seen = st
            self._owe_status(self.mac_addr)

    def _watch_card(self, now):
        if now - self._card_looked_at < CARD_POLL_S:
            return
        self._card_looked_at = now
        card = self.find_card()
        if card != self.card:
            log.info("capture card: %s", card.name if card else "gone")
            self.card = card
            self._owe_status(self.mac_addr)

    # ------------------------------------------------------------ input

    def _apply(self, target, why=None):
        if target == self.applied:
            return
        was_idle = self.applied == NEUTRAL
        self.backend.set_input(target)
        self.applied = target
        if target == NEUTRAL and why:
            log.info("released all buttons (%s)", why)
        elif was_idle and target != NEUTRAL and self.last_state_at is None:
            log.info("input started")

    def release(self, why):
        self._apply(NEUTRAL, why)

    # ------------------------------------------------------------ packets

    def _drop(self, reason, addr):
        self._drops[reason] = self._drops.get(reason, 0) + 1
        now = self.mono()
        if self._drop_logged_at is None or now - self._drop_logged_at >= DROP_LOG_INTERVAL_S:
            counts = ", ".join("%s %d" % kv for kv in sorted(self._drops.items()))
            hint = ""
            if "keyid" in self._drops or "tag" in self._drops:
                hint = " (a Mac with a different pad key? re-run the installer with the key Farplay shows)"
            log.info("ignored datagrams: %s; last from %s%s", counts, addr[0], hint)
            self._drops = {}
            self._drop_logged_at = now

    def handle(self, data, addr):
        """Process one received datagram."""
        try:
            dg = P.parse(self.key, data, self.kid)
        except P.ProtocolError as e:
            self._drop(e.reason, addr)
            return
        if dg.type == P.STATUS:  # Pad -> Mac only
            self._drop("type", addr)
            return
        reason = self.guard.check(dg.type, dg.time, self.clock_ms())
        if reason:
            self._drop(reason, addr)
            return

        if self.mac_addr != addr:
            log.info("Mac at %s:%s", addr[0], addr[1])
            self.mac_addr = addr
            self._owe_status(addr)  # a new Mac (or new port) learns our status at once

        if dg.type == P.STATE:
            state = P.unpack_state(dg.body)
            if state.flags & P.FLAG_RELEASE_ALL:
                self.release("viewer left")
                self.last_state_at = None
            else:
                self._apply(input_from_state(state))
                self.last_state_at = self.mono()
        elif dg.type == P.FIND:
            self._owe_status(addr)
        elif dg.type == P.COMMAND:
            try:
                cmd = P.decode_json(dg.body).get("c")
            except P.ProtocolError:
                cmd = None
            if cmd == "pair":
                log.info("command: pair")
                self.backend.pair()
            elif cmd == "forget":
                log.info("command: forget")
                self.backend.forget()
            else:
                log.info("unknown command %r", cmd)
            self._watch_status()
            self._owe_status(addr)

    # ------------------------------------------------------------ loop

    def tick(self):
        """Timers: the 500 ms safety release, status changes, status sends."""
        now = self.mono()
        if self.applied != NEUTRAL and (
                self.last_state_at is None or now - self.last_state_at >= self.release_after):
            self.release("no input for %d ms" % int(self.release_after * 1000))
            self.last_state_at = None
        self._watch_status()
        self._watch_card(now)
        self._flush_status(now)

    def _timeout(self):
        now = self.mono()
        t = STATUS_POLL_S
        if self.applied != NEUTRAL and self.last_state_at is not None:
            t = min(t, self.last_state_at + self.release_after - now)
        if self._pending and self._status_sent_at is not None:
            t = min(t, self._status_sent_at + self.status_interval - now)
        return max(0.0, t)

    def poll(self, timeout=None):
        """Wait for datagrams (up to `timeout`), handle them, run timers."""
        if timeout is None:
            timeout = self._timeout()
        ready, _, _ = select.select([self.sock], [], [], timeout)
        if ready:
            for _ in range(64):  # drain what's queued, then run timers
                try:
                    data, addr = self.sock.recvfrom(2048)
                except (BlockingIOError, InterruptedError):
                    break
                except OSError as e:  # e.g. ICMP port unreachable surfacing on Linux
                    log.debug("recv: %s", e)
                    break
                self.handle(data, addr)
        self.tick()

    def serve_forever(self):
        self._running = True
        host, port = self.address
        log.info("Farplay Pad %s listening on %s:%d (key id %s)", __version__, host, port, self.kid.hex())
        while self._running:
            self.poll()

    def stop(self):
        self._running = False

    def close(self):
        try:
            self.release("stopping")
        finally:
            self.sock.close()
