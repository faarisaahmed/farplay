"""Linux only: the real V4L2 reader and the real service against a virtual capture card (v4l2loopback).

    sudo modprobe v4l2loopback video_nr=42 card_label="USB3.0 Capture" exclusive_caps=1
    ffmpeg -re -f lavfi -i testsrc2=size=1280x720:rate=60 -c:v mjpeg -pix_fmt yuvj422p -f v4l2 /dev/video42 &
    FARPLAY_CARD_VIDEO=/dev/video42 python3 pad/test/loopback_check.py

CI runs this (.github/workflows/ci.yml, "pi"). Not part of the unit tests: it needs a kernel module.
"""

import json
import os
import sys
import threading
import time

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from farplay_pad import cardlink as L, cardserver as S, v4l2 as V  # noqa: E402

KEY = bytes(range(32))


def main():
    S.logging.basicConfig(level="INFO", format="%(message)s")
    camera = V.Camera(os.environ["FARPLAY_CARD_VIDEO"])
    modes = camera.modes()
    camera.close()
    print("modes:", modes)
    assert modes, "no MJPEG modes found"

    for attempt in range(2):  # twice: the card must be let go properly the first time
        server = S.CardServer(KEY, S.find_source, bind=("127.0.0.1", 0))
        threading.Thread(target=server.serve_forever, daemon=True).start()
        link = L.connect(server.address, KEY)
        link.send_json(L.START, {"audio": False})
        kind, body = link.recv()
        assert kind == L.INFO, (kind, body)
        info = json.loads(body)
        print("info:", info)
        assert (info["width"], info["height"]) == (1280, 720)
        pictures, began = set(), time.monotonic()
        count = 0
        while time.monotonic() - began < 4:
            kind, body = link.recv()
            assert kind in (L.VIDEO, L.IDLE), (kind, body)
            if kind == L.VIDEO:
                assert body[:2] == b"\xff\xd8" and len(body) > 5000, len(body)
                pictures.add(hash(body))
                count += 1
            if count % 30 == 0:
                link.send(L.PING)
        print("%d pictures in 4 s, %d different" % (count, len(pictures)))
        assert count > 80 and len(pictures) > 60
        link.sock.close()
        for _ in range(100):
            if server.current is None:
                break
            time.sleep(0.05)
        assert server.current is None, "the session didn't end"
        server.close()
    print("ok")


if __name__ == "__main__":
    main()
