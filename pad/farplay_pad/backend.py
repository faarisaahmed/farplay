"""Controller backends: the thing that actually presses buttons on the Switch.

`Backend` is the interface the daemon talks to. `NxbtBackend` (nxbt_backend.py)
drives a real Switch over Bluetooth; `FakeBackend` records calls for tests.
"""

import json
import threading
from collections import namedtuple

from .protocol import BUTTON_BITS, BUTTON_MASK, stick_to_nxbt

# Buttons as a bitmask (protocol bit numbers), sticks already scaled to -100..100.
PadInput = namedtuple("PadInput", "buttons lx ly rx ry")
NEUTRAL = PadInput(0, 0, 0, 0, 0)

# switch: "connected" | "connecting" | "pairing" | "unpaired" | "error"
BackendStatus = namedtuple("BackendStatus", "switch paired error")

SWITCH_STATES = ("connected", "connecting", "pairing", "unpaired", "error")


def input_from_state(state):
    """protocol.State -> PadInput (ignores unknown bits, scales sticks)."""
    return PadInput(
        state.buttons & BUTTON_MASK,
        stick_to_nxbt(state.lx),
        stick_to_nxbt(state.ly),
        stick_to_nxbt(state.rx),
        stick_to_nxbt(state.ry),
    )


class Backend:
    """Interface. All methods must return quickly (the daemon calls them from
    its packet loop); slow Bluetooth work belongs on the backend's own thread."""

    def start(self):
        pass

    def set_input(self, pad_input):
        """Hold exactly these buttons/sticks until the next call."""
        raise NotImplementedError

    def pair(self):
        """Become discoverable so a Switch on Change Grip/Order can pair."""
        raise NotImplementedError

    def forget(self):
        """Forget the remembered Switch (and disconnect from it)."""
        raise NotImplementedError

    def status(self):
        """Current BackendStatus. Cheap; called often."""
        raise NotImplementedError

    def close(self):
        pass


class FakeBackend(Backend):
    """Records everything; status is whatever the test sets."""

    def __init__(self):
        self.lock = threading.Lock()
        self.inputs = []
        self.commands = []
        self.current = NEUTRAL
        self._status = BackendStatus("unpaired", False, None)
        self.started = False
        self.closed = False

    def start(self):
        self.started = True

    def set_input(self, pad_input):
        with self.lock:
            self.inputs.append(pad_input)
            self.current = pad_input

    def pair(self):
        with self.lock:
            self.commands.append("pair")
            self._status = BackendStatus("pairing", self._status.paired, None)

    def forget(self):
        with self.lock:
            self.commands.append("forget")
            self._status = BackendStatus("unpaired", False, None)

    def set_status(self, switch, paired, error=None):
        with self.lock:
            self._status = BackendStatus(switch, paired, error)

    def status(self):
        with self.lock:
            return self._status

    def close(self):
        self.closed = True


# ---------------------------------------------------------------- NXBT mapping
#
# NXBT's direct-input packet (nxbt/nxbt.py DIRECT_INPUT_PACKET, returned by
# Nxbt.create_input_packet()). Copied here so the mapping can be tested
# without nxbt installed; the real backend uses NXBT's own template.

NXBT_IDLE_PACKET = {
    "L_STICK": {"PRESSED": False, "X_VALUE": 0, "Y_VALUE": 0,
                "LS_UP": False, "LS_LEFT": False, "LS_RIGHT": False, "LS_DOWN": False},
    "R_STICK": {"PRESSED": False, "X_VALUE": 0, "Y_VALUE": 0,
                "RS_UP": False, "RS_LEFT": False, "RS_RIGHT": False, "RS_DOWN": False},
    "DPAD_UP": False, "DPAD_LEFT": False, "DPAD_RIGHT": False, "DPAD_DOWN": False,
    "L": False, "ZL": False, "R": False, "ZR": False,
    "JCL_SR": False, "JCL_SL": False, "JCR_SR": False, "JCR_SL": False,
    "PLUS": False, "MINUS": False, "HOME": False, "CAPTURE": False,
    "Y": False, "X": False, "B": False, "A": False,
}

# protocol button name -> path in the NXBT packet
NXBT_KEYS = {
    "A": ("A",), "B": ("B",), "X": ("X",), "Y": ("Y",),
    "L": ("L",), "R": ("R",), "ZL": ("ZL",), "ZR": ("ZR",),
    "MINUS": ("MINUS",), "PLUS": ("PLUS",),
    "HOME": ("HOME",), "CAPTURE": ("CAPTURE",),
    "LSTICK": ("L_STICK", "PRESSED"), "RSTICK": ("R_STICK", "PRESSED"),
    "DPAD_UP": ("DPAD_UP",), "DPAD_DOWN": ("DPAD_DOWN",),
    "DPAD_LEFT": ("DPAD_LEFT",), "DPAD_RIGHT": ("DPAD_RIGHT",),
}


def copy_packet(template):
    # NXBT itself copies packets via JSON (deepcopy isn't safe on its proxies).
    return json.loads(json.dumps(template))


def to_nxbt_packet(pad_input, template=None, swap_plus_minus=False):
    """PadInput -> NXBT direct-input dict.

    `swap_plus_minus`: NXBT's GitHub master (not the 0.1.4 release on PyPI)
    writes the PLUS key to the Minus bit and vice versa in direct input; the
    real backend detects that at runtime and sets this flag so the Switch
    always sees the right button.
    """
    packet = copy_packet(template if template is not None else NXBT_IDLE_PACKET)
    for name, bit in BUTTON_BITS.items():
        if name == "MINUS" and swap_plus_minus:
            path = NXBT_KEYS["PLUS"]
        elif name == "PLUS" and swap_plus_minus:
            path = NXBT_KEYS["MINUS"]
        else:
            path = NXBT_KEYS[name]
        pressed = bool(pad_input.buttons & (1 << bit))
        if len(path) == 1:
            packet[path[0]] = pressed
        else:
            packet[path[0]][path[1]] = pressed
    packet["L_STICK"]["X_VALUE"] = int(pad_input.lx)
    packet["L_STICK"]["Y_VALUE"] = int(pad_input.ly)
    packet["R_STICK"]["X_VALUE"] = int(pad_input.rx)
    packet["R_STICK"]["Y_VALUE"] = int(pad_input.ry)
    return packet
