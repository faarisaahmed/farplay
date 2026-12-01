"""Wire format for Farplay Pad (docs/PAD-PROTOCOL.md).

Every datagram:

    offset size
    0      4    magic "FPAD"
    4      1    version (1)
    5      1    type
    6      4    keyId = SHA-256(key)[:4]
    10     8    time, ms since 1970 (uint64, big-endian)
    18     n    body
    18+n   16   tag = HMAC-SHA256(key, bytes 0 .. 18+n-1)[:16]

Stdlib only.
"""

import base64
import binascii
import hashlib
import hmac
import json
import re
import struct
from collections import namedtuple

MAGIC = b"FPAD"
VERSION = 1
PORT = 47811

FIND = 1
STATUS = 2
STATE = 3
COMMAND = 4

TYPE_NAMES = {FIND: "find", STATUS: "status", STATE: "state", COMMAND: "command"}

KEY_LEN = 32
KEY_TEXT_LEN = 43  # base64url without padding
KEY_ID_LEN = 4
HEADER_LEN = 18
TAG_LEN = 16
MIN_LEN = HEADER_LEN + TAG_LEN
STATE_BODY_LEN = 13
MAX_JSON_BODY = 1000

FRESH_WINDOW_MS = 5000

_HEADER = struct.Struct(">4sBB4sQ")
_STATE = struct.Struct(">IhhhhB")

# Button bit numbers (state body, uint32 bitmask).
BUTTON_BITS = {
    "A": 0,
    "B": 1,
    "X": 2,
    "Y": 3,
    "L": 4,
    "R": 5,
    "ZL": 6,
    "ZR": 7,
    "MINUS": 8,
    "PLUS": 9,
    "HOME": 10,
    "CAPTURE": 11,
    "LSTICK": 12,
    "RSTICK": 13,
    "DPAD_UP": 14,
    "DPAD_DOWN": 15,
    "DPAD_LEFT": 16,
    "DPAD_RIGHT": 17,
}
BUTTON_MASK = (1 << 18) - 1  # "Other bits are ignored."

FLAG_RELEASE_ALL = 0x01

STICK_MAX = 32767


class ProtocolError(ValueError):
    """A datagram that must be dropped. `reason` is a short tag for logs."""

    def __init__(self, reason):
        super().__init__(reason)
        self.reason = reason


Datagram = namedtuple("Datagram", "type key_id time body")
State = namedtuple("State", "buttons lx ly rx ry flags")


def button(*names):
    """Bitmask for the given button names, e.g. button("A", "ZR")."""
    mask = 0
    for name in names:
        mask |= 1 << BUTTON_BITS[name]
    return mask


# ---------------------------------------------------------------- key


def key_id(key):
    return hashlib.sha256(key).digest()[:KEY_ID_LEN]


_KEY_TEXT_RE = re.compile(r"^[A-Za-z0-9_-]{43}$")


def decode_key(text):
    """43-char base64url (no padding) -> 32 raw bytes. Raises ValueError."""
    text = text.strip()
    if not _KEY_TEXT_RE.match(text):
        raise ValueError("a pad key is 43 characters of base64url (A-Z a-z 0-9 - _)")
    try:
        raw = base64.urlsafe_b64decode(text + "=")
    except (binascii.Error, ValueError):
        raise ValueError("pad key is not valid base64url")
    if len(raw) != KEY_LEN:
        raise ValueError("pad key must decode to 32 bytes")
    # Reject non-canonical encodings (unused low bits set) so a key has one spelling.
    if encode_key(raw) != text:
        raise ValueError("pad key is not canonical base64url")
    return raw


def encode_key(key):
    return base64.urlsafe_b64encode(key).decode("ascii").rstrip("=")


# ---------------------------------------------------------------- datagrams


def _tag(key, data):
    return hmac.new(key, data, hashlib.sha256).digest()[:TAG_LEN]


def build(key, msg_type, time_ms, body=b"", kid=None):
    """Build one datagram. `kid` may be passed to skip re-hashing the key."""
    if kid is None:
        kid = key_id(key)
    if not 0 <= time_ms < 1 << 64:
        raise ValueError("time out of range")
    head = _HEADER.pack(MAGIC, VERSION, msg_type, kid, time_ms)
    data = head + bytes(body)
    return data + _tag(key, data)


def parse(key, data, kid=None):
    """Check and decode a datagram. Raises ProtocolError on anything wrong.

    Order (as in the doc): magic, version, keyId, length, then tag in constant
    time. Freshness is checked separately (ReplayGuard), because it needs
    receiver state.
    """
    if kid is None:
        kid = key_id(key)
    if len(data) < MIN_LEN:
        raise ProtocolError("short")
    magic, version, msg_type, dkid, time_ms = _HEADER.unpack_from(data, 0)
    if magic != MAGIC:
        raise ProtocolError("magic")
    if version != VERSION:
        raise ProtocolError("version")
    if dkid != kid:
        raise ProtocolError("keyid")
    body_len = len(data) - MIN_LEN
    if msg_type == FIND:
        ok = body_len == 0
    elif msg_type == STATE:
        ok = body_len == STATE_BODY_LEN
    elif msg_type in (STATUS, COMMAND):
        ok = body_len <= MAX_JSON_BODY
    else:
        raise ProtocolError("type")
    if not ok:
        raise ProtocolError("length")
    signed = data[:-TAG_LEN]
    if not hmac.compare_digest(_tag(key, signed), data[-TAG_LEN:]):
        raise ProtocolError("tag")
    return Datagram(msg_type, dkid, time_ms, bytes(data[HEADER_LEN:-TAG_LEN]))


class ReplayGuard:
    """Freshness rule: |time - now| <= 5000 ms, and time strictly greater than
    the last accepted time for the same family."""

    def __init__(self, window_ms=FRESH_WINDOW_MS):
        self.window_ms = window_ms
        self._last = {}

    def check(self, family, time_ms, now_ms):
        """Return None if fresh (and remember it), else a reason string."""
        if abs(time_ms - now_ms) > self.window_ms:
            return "stale"
        last = self._last.get(family)
        if last is not None and time_ms <= last:
            return "replay"
        self._last[family] = time_ms
        return None


# ---------------------------------------------------------------- bodies


def _clamp(v, lo, hi):
    return lo if v < lo else hi if v > hi else v


def pack_state(buttons, lx=0, ly=0, rx=0, ry=0, flags=0):
    return _STATE.pack(
        buttons & 0xFFFFFFFF,
        _clamp(int(lx), -32768, 32767),
        _clamp(int(ly), -32768, 32767),
        _clamp(int(rx), -32768, 32767),
        _clamp(int(ry), -32768, 32767),
        flags & 0xFF,
    )


def unpack_state(body):
    if len(body) != STATE_BODY_LEN:
        raise ProtocolError("length")
    return State(*_STATE.unpack(body))


def stick_to_nxbt(v):
    """int16 stick value -> NXBT's -100..100: round(v * 100 / 32767), clamped."""
    return _clamp(int(round(v * 100 / STICK_MAX)), -100, 100)


def encode_json(obj):
    data = json.dumps(obj, separators=(",", ":"), ensure_ascii=False).encode("utf-8")
    if len(data) > MAX_JSON_BODY:
        raise ValueError("JSON body over %d bytes" % MAX_JSON_BODY)
    return data


def decode_json(body):
    """UTF-8 JSON object, or raises ProtocolError."""
    try:
        obj = json.loads(body.decode("utf-8"))
    except (UnicodeDecodeError, ValueError):
        raise ProtocolError("json")
    if not isinstance(obj, dict):
        raise ProtocolError("json")
    return obj
