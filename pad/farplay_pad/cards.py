"""Finds a USB capture card plugged into this Pi, by looking in /sys (nothing is opened).

A Pi has many /dev/video* nodes of its own (its video decoder, camera parts); only ones on USB count. A capture card
and a webcam look alike to Linux, so each find says whether it looks like a card: Farplay never opens a webcam unless
the owner picks it in Setup.
"""

import glob
import os
import re
from collections import namedtuple

# TCP port of the capture card service (cardserver.py). Same number as the controller's UDP port.
CARD_PORT = 47811

# node: /dev/videoN, sound: ALSA card number of the same USB device or None, guess: looks like a capture card.
Card = namedtuple("Card", "name node sound guess")

CARD_WORDS = ("capture", "hdmi", "usb video", "usb2", "usb3", "hd video", "ms2130", "ms2109", "macrosilicon", "cam link",
              "elgato", "ugreen", "hagibis", "guermok", "avermedia", "game", "uvc")
NOT_CARD_WORDS = ("webcam", "facetime", "brio", "logitech", "lifecam", "integrated camera")
CARD_VENDORS = ("345f", "534d")  # MacroSilicon: the MS2130 and MS2109 chips, whatever name is on the case


def _read(path):
    try:
        with open(path, encoding="utf-8", errors="replace") as f:
            return f.read().strip()
    except OSError:
        return ""


def clean_name(raw):
    """Linux writes "USB3.0 Video: USB3.0 Video"; once is enough."""
    first, sep, rest = raw.partition(": ")
    if sep and (rest.startswith(first) or first.startswith(rest)):
        raw = first
    return raw.strip()[:64] or "Capture card"


def looks_like_card(name, vendor=""):
    n = name.lower()
    if vendor.lower() in CARD_VENDORS:
        return True
    if any(w in n for w in NOT_CARD_WORDS):
        return False
    return any(w in n for w in CARD_WORDS)


def _number(path):
    m = re.search(r"(\d+)$", path)
    return int(m.group(1)) if m else 0


def find_cards(sys_root="/sys"):
    """Every USB video input, likely capture cards first."""
    sounds = {}
    for c in sorted(glob.glob(os.path.join(sys_root, "class/sound/card[0-9]*")), key=_number):
        dev = os.path.realpath(os.path.join(c, "device"))
        sounds.setdefault(os.path.dirname(dev), _number(c))
    found = []
    for v in sorted(glob.glob(os.path.join(sys_root, "class/video4linux/video[0-9]*")), key=_number):
        dev = os.path.realpath(os.path.join(v, "device"))
        # index 0 is the picture; a UVC device's other nodes carry metadata.
        if "/usb" not in dev or _read(os.path.join(v, "index")) not in ("", "0"):
            continue
        usb = os.path.dirname(dev)  # the USB device; `dev` is one interface of it
        name = clean_name(_read(os.path.join(v, "name")))
        guess = looks_like_card(name, _read(os.path.join(usb, "idVendor")))
        found.append(Card(name, "/dev/" + os.path.basename(v), sounds.get(usb), guess))
    return sorted(found, key=lambda c: not c.guess)


def best_card(sys_root="/sys"):
    cards = find_cards(sys_root)
    return cards[0] if cards else None
