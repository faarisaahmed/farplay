"""NXBT mapping, and the NxbtBackend state machine against a stub `nxbt` module
(the real one needs Linux, root and Bluetooth)."""

import logging
import os
import sys
import threading
import types
import unittest
from unittest import mock

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.dirname(HERE))

from farplay_pad import nxbt_backend  # noqa: E402
from farplay_pad import protocol as P  # noqa: E402
from farplay_pad.backend import (NEUTRAL, NXBT_IDLE_PACKET, PadInput, copy_packet,  # noqa: E402
                                 input_from_state, to_nxbt_packet)

logging.getLogger("farplay_pad").setLevel(logging.CRITICAL)


class MappingTests(unittest.TestCase):
    def test_neutral_is_nxbt_idle(self):
        self.assertEqual(to_nxbt_packet(NEUTRAL), NXBT_IDLE_PACKET)

    def test_each_button(self):
        expected = {
            "A": ("A",), "B": ("B",), "X": ("X",), "Y": ("Y",), "L": ("L",), "R": ("R",),
            "ZL": ("ZL",), "ZR": ("ZR",), "MINUS": ("MINUS",), "PLUS": ("PLUS",),
            "HOME": ("HOME",), "CAPTURE": ("CAPTURE",),
            "LSTICK": ("L_STICK", "PRESSED"), "RSTICK": ("R_STICK", "PRESSED"),
            "DPAD_UP": ("DPAD_UP",), "DPAD_DOWN": ("DPAD_DOWN",),
            "DPAD_LEFT": ("DPAD_LEFT",), "DPAD_RIGHT": ("DPAD_RIGHT",),
        }
        for name, path in expected.items():
            packet = to_nxbt_packet(PadInput(P.button(name), 0, 0, 0, 0))
            want = copy_packet(NXBT_IDLE_PACKET)
            if len(path) == 1:
                want[path[0]] = True
            else:
                want[path[0]][path[1]] = True
            self.assertEqual(packet, want, name)

    def test_swap_plus_minus(self):
        p = to_nxbt_packet(PadInput(P.button("MINUS"), 0, 0, 0, 0), swap_plus_minus=True)
        self.assertTrue(p["PLUS"])
        self.assertFalse(p["MINUS"])
        p = to_nxbt_packet(PadInput(P.button("PLUS"), 0, 0, 0, 0), swap_plus_minus=True)
        self.assertTrue(p["MINUS"])
        self.assertFalse(p["PLUS"])

    def test_sticks(self):
        inp = input_from_state(P.State(0, 32767, -32767, -16384, 1234, 0))
        self.assertEqual(inp, PadInput(0, 100, -100, -50, 4))
        p = to_nxbt_packet(inp)
        self.assertEqual((p["L_STICK"]["X_VALUE"], p["L_STICK"]["Y_VALUE"]), (100, -100))
        self.assertEqual((p["R_STICK"]["X_VALUE"], p["R_STICK"]["Y_VALUE"]), (-50, 4))

    def test_template_not_mutated(self):
        template = copy_packet(NXBT_IDLE_PACKET)
        to_nxbt_packet(PadInput(P.BUTTON_MASK, 1, 2, 3, 4), template)
        self.assertEqual(template, NXBT_IDLE_PACKET)

    def test_short_error(self):
        se = nxbt_backend.short_error
        self.assertIn("Bluetooth is off", se("Traceback...\ndbus.exceptions.DBusException: "
                                             "org.bluez.Error.NotReady: Resource Not Ready"))
        self.assertIn("root", se("PermissionError: [Errno 13] Permission denied"))
        self.assertEqual(se("a\nb\nValueError: weird"), "ValueError: weird")
        self.assertLessEqual(len(se("x" * 1000)), 160)


# ------------------------------------------------------------------ stub nxbt


class StubNxbt:
    def __init__(self):
        self.state = {}
        self.created = []
        self.removed = []
        self.addresses = []
        self.counter = 0

    def get_available_adapters(self):
        return ["/org/bluez/hci0"]

    def get_switch_addresses(self):
        return list(self.addresses)

    def create_input_packet(self):
        return copy_packet(NXBT_IDLE_PACKET)

    def create_controller(self, controller_type, adapter_path=None, colour_body=None,
                          colour_buttons=None, reconnect_address=None):
        assert controller_type == "PRO_CONTROLLER"
        index = self.counter
        self.counter += 1
        self.created.append(reconnect_address)
        self.state[index] = {"state": "reconnecting" if reconnect_address else "connecting",
                             "errors": False, "direct_input": copy_packet(NXBT_IDLE_PACKET)}
        return index

    def remove_controller(self, index):
        if index not in self.state:
            raise ValueError("Specified controller does not exist")
        self.removed.append(index)
        del self.state[index]


def install_stub_modules(stub, swapped=False, removed_paths=None):
    nxbt = types.ModuleType("nxbt")
    nxbt.Nxbt = lambda: stub
    nxbt.PRO_CONTROLLER = "PRO_CONTROLLER"

    bluez = types.ModuleType("nxbt.bluez")

    def find_devices_by_alias(alias, return_path=False, created_bus=None):
        assert alias == "Nintendo Switch"
        paths = ["/org/bluez/hci0/dev_" + a.replace(":", "_") for a in stub.addresses]
        return (list(stub.addresses), paths) if return_path else list(stub.addresses)

    class BlueZ:
        def __init__(self, adapter_path="/org/bluez/hci0"):
            assert adapter_path == "/org/bluez/hci0"

        def remove_device(self, path):
            removed_paths.append(path)
            stub.addresses = [a for a in stub.addresses
                              if not path.endswith(a.replace(":", "_"))]

    bluez.find_devices_by_alias = find_devices_by_alias
    bluez.BlueZ = BlueZ

    controller = types.ModuleType("nxbt.controller")
    inputmod = types.ModuleType("nxbt.controller.input")

    class InputParser:  # mimics NXBT: MINUS -> 0x01 (0.1.4) or 0x02 (master)
        def __init__(self, protocol):
            self.protocol = protocol

        def parse_controller_input(self, packet):
            shared = 0
            if packet["MINUS"]:
                shared |= 0x02 if swapped else 0x01
            if packet["PLUS"]:
                shared |= 0x01 if swapped else 0x02
            self.protocol.set_button_inputs(0, shared, 0)
            self.protocol.set_left_stick_inputs([0, 0, 0])
            self.protocol.set_right_stick_inputs([0, 0, 0])

    inputmod.InputParser = InputParser
    nxbt.bluez = bluez
    nxbt.controller = controller
    controller.input = inputmod
    return {"nxbt": nxbt, "nxbt.bluez": bluez, "nxbt.controller": controller,
            "nxbt.controller.input": inputmod}


class NxbtBackendTests(unittest.TestCase):
    SWITCH = "98:B6:E9:00:00:01"

    def setUp(self):
        self.stub = StubNxbt()
        self.removed_paths = []
        self.mono = [100.0]
        patches = [
            mock.patch.dict(sys.modules, install_stub_modules(self.stub, False, self.removed_paths)),
            mock.patch.object(nxbt_backend, "SETTLE_S", 0),
            mock.patch.object(nxbt_backend.time, "monotonic", lambda: self.mono[0]),
            mock.patch("multiprocessing.set_start_method"),
        ]
        if hasattr(os, "geteuid"):
            patches.append(mock.patch.object(nxbt_backend.os, "geteuid", lambda: 0))
        for p in patches:
            p.start()
            self.addCleanup(p.stop)
        self.b = nxbt_backend.NxbtBackend()

    def advance(self, s):
        self.mono[0] += s

    def ctrl(self):
        return self.stub.state[self.b.index]

    def test_unpaired_idles_until_pair(self):
        self.b._init_nxbt()
        self.b._step()
        self.assertEqual(self.b.status().switch, "unpaired")
        self.assertEqual(self.stub.created, [])

        self.b.pair()  # daemon thread: status flips at once
        self.assertEqual(self.b.status().switch, "pairing")
        self.b._do_pair()
        self.assertEqual(self.stub.created, [None])  # no reconnect address = discoverable
        self.b._step()
        self.assertEqual(self.b.status().switch, "pairing")

        self.ctrl()["state"] = "connected"
        self.stub.addresses = [self.SWITCH]
        self.b._step()
        self.assertEqual(self.b.status(), ("connected", True, None))

    def test_pairing_times_out(self):
        self.b._init_nxbt()
        self.b._do_pair()
        self.advance(nxbt_backend.PAIRING_TIMEOUT_S + 1)
        self.b._step()
        self.assertEqual(self.stub.removed, [0])
        self.b._step()
        self.assertEqual(self.b.status().switch, "unpaired")

    def test_answers_the_pairing_instead_of_the_desktop(self):
        calls, buses = [], []

        def system_bus(private=False):
            self.assertTrue(private)  # closing it must not cut off NXBT's shared one
            buses.append(mock.Mock())
            return buses[-1]

        manager = types.SimpleNamespace(
            RegisterAgent=lambda *a: calls.append(("register",) + a + (list(self.stub.created),)),
            RequestDefaultAgent=lambda *a: calls.append(("default",) + a))
        dbus = types.SimpleNamespace(SystemBus=system_bus, Interface=lambda obj, name: manager)
        with mock.patch.dict(sys.modules, {"dbus": dbus}):
            self.b._init_nxbt()
            self.assertEqual(calls, [])  # nothing changes on the Pi until someone presses Pair
            self.b._do_pair()
            path = nxbt_backend.AGENT_PATH
            # before the Pi can be found
            self.assertEqual(calls, [("register", path, "NoInputNoOutput", []), ("default", path)])
            self.ctrl()["state"] = "crashed"
            self.b._do_pair()
            self.assertEqual(len(buses), 2)
            buses[0].close.assert_called_once_with()
            self.b._shutdown()
            buses[1].close.assert_called_once_with()

    def test_pairs_even_if_it_cannot_become_the_agent(self):
        def refused(private=False):
            raise RuntimeError("no bus")

        with mock.patch.dict(sys.modules, {"dbus": types.SimpleNamespace(SystemBus=refused)}):
            self.b._init_nxbt()
            self.b._do_pair()
        self.assertEqual(self.stub.created, [None])

    def test_pressing_pair_again_keeps_the_pairing_going(self):
        self.b._init_nxbt()
        self.b._do_pair()
        for state in ("connecting", "initializing"):  # waiting for the Switch, then talking to it
            self.ctrl()["state"] = state
            self.b._do_pair()
        self.assertEqual((self.stub.created, self.stub.removed), ([None], []))

        # each press gives it the full time again
        self.advance(nxbt_backend.PAIRING_TIMEOUT_S - 1)
        self.b._do_pair()
        self.advance(nxbt_backend.PAIRING_TIMEOUT_S - 1)
        self.b._step()
        self.assertEqual(self.stub.removed, [])
        self.assertEqual(self.b.status().switch, "pairing")

        # a press just as the Switch joins doesn't throw it off either
        self.ctrl()["state"] = "connected"
        self.b._do_pair()
        self.b._step()
        self.assertEqual(self.b.status().switch, "connected")
        self.assertEqual(self.stub.created, [None])

    def test_pair_after_a_crash_starts_over(self):
        self.b._init_nxbt()
        self.b._do_pair()
        self.ctrl()["state"] = "crashed"
        self.b._do_pair()
        self.assertEqual((self.stub.created, self.stub.removed), ([None, None], [0]))

    def test_starts_nxbt_again_when_its_worker_dies(self):
        dead, fresh = self.stub, StubNxbt()
        dead._on_exit = lambda: None
        dead.controllers = mock.Mock(**{"is_alive.return_value": True})
        dead.resource_manager = mock.Mock()
        made = [dead, fresh]
        sys.modules["nxbt"].Nxbt = lambda: made.pop(0)
        with mock.patch.object(nxbt_backend, "POLL_S", 0.01):
            self.b.start()
            self.addCleanup(self.b.close)
            self.b.pair()
            self._wait(lambda: dead.created)
            dead.controllers.is_alive.return_value = False
            self._wait(lambda: self.b.nx is fresh)
            dead.resource_manager.shutdown.assert_called_once_with()
            self.b.pair()
            self._wait(lambda: fresh.created)
        self.assertEqual(self.b.status().switch, "pairing")

    def _wait(self, done):
        for _ in range(500):
            if done():
                return
            threading.Event().wait(0.01)
        self.fail("timed out")

    def test_reconnects_to_remembered_switch(self):
        self.stub.addresses = [self.SWITCH]
        self.b._init_nxbt()
        self.b._step()
        self.assertEqual(self.stub.created, [[self.SWITCH]])
        self.b._step()
        self.assertEqual(self.b.status(), ("connecting", True, None))
        self.ctrl()["state"] = "connected"
        self.b._step()
        self.assertEqual(self.b.status().switch, "connected")

    def test_retries_when_reconnect_falls_back_to_listening(self):
        self.stub.addresses = [self.SWITCH]
        self.b._init_nxbt()
        self.b._step()
        self.ctrl()["state"] = "connecting"  # NXBT: reconnect failed, now listening
        self.b._step()
        self.assertEqual(self.b.status().switch, "connecting")
        self.advance(nxbt_backend.RECONNECT_AFTER_S[0] + 0.1)
        self.b._step()  # gives up on this controller
        self.assertEqual(self.stub.removed, [0])
        self.b._step()  # and makes a new one
        self.assertEqual(self.stub.created, [[self.SWITCH], [self.SWITCH]])

    def test_crash_reports_error_and_backs_off(self):
        self.stub.addresses = [self.SWITCH]
        self.b._init_nxbt()
        self.b._step()
        self.ctrl()["state"] = "crashed"
        self.ctrl()["errors"] = ("Traceback (most recent call last):\n"
                                 "dbus.exceptions.DBusException: org.bluez.Error.NotReady")
        self.b._step()
        st = self.b.status()
        self.assertEqual(st.switch, "error")
        self.assertIn("Bluetooth is off", st.error)
        self.b._step()
        self.assertEqual(len(self.stub.created), 1)  # backing off
        self.advance(nxbt_backend.CRASH_BACKOFF_S[0] + 0.1)
        self.b._step()
        self.assertEqual(len(self.stub.created), 2)
        self.b._step()
        self.assertEqual(self.b.status().switch, "connecting")

    def test_forget(self):
        self.stub.addresses = [self.SWITCH]
        self.b._init_nxbt()
        self.b._step()
        self.ctrl()["state"] = "connected"
        self.b._step()
        self.b.forget()
        self.assertEqual(self.b.status(), ("unpaired", False, None))
        self.b._do_forget()
        self.assertEqual(self.removed_paths, ["/org/bluez/hci0/dev_98_B6_E9_00_00_01"])
        self.assertEqual(self.stub.removed, [0])
        self.b._step()
        self.assertEqual(self.b.status(), ("unpaired", False, None))
        self.assertEqual(len(self.stub.created), 1)

    def test_input_written_and_reapplied_to_new_controller(self):
        self.stub.addresses = [self.SWITCH]
        self.b._init_nxbt()
        held = PadInput(P.button("A", "MINUS"), 50, 0, 0, -100)
        self.b.set_input(held)  # no controller yet: remembered only
        self.b._step()
        di = self.ctrl()["direct_input"]
        self.assertTrue(di["A"] and di["MINUS"] and not di["PLUS"])
        self.assertEqual(di["L_STICK"]["X_VALUE"], 50)
        self.assertEqual(di["R_STICK"]["Y_VALUE"], -100)
        self.b.set_input(NEUTRAL)
        self.assertEqual(self.ctrl()["direct_input"], NXBT_IDLE_PACKET)

    def test_swapped_nxbt_build_is_compensated(self):
        with mock.patch.dict(sys.modules, install_stub_modules(self.stub, True, [])):
            self.stub.addresses = [self.SWITCH]
            self.b._init_nxbt()
            self.b._step()
            self.b.set_input(PadInput(P.button("MINUS"), 0, 0, 0, 0))
            di = self.ctrl()["direct_input"]
            self.assertTrue(di["PLUS"])  # this build sends "PLUS" as the Minus bit
            self.assertFalse(di["MINUS"])

    def test_not_root(self):
        if not hasattr(os, "geteuid"):
            self.skipTest("no geteuid")
        with mock.patch.object(nxbt_backend.os, "geteuid", lambda: 1000):
            with self.assertRaises(PermissionError):
                self.b._init_nxbt()

    def test_thread_lifecycle(self):
        self.stub.addresses = [self.SWITCH]
        self.b.start()
        self.b.close()
        self.assertFalse(self.b._thread.is_alive())


if __name__ == "__main__":
    unittest.main()
