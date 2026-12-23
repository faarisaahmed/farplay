"""The capture card link's wire format (docs/PAD-PROTOCOL.md, "The capture card on the Pi").

TCP. Both ends prove they have the pad key without sending it, then everything is sealed with ChaCha20-Poly1305 under
keys made for this one connection. The picture is private: it never crosses the network in the clear.
"""

import hashlib
import hmac
import json
import os
import socket
import struct

from cryptography.exceptions import InvalidTag
from cryptography.hazmat.primitives.ciphers.aead import ChaCha20Poly1305

from . import protocol as P

MAGIC = b"FPCV"
VERSION = 1
NONCE_LEN = 32
HELLO_LEN = 4 + 1 + P.KEY_ID_LEN + NONCE_LEN
ANSWER_LEN = 4 + 1 + NONCE_LEN + 32

# Pi -> Mac
INFO = 1
VIDEO = 2
AUDIO = 3
ERROR = 4
IDLE = 5
# Mac -> Pi
START = 1
PING = 2

MAX_FROM_MAC = 4096
MAX_FROM_PI = 8 << 20
SEAL_TAG = 16


class LinkError(Exception):
    pass


def _mac(key, label, nonce_mac, nonce_pi):
    return hmac.new(key, label + nonce_mac + nonce_pi, hashlib.sha256).digest()


def proof(key, side, nonce_mac, nonce_pi):
    """side: b"pi" or b"mac"."""
    return _mac(key, b"farplay card proof " + side + b"\0", nonce_mac, nonce_pi)


def record_key(key, sender, nonce_mac, nonce_pi):
    return _mac(key, b"farplay card key " + sender + b"\0", nonce_mac, nonce_pi)


def recv_exact(sock, n):
    buf = bytearray(n)
    view = memoryview(buf)
    got = 0
    while got < n:
        k = sock.recv_into(view[got:])
        if k == 0:
            raise LinkError("closed")
        got += k
    return bytes(buf)


class Link:
    """One side of an open link: sealed records, each a u32 length then the sealed (type byte + payload)."""

    def __init__(self, sock, send_key, recv_key, max_recv):
        self.sock = sock
        self._seal = ChaCha20Poly1305(send_key)
        self._open = ChaCha20Poly1305(recv_key)
        self._sent = 0
        self._got = 0
        self.max_recv = max_recv

    @staticmethod
    def _nonce(n):
        return b"\0\0\0\0" + struct.pack(">Q", n)

    def send(self, kind, payload=b""):
        """Not thread safe: one thread sends."""
        sealed = self._seal.encrypt(self._nonce(self._sent), b"%c%b" % (kind, payload), None)
        self._sent += 1
        self.sock.sendall(struct.pack(">I", len(sealed)) + sealed)

    def send_json(self, kind, obj):
        self.send(kind, json.dumps(obj, separators=(",", ":"), ensure_ascii=False).encode("utf-8"))

    def recv(self):
        """The next record as (type, payload). Raises LinkError or OSError (a timeout is one)."""
        (n,) = struct.unpack(">I", recv_exact(self.sock, 4))
        if not SEAL_TAG < n <= self.max_recv:
            raise LinkError("length")
        try:
            plain = self._open.decrypt(self._nonce(self._got), recv_exact(self.sock, n), None)
        except InvalidTag:
            raise LinkError("seal")
        self._got += 1
        return plain[0], plain[1:]


def accept(sock, key):
    """The Pi's side of the handshake."""
    hello = recv_exact(sock, HELLO_LEN)
    if hello[:4] != MAGIC or hello[4] != VERSION:
        raise LinkError("not a Farplay link")
    if hello[5:5 + P.KEY_ID_LEN] != P.key_id(key):
        raise LinkError("keyid")
    nonce_mac = hello[-NONCE_LEN:]
    nonce_pi = os.urandom(NONCE_LEN)
    sock.sendall(MAGIC + bytes([VERSION]) + nonce_pi + proof(key, b"pi", nonce_mac, nonce_pi))
    if not hmac.compare_digest(recv_exact(sock, 32), proof(key, b"mac", nonce_mac, nonce_pi)):
        raise LinkError("proof")
    return Link(sock, record_key(key, b"pi", nonce_mac, nonce_pi), record_key(key, b"mac", nonce_mac, nonce_pi),
                MAX_FROM_MAC)


def connect(address, key, timeout=5.0):
    """The Mac's side, for tests (the app's own is host/app/Sources/FarplayMedia/PiCard.swift)."""
    sock = socket.create_connection(address, timeout=timeout)
    try:
        nonce_mac = os.urandom(NONCE_LEN)
        sock.sendall(MAGIC + bytes([VERSION]) + P.key_id(key) + nonce_mac)
        answer = recv_exact(sock, ANSWER_LEN)
        nonce_pi = answer[5:5 + NONCE_LEN]
        if answer[:5] != MAGIC + bytes([VERSION]) or not hmac.compare_digest(
                answer[-32:], proof(key, b"pi", nonce_mac, nonce_pi)):
            raise LinkError("proof")
        sock.sendall(proof(key, b"mac", nonce_mac, nonce_pi))
        return Link(sock, record_key(key, b"mac", nonce_mac, nonce_pi), record_key(key, b"pi", nonce_mac, nonce_pi),
                    MAX_FROM_PI)
    except BaseException:
        sock.close()
        raise
