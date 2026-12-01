import json
import os
import sys
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.dirname(HERE))

from farplay_pad import protocol as P  # noqa: E402

KEY = bytes(range(32))
TIME = 1764547200000


def load_vectors():
    with open(os.path.join(HERE, "vectors.json")) as f:
        return json.load(f)


class KeyTests(unittest.TestCase):
    def test_round_trip(self):
        text = P.encode_key(KEY)
        self.assertEqual(text, "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8")
        self.assertEqual(len(text), 43)
        self.assertEqual(P.decode_key(text + "\n"), KEY)

    def test_rejects_bad_keys(self):
        for bad in ["", "short", "A" * 44, "A" * 42 + "+", "A" * 42 + "=",
                    # non-canonical: last char carries bits beyond 256
                    P.encode_key(KEY)[:-1] + "9"]:
            with self.assertRaises(ValueError, msg=bad):
                P.decode_key(bad)

    def test_key_id(self):
        self.assertEqual(P.key_id(KEY).hex(), "630dcd29")


class DatagramTests(unittest.TestCase):
    def test_round_trip_all_types(self):
        bodies = {P.FIND: b"", P.STATUS: b'{"v":1}', P.STATE: P.pack_state(5, 1, -2, 3, -4, 1),
                  P.COMMAND: b'{"c":"pair"}'}
        for t, body in bodies.items():
            dg = P.build(KEY, t, TIME, body)
            self.assertEqual(dg[:4], b"FPAD")
            self.assertEqual(dg[4], 1)
            self.assertEqual(dg[5], t)
            self.assertEqual(len(dg), 18 + len(body) + 16)
            parsed = P.parse(KEY, dg)
            self.assertEqual((parsed.type, parsed.time, parsed.body), (t, TIME, body))

    def assertRejected(self, data, reason, key=KEY):
        with self.assertRaises(P.ProtocolError) as cm:
            P.parse(key, data)
        self.assertEqual(cm.exception.reason, reason)

    def test_bad_tag(self):
        dg = bytearray(P.build(KEY, P.FIND, TIME))
        dg[-1] ^= 0x80
        self.assertRejected(bytes(dg), "tag")

    def test_modified_time_breaks_tag(self):
        dg = bytearray(P.build(KEY, P.FIND, TIME))
        dg[17] ^= 0x01
        self.assertRejected(bytes(dg), "tag")

    def test_wrong_key_id(self):
        other = bytes(range(1, 33))
        self.assertRejected(P.build(other, P.FIND, TIME), "keyid")

    def test_right_key_id_wrong_key(self):
        # keyId of our key, but tagged with another key: caught by the tag.
        other = bytes(range(1, 33))
        dg = P.build(other, P.FIND, TIME, kid=P.key_id(KEY))
        self.assertRejected(dg, "tag")

    def test_lengths(self):
        self.assertRejected(b"", "short")
        self.assertRejected(P.build(KEY, P.FIND, TIME)[:-1], "short")
        self.assertRejected(P.build(KEY, P.FIND, TIME, b"x"), "length")
        self.assertRejected(P.build(KEY, P.STATE, TIME, b"\0" * 12), "length")
        self.assertRejected(P.build(KEY, P.STATE, TIME, b"\0" * 14), "length")
        self.assertRejected(P.build(KEY, P.COMMAND, TIME, b"x" * 1001), "length")
        P.parse(KEY, P.build(KEY, P.COMMAND, TIME, b"x" * 1000))

    def test_magic_version_type(self):
        dg = P.build(KEY, P.FIND, TIME)
        self.assertRejected(b"XPAD" + dg[4:], "magic")
        self.assertRejected(dg[:4] + b"\x02" + dg[5:], "version")
        self.assertRejected(P.build(KEY, 9, TIME), "type")


class FreshnessTests(unittest.TestCase):
    def test_window(self):
        g = P.ReplayGuard()
        self.assertIsNone(g.check(P.STATE, TIME, TIME + 5000))
        self.assertEqual(g.check(P.STATE, TIME + 1, TIME + 5002), "stale")
        g = P.ReplayGuard()
        self.assertIsNone(g.check(P.STATE, TIME + 5000, TIME))
        self.assertEqual(g.check(P.STATE, TIME + 5002, TIME + 1), "stale")

    def test_strictly_increasing_per_family(self):
        g = P.ReplayGuard()
        self.assertIsNone(g.check(P.STATE, TIME, TIME))
        self.assertEqual(g.check(P.STATE, TIME, TIME), "replay")
        self.assertEqual(g.check(P.STATE, TIME - 1, TIME), "replay")
        self.assertIsNone(g.check(P.STATE, TIME + 1, TIME))
        # other families are independent
        self.assertIsNone(g.check(P.FIND, TIME, TIME))
        self.assertIsNone(g.check(P.COMMAND, TIME, TIME))

    def test_rejected_stale_does_not_advance(self):
        g = P.ReplayGuard()
        self.assertEqual(g.check(P.STATE, TIME + 60000, TIME), "stale")
        self.assertIsNone(g.check(P.STATE, TIME, TIME))


class StateBodyTests(unittest.TestCase):
    def test_pack_unpack(self):
        b = P.button("A", "ZR", "DPAD_LEFT")
        self.assertEqual(b, 0x10081)
        body = P.pack_state(b, 32767, -32767, 0, 1234, 1)
        self.assertEqual(len(body), 13)
        self.assertEqual(body.hex(), "000100817fff8001000004d201")
        self.assertEqual(P.unpack_state(body), P.State(b, 32767, -32767, 0, 1234, 1))

    def test_all_button_bits(self):
        self.assertEqual(sorted(P.BUTTON_BITS.values()), list(range(18)))
        self.assertEqual(P.button(*P.BUTTON_BITS), P.BUTTON_MASK)

    def test_stick_scaling(self):
        self.assertEqual(P.stick_to_nxbt(32767), 100)
        self.assertEqual(P.stick_to_nxbt(-32767), -100)
        self.assertEqual(P.stick_to_nxbt(-32768), -100)  # clamped
        self.assertEqual(P.stick_to_nxbt(0), 0)
        self.assertEqual(P.stick_to_nxbt(1234), 4)
        self.assertEqual(P.stick_to_nxbt(16384), 50)
        self.assertEqual(P.stick_to_nxbt(163), 0)
        self.assertEqual(P.stick_to_nxbt(164), 1)

    def test_json(self):
        self.assertEqual(P.decode_json(b'{"c":"pair"}'), {"c": "pair"})
        for bad in [b"\xff", b"[1]", b"nope"]:
            with self.assertRaises(P.ProtocolError):
                P.decode_json(bad)
        with self.assertRaises(ValueError):
            P.encode_json({"x": "y" * 1000})


class VectorTests(unittest.TestCase):
    """test/vectors.json is the cross-language contract."""

    def test_vectors_file_is_current(self):
        import make_vectors  # noqa: E402  (test dir is on sys.path under discover)

        with open(os.path.join(HERE, "vectors.json")) as f:
            self.assertEqual(f.read(), make_vectors.render(),
                             "vectors.json is stale: run python3 pad/test/make_vectors.py")

    def test_vectors(self):
        v = load_vectors()
        key = P.decode_key(v["keyBase64url"])
        self.assertEqual(key.hex(), v["keyHex"])
        self.assertEqual(key, KEY)
        self.assertEqual(P.key_id(key).hex(), v["keyIdHex"])
        names = [e["name"] for e in v["vectors"]]
        self.assertEqual(names, ["find", "status", "state", "command"])
        for e in v["vectors"]:
            body = bytes.fromhex(e["bodyHex"])
            dg = P.build(key, e["type"], e["time"], body)
            self.assertEqual(dg.hex(), e["datagramHex"], e["name"])
            self.assertEqual(dg.hex(), e["headerHex"] + e["bodyHex"] + e["tagHex"])
            parsed = P.parse(key, bytes.fromhex(e["datagramHex"]))
            self.assertEqual(parsed.time, v["time"])
            if "bodyText" in e:
                self.assertEqual(body.decode("utf-8"), e["bodyText"])
        state = v["vectors"][2]["state"]
        self.assertEqual(state["buttons"], P.button(*state["buttonNames"]))
        self.assertEqual(P.unpack_state(bytes.fromhex(v["vectors"][2]["bodyHex"])),
                         P.State(state["buttons"], state["lx"], state["ly"], state["rx"],
                                 state["ry"], state["flags"]))
        self.assertEqual(json.loads(v["vectors"][3]["bodyText"]), {"c": "pair"})

    def test_reject_vectors(self):
        v = load_vectors()
        for e in v["reject"]:
            with self.assertRaises(P.ProtocolError, msg=e["name"]) as cm:
                P.parse(KEY, bytes.fromhex(e["datagramHex"]))
            self.assertEqual(cm.exception.reason, e["reason"], e["name"])

    def test_selftest_constant_matches(self):
        from farplay_pad.__main__ import _VECTOR_STATE_HEX

        self.assertEqual(_VECTOR_STATE_HEX, load_vectors()["vectors"][2]["datagramHex"])


if __name__ == "__main__":
    unittest.main()
