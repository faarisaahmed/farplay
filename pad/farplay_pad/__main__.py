"""python3 -m farplay_pad [--key-file PATH] [--port N] [--fake] [--selftest]"""

import argparse
import glob
import logging
import os
import shutil
import signal
import sys

from . import __version__
from . import protocol as P

DEFAULT_KEY_FILE = "/etc/farplay-pad/key"

log = logging.getLogger("farplay_pad")

# protocol self-check: the `state` vector from test/vectors.json
# (key = bytes 0x00..0x1f, time = 1764547200000, A|ZR|DPAD_LEFT, 32767, -32767, 0, 1234, 0)
_VECTOR_STATE_HEX = (
    "465041440103630dcd290000019ad7358400"  # header
    "000100817fff8001000004d200"  # body
    "8e413f67200c0f5df65430bdfe601f11"  # tag
)


def load_key(path):
    try:
        with open(path, "r", encoding="ascii") as f:
            text = f.read()
    except OSError as e:
        raise ValueError("cannot read pad key %s: %s" % (path, e.strerror or e))
    except UnicodeDecodeError:
        raise ValueError("pad key %s is not text" % path)
    try:
        return P.decode_key(text)
    except ValueError as e:
        raise ValueError("pad key %s: %s" % (path, e))


def setup_logging(verbose):
    fmt = "%(levelname)s %(message)s"
    if sys.stdout.isatty():  # journald adds its own timestamps
        fmt = "%(asctime)s " + fmt
    logging.basicConfig(stream=sys.stdout, level=logging.DEBUG if verbose else logging.INFO,
                        format=fmt)


def selftest(key_file):
    results = []

    def check(name, ok, detail="", level="FAIL"):
        results.append((ok, level))
        print("%-5s %s%s" % ("ok" if ok else level, name, (": " + detail) if detail else ""))

    py_ok = sys.version_info >= (3, 9)
    check("python %d.%d" % sys.version_info[:2], py_ok, "" if py_ok else "needs 3.9 or newer")

    key = bytes(range(32))
    try:
        built = P.build(key, P.STATE, 1764547200000,
                        P.pack_state(P.button("A", "ZR", "DPAD_LEFT"), 32767, -32767, 0, 1234, 0))
        parsed = P.parse(key, built)
        ok = built.hex() == _VECTOR_STATE_HEX and parsed.time == 1764547200000
        check("protocol test vector", ok, "" if ok else "bytes differ from test/vectors.json")
    except Exception as e:
        check("protocol test vector", False, str(e))

    try:
        k = load_key(key_file)
        check("pad key %s" % key_file, True, "key id " + P.key_id(k).hex())
    except ValueError as e:
        check("pad key", False, str(e))

    try:
        import dbus  # noqa: F401
        check("python dbus bindings", True)
    except Exception as e:
        check("python dbus bindings", False, "%s (apt install python3-dbus)" % e)

    try:
        import nxbt  # noqa: F401
        try:
            from importlib.metadata import version
            v = version("nxbt")
        except Exception:
            v = "?"
        check("nxbt", True, "version " + v)
        try:
            from .backend import NXBT_IDLE_PACKET
            from .nxbt_backend import detect_plus_minus_swap
            swap = detect_plus_minus_swap(NXBT_IDLE_PACKET)
            check("nxbt PLUS/MINUS mapping", True, "swapped, compensating" if swap else "standard")
        except Exception as e:
            check("nxbt PLUS/MINUS mapping", False, str(e), level="warn")
    except Exception as e:
        check("nxbt", False, str(e))

    # The capture card service. The controller works without it, so nothing here fails the install.
    try:
        from . import cardserver  # noqa: F401
        check("capture card service", True)
    except Exception as e:
        check("capture card service", False, "%s (apt install python3-cryptography)" % e, level="warn")
    arecord = shutil.which("arecord")
    check("arecord", bool(arecord), arecord or "missing, so no sound (apt install alsa-utils)", level="warn")
    from .cards import best_card
    card = best_card()
    check("capture card on this Pi", True, card.name if card else "none (fine if it's plugged into the Mac)")

    is_root = hasattr(os, "geteuid") and os.geteuid() == 0
    check("running as root", is_root, "the service runs as root; this check only matters there",
          level="warn")
    adapters = sorted(os.path.basename(p) for p in glob.glob("/sys/class/bluetooth/hci*"))
    check("bluetooth adapter", bool(adapters), ", ".join(adapters) or "none found", level="warn")
    for tool in ("hciconfig", "bluetoothctl"):
        path = shutil.which(tool)
        check(tool, bool(path), path or "missing (apt install bluez)", level="warn")

    failed = [r for r in results if not r[0] and r[1] == "FAIL"]
    print("selftest: %s" % ("FAILED" if failed else "passed"))
    return 1 if failed else 0


def main(argv=None):
    ap = argparse.ArgumentParser(prog="farplay_pad", description="Farplay Pad daemon")
    ap.add_argument("--key-file", default=os.environ.get("FARPLAY_PAD_KEY_FILE", DEFAULT_KEY_FILE),
                    help="pad key file (env FARPLAY_PAD_KEY_FILE; default %(default)s)")
    ap.add_argument("--bind", default=os.environ.get("FARPLAY_PAD_BIND", "0.0.0.0"))
    ap.add_argument("--port", type=int, default=int(os.environ.get("FARPLAY_PAD_PORT", P.PORT)))
    ap.add_argument("--fake", action="store_true",
                    help="no Bluetooth: log inputs instead (for trying the protocol on any computer)")
    ap.add_argument("--selftest", action="store_true", help="check this install and exit")
    ap.add_argument("--verbose", action="store_true")
    ap.add_argument("--version", action="version", version="farplay-pad " + __version__)
    args = ap.parse_args(argv)

    if args.selftest:
        return selftest(args.key_file)

    setup_logging(args.verbose)
    try:
        key = load_key(args.key_file)
    except ValueError as e:
        log.error("%s", e)
        return 2

    if args.fake:
        from .backend import FakeBackend

        backend = FakeBackend()
        backend.set_status("connected", True)
        _orig = backend.set_input

        def logged(inp):
            log.info("input %s", inp)
            _orig(inp)

        backend.set_input = logged
    else:
        from .nxbt_backend import NxbtBackend

        backend = NxbtBackend()

    from .daemon import PadDaemon

    try:
        daemon = PadDaemon(key, backend, bind=(args.bind, args.port))
    except OSError as e:
        log.error("cannot listen on %s:%d: %s", args.bind, args.port, e)
        return 1

    def on_signal(signum, frame):
        log.info("stopping (signal %d)", signum)
        daemon.stop()

    signal.signal(signal.SIGTERM, on_signal)
    signal.signal(signal.SIGINT, on_signal)

    backend.start()
    try:
        daemon.serve_forever()
    finally:
        daemon.close()
        backend.close()
    return 0


if __name__ == "__main__":
    sys.exit(main())
