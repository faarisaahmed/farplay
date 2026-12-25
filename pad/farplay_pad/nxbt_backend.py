"""Real backend: an emulated Pro Controller via NXBT (https://github.com/Brikwerk/nxbt).

NXBT API used (checked against nxbt 0.1.4 on PyPI and GitHub master):

    nx = nxbt.Nxbt()                      # restarts bluetoothd without plugins; needs root
    nx.get_available_adapters()           # ["/org/bluez/hci0", ...]
    nx.get_switch_addresses()             # MACs of devices with alias "Nintendo Switch"
    i = nx.create_controller(nxbt.PRO_CONTROLLER, reconnect_address=addrs or None)
                                          # blocks until state is connecting/reconnecting/crashed
    nx.state[i]["state"]                  # initializing|connecting|reconnecting|connected|crashed
    nx.state[i]["errors"]                 # traceback text when crashed
    nx.create_input_packet()              # direct-input dict template
    nx.set_controller_input(i, packet)    # == nx.state[i]["direct_input"] = packet
    nx.remove_controller(i)
    nxbt.bluez.find_devices_by_alias("Nintendo Switch", return_path=True)
    nxbt.bluez.BlueZ(adapter_path).remove_device(device_path)

NXBT's controller process re-reads state["direct_input"] on every ~132 Hz
cycle, so a packet stays held until it is replaced: we only write on change.

NXBT's own states mean, for us:
    "connecting"   = listening for a Switch (discoverable). In pairing mode
                     that is "pairing"; otherwise NXBT fell back to it because
                     the reconnect failed (Switch asleep/off), so we retry the
                     reconnect every so often.
    "reconnecting" = actively connecting to a remembered Switch.

Everything slow (D-Bus, creating controllers) happens on this backend's own
thread; set_input() is a single IPC write.
"""

import atexit
import logging
import os
import queue
import threading
import time

from .backend import NEUTRAL, Backend, BackendStatus, copy_packet, to_nxbt_packet

log = logging.getLogger("farplay_pad")

AGENT_PATH = "/farplay/pad/agent"
SWITCH_ALIAS = "Nintendo Switch"  # what NXBT's get_switch_addresses() matches

POLL_S = 0.25
PAIRING_TIMEOUT_S = 180  # NXBT sets the adapter's discoverable timeout to 180 s
RECONNECT_AFTER_S = (10, 20, 30, 60)  # listen this long, then retry a reconnect
CRASH_BACKOFF_S = (2, 5, 10, 30, 60)
INIT_RETRY_S = 10
PAIRED_REFRESH_S = 5
SETTLE_S = 1.0  # give a terminated controller process time to release its sockets


def short_error(text):
    """Turn an exception/traceback into a short, human message for status JSON."""
    text = (text or "").strip()
    lines = [ln.strip() for ln in text.splitlines() if ln.strip()]
    last = lines[-1] if lines else "unknown error"
    low = text.lower()
    if "notready" in low or "rfkill" in low or "not ready" in low or "powered" in low:
        return "Bluetooth is off (try: sudo rfkill unblock bluetooth)"
    if "permission" in low or "not permitted" in low:
        return "Farplay Pad needs to run as root"
    if "no adapters available" in low or "unable to find a bluetooth adapter" in low:
        return "No Bluetooth adapter found"
    if "address already in use" in low:
        return "Bluetooth is busy (is another NXBT program running?)"
    return last[:160]


def detect_plus_minus_swap(template):
    """True if this NXBT build maps direct-input PLUS to the Switch's Minus bit.

    The 0.1.4 release maps them correctly; GitHub master swapped them (and
    swapped its web app to match). We ask NXBT's own InputParser which bit it
    sets, so either version works.
    """
    try:
        from nxbt.controller.input import InputParser
    except Exception:
        return False

    class _Capture:
        shared = None

        def set_button_inputs(self, upper, shared, lower):
            self.shared = shared

        def set_left_stick_inputs(self, value):
            pass

        def set_right_stick_inputs(self, value):
            pass

    cap = _Capture()
    packet = copy_packet(template)
    packet["MINUS"] = True
    try:
        InputParser(cap).parse_controller_input(packet)
    except Exception:
        return False
    # Pro Controller report, shared byte: 0x01 = Minus, 0x02 = Plus.
    return cap.shared == 0x02


class NxbtBackend(Backend):
    def __init__(self):
        self._lock = threading.Lock()
        self._cmds = queue.Queue()
        self._stop = threading.Event()
        self._thread = None

        # Shared with the daemon thread (under _lock).
        self._status = BackendStatus("connecting", False, None)
        self._last_input = NEUTRAL
        self._proxy = None  # nx.state[index]: NXBT's per-controller shared dict
        self._template = None
        self._swap = False

        # Worker-thread only.
        self.nxbt = None
        self.nx = None
        self.index = None
        self._paired = False
        self._paired_at = 0.0
        self._mode = "normal"  # or "pairing"
        self._pairing_until = 0.0
        self._listening_since = None
        self._retry = 0
        self._crashes = 0
        self._next_attempt = 0.0
        self._error = None
        self._input_error_logged = False
        self._agent_bus = None  # BlueZ drops our pairing agent when this connection closes

    # ------------------------------------------------------------ daemon side

    def start(self):
        self._thread = threading.Thread(target=self._run, name="nxbt", daemon=True)
        self._thread.start()

    def set_input(self, pad_input):
        with self._lock:
            self._last_input = pad_input
            proxy = self._proxy
            template = self._template
            swap = self._swap
        if proxy is None:
            return
        try:
            proxy["direct_input"] = to_nxbt_packet(pad_input, template, swap)
        except Exception as e:  # controller went away under us; the worker notices
            if not self._input_error_logged:
                log.warning("could not send input to NXBT: %s", e)
                self._input_error_logged = True

    def pair(self):
        with self._lock:
            if self._status.switch != "error" or self.nx is not None:
                self._status = BackendStatus("pairing", self._status.paired, None)
        self._cmds.put("pair")

    def forget(self):
        with self._lock:
            self._status = BackendStatus("unpaired", False, None)
        self._cmds.put("forget")

    def status(self):
        with self._lock:
            return self._status

    def close(self):
        self._stop.set()
        self._cmds.put("quit")
        if self._thread is not None:
            self._thread.join(timeout=5)

    # ------------------------------------------------------------ worker

    def _set_status(self, switch, error=None):
        with self._lock:
            self._status = BackendStatus(switch, self._paired, error)

    def _run(self):
        while not self._stop.is_set():
            if self.nx is not None and not self._nxbt_alive():
                log.error("NXBT stopped working; starting it again")
                self._discard_nxbt()
            if self.nx is None:
                try:
                    self._init_nxbt()
                except Exception as e:
                    msg = short_error(repr(e) if not str(e) else str(e))
                    log.error("NXBT could not start: %s", msg)
                    self._set_status("error", msg)
                    self._drain_commands(ignore=True)
                    self._stop.wait(INIT_RETRY_S)
                    continue
            try:
                cmd = self._cmds.get(timeout=POLL_S)
            except queue.Empty:
                cmd = None
            try:
                if cmd == "quit":
                    break
                if cmd == "pair":
                    self._do_pair()
                elif cmd == "forget":
                    self._do_forget()
                self._step()
            except Exception as e:
                log.exception("controller error")
                self._error = short_error(str(e))
                self._drop()
                self._backoff()
                self._set_status("error", self._error)
        self._shutdown()

    def _drain_commands(self, ignore):
        while True:
            try:
                cmd = self._cmds.get_nowait()
            except queue.Empty:
                return
            if cmd == "quit":
                self._stop.set()
            elif ignore:
                log.warning("ignoring %r: NXBT is not running", cmd)

    def _init_nxbt(self):
        if hasattr(os, "geteuid") and os.geteuid() != 0:
            raise PermissionError("Farplay Pad needs to run as root")
        import multiprocessing

        # NXBT hands D-Bus objects to child processes, which only works with
        # fork. Python 3.14 changed the Linux default to forkserver.
        try:
            multiprocessing.set_start_method("fork", force=True)
        except (RuntimeError, ValueError):
            pass
        try:
            import nxbt  # lazy: tests and --help work without it
        except ImportError as e:
            raise RuntimeError("NXBT is not installed (%s); re-run the installer" % e)
        log.info("starting NXBT (this restarts the Bluetooth service once per boot)")
        nx = nxbt.Nxbt()
        adapters = nx.get_available_adapters()
        if not adapters:
            raise RuntimeError("No Bluetooth adapter found")
        template = nx.create_input_packet()
        swap = detect_plus_minus_swap(template)
        if swap:
            log.info("this NXBT build swaps PLUS/MINUS in direct input; compensating")
        with self._lock:
            self._template = template
            self._swap = swap
        self.nxbt = nxbt
        self.nx = nx
        log.info("NXBT ready on %s", ", ".join(str(a) for a in adapters))
        self._refresh_paired(force=True)

    def _nxbt_alive(self):
        """Is NXBT's worker process still there? Without it no controller can ever be made again."""
        worker = getattr(self.nx, "controllers", None)
        return worker is None or worker.is_alive()

    def _discard_nxbt(self):
        """Let go of a dead NXBT, so that _run starts a new one."""
        nx = self.nx
        self._forget_index()
        self.nx = None
        self._mode = "normal"
        self._listening_since = None
        self._next_attempt = 0.0
        self._error = None
        # NXBT's exit handler would restart Bluetooth under its successor.
        atexit.unregister(getattr(nx, "_on_exit", None))
        try:
            nx.resource_manager.shutdown()
        except Exception:
            pass

    def _refresh_paired(self, force=False):
        now = time.monotonic()
        if not force and now - self._paired_at < PAIRED_REFRESH_S:
            return
        self._paired_at = now
        try:
            addrs = list(self.nx.get_switch_addresses())
        except Exception as e:
            log.warning("could not list remembered Switches: %s", e)
            return
        paired = bool(addrs)
        if paired != self._paired:
            log.info("remembered Switch: %s", ", ".join(addrs) if addrs else "none")
        self._paired = paired

    def _controller_state(self):
        if self.index is None:
            return None, None
        try:
            info = self.nx.state[self.index]
            return info["state"], info["errors"]
        except Exception:
            # Our controller vanished from NXBT's table.
            self._forget_index()
            return None, None

    def _step(self):
        now = time.monotonic()
        self._refresh_paired()
        st, errors = self._controller_state()

        if st == "connected":
            if self._mode == "pairing":
                log.info("paired with the Switch")
                self._mode = "normal"
                self._refresh_paired(force=True)
            if self._status.switch != "connected":
                log.info("connected to the Switch")
            self._listening_since = None
            self._retry = 0
            self._crashes = 0
            self._error = None
            self._set_status("connected")

        elif st == "crashed":
            self._error = short_error(errors if isinstance(errors, str) else str(errors))
            log.error("controller crashed: %s", self._error)
            if errors:
                log.info("NXBT traceback:\n%s", errors)
            self._drop()
            self._mode = "normal"
            self._backoff()
            self._set_status("error", self._error)

        elif st in ("initializing", "reconnecting"):
            self._error = None
            self._set_status("pairing" if self._mode == "pairing" else "connecting")

        elif st == "connecting":  # listening / discoverable
            self._error = None
            if self._mode == "pairing":
                self._set_status("pairing")
                if now >= self._pairing_until:
                    log.info("pairing timed out (no Switch on Change Grip/Order)")
                    self._mode = "normal"
                    self._drop()
            else:
                if self._listening_since is None:
                    self._listening_since = now
                self._set_status("connecting" if self._paired else "unpaired")
                wait = RECONNECT_AFTER_S[min(self._retry, len(RECONNECT_AFTER_S) - 1)]
                if self._paired and now - self._listening_since >= wait:
                    log.info("Switch not reachable (asleep or off?); retrying")
                    self._retry += 1
                    self._drop()

        else:  # no controller
            if self._mode == "pairing":
                self._mode = "normal"
            if self._paired and now >= self._next_attempt:
                self._create(reconnect=True)
            elif self._error:
                self._set_status("error", self._error)
            else:
                self._set_status("connecting" if self._paired else "unpaired")

    def _backoff(self):
        delay = CRASH_BACKOFF_S[min(self._crashes, len(CRASH_BACKOFF_S) - 1)]
        self._crashes += 1
        self._next_attempt = time.monotonic() + delay

    def _create(self, reconnect):
        addrs = None
        if reconnect:
            addrs = list(self.nx.get_switch_addresses())
            if not addrs:
                self._paired = False
                return
            log.info("reconnecting to %s", ", ".join(addrs))
        else:
            log.info("pairing: waiting for a Switch on Controllers > Change Grip/Order")
        index = self.nx.create_controller(self.nxbt.PRO_CONTROLLER, reconnect_address=addrs)
        self.index = index
        self._listening_since = None
        proxy = self.nx.state[index]
        with self._lock:
            self._proxy = proxy
            current = self._last_input
            template, swap = self._template, self._swap
        self._input_error_logged = False
        if current != NEUTRAL:
            proxy["direct_input"] = to_nxbt_packet(current, template, swap)

    def _forget_index(self):
        with self._lock:
            self._proxy = None
        self.index = None

    def _drop(self):
        """Remove our controller (if any) and wait a moment before the next one."""
        index = self.index
        if index is None:
            return
        proxy = self._proxy
        self._forget_index()
        try:
            if proxy is not None:
                proxy["direct_input"] = copy_packet(self._template)
        except Exception:
            pass
        try:
            self.nx.remove_controller(index)
        except Exception as e:
            log.debug("remove_controller(%s): %s", index, e)
        self._next_attempt = max(self._next_attempt, time.monotonic() + SETTLE_S)
        time.sleep(SETTLE_S)

    def _claim_pairing(self):
        """Become the one BlueZ asks about new pairings.

        On Raspberry Pi OS with a desktop, the panel's Bluetooth menu has that job, and asks "pair with this device?"
        on a screen nobody may be looking at; the Switch gives up after a few seconds. An agent that can neither show
        nor ask anything ("NoInputNoOutput") makes the kernel accept a Switch's pairing by itself, so ours never gets
        called and only has to be registered. Done for every pairing: a restart of bluetoothd forgets it.
        """
        self._release_pairing()
        try:
            import dbus

            bus = self._agent_bus = dbus.SystemBus(private=True)
            manager = dbus.Interface(bus.get_object("org.bluez", "/org/bluez"), "org.bluez.AgentManager1")
            manager.RegisterAgent(AGENT_PATH, "NoInputNoOutput")
            manager.RequestDefaultAgent(AGENT_PATH)
        except Exception as e:
            log.warning("could not take over Bluetooth pairing (the Pi's desktop may ask about it instead): %s", e)
            self._release_pairing()

    def _release_pairing(self):
        bus, self._agent_bus = self._agent_bus, None
        if bus is not None:
            try:
                bus.close()
            except Exception:
                pass

    def _do_pair(self):
        # Pressing Pair again must not throw away a pairing the Switch may be halfway through: just wait longer.
        if self._mode == "pairing":
            state = self._controller_state()[0]
            if state in ("initializing", "connecting", "reconnecting", "connected"):
                log.info("pair requested again: already pairing")
                self._pairing_until = time.monotonic() + PAIRING_TIMEOUT_S
                return
        log.info("pair requested")
        self._drop()
        self._error = None
        self._crashes = 0
        self._mode = "pairing"
        self._pairing_until = time.monotonic() + PAIRING_TIMEOUT_S
        self._set_status("pairing")
        self._claim_pairing()
        self._create(reconnect=False)

    def _do_forget(self):
        log.info("forget requested")
        self._drop()
        self._mode = "normal"
        self._error = None
        from nxbt.bluez import BlueZ, find_devices_by_alias

        addrs, paths = find_devices_by_alias(SWITCH_ALIAS, return_path=True)
        for addr, path in zip(addrs, paths):
            adapter_path = str(path).rsplit("/", 1)[0]
            try:
                BlueZ(adapter_path=adapter_path).remove_device(path)
                log.info("forgot Switch %s", addr)
            except Exception as e:
                log.warning("could not forget %s: %s", addr, e)
        self._refresh_paired(force=True)
        self._set_status("unpaired" if not self._paired else "connecting")

    def _shutdown(self):
        self._release_pairing()
        if self.nx is not None and self.index is not None:
            try:
                self._drop()
            except Exception:
                pass
