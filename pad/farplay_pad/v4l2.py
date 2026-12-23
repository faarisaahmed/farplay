"""Reads MJPEG pictures from a capture card with V4L2, straight from Python (no ffmpeg, no compiled parts).

The structures are the kernel's (linux/videodev2.h), written with C types so their sizes come out right on both 64-bit
and 32-bit Raspberry Pi OS. The ioctl numbers contain those sizes, and the tests check them.
"""

import ctypes as C
import errno
import mmap
import os
import select
from collections import namedtuple

try:
    import fcntl
except ImportError:  # not on Linux or macOS
    fcntl = None

CAPTURE = 1       # V4L2_BUF_TYPE_VIDEO_CAPTURE
MEMORY_MMAP = 1
FIELD_NONE = 1
DISCRETE = 1
BUF_FLAG_ERROR = 0x40
BUFFERS = 4

U32 = C.c_uint32


def fourcc(s):
    return ord(s[0]) | ord(s[1]) << 8 | ord(s[2]) << 16 | ord(s[3]) << 24


MJPG = fourcc("MJPG")
JPEG = fourcc("JPEG")


class Fract(C.Structure):
    _fields_ = [("num", U32), ("den", U32)]


class FmtDesc(C.Structure):
    _fields_ = [("index", U32), ("type", U32), ("flags", U32), ("description", C.c_uint8 * 32), ("pixelformat", U32),
                ("mbus_code", U32), ("reserved", U32 * 3)]


class PixFormat(C.Structure):
    _fields_ = [(n, U32) for n in ("width", "height", "pixelformat", "field", "bytesperline", "sizeimage", "colorspace",
                                   "priv", "flags", "ycbcr_enc", "quantization", "xfer_func")]


class _FormatUnion(C.Union):
    # The kernel's union holds a pointer (v4l2_window), which decides its alignment.
    _fields_ = [("pix", PixFormat), ("raw", C.c_uint8 * 200), ("_align", C.c_void_p)]


class Format(C.Structure):
    _fields_ = [("type", U32), ("fmt", _FormatUnion)]


class CaptureParm(C.Structure):
    _fields_ = [("capability", U32), ("capturemode", U32), ("timeperframe", Fract), ("extendedmode", U32),
                ("readbuffers", U32), ("reserved", U32 * 4)]


class _ParmUnion(C.Union):
    _fields_ = [("capture", CaptureParm), ("raw", C.c_uint8 * 200)]


class StreamParm(C.Structure):
    _fields_ = [("type", U32), ("parm", _ParmUnion)]


class RequestBuffers(C.Structure):
    _fields_ = [("count", U32), ("type", U32), ("memory", U32), ("capabilities", U32), ("flags", C.c_uint8),
                ("reserved", C.c_uint8 * 3)]


class TimeVal(C.Structure):
    _fields_ = [("sec", C.c_long), ("usec", C.c_long)]


class TimeCode(C.Structure):
    _fields_ = [("type", U32), ("flags", U32), ("rest", C.c_uint8 * 8)]


class _BufferUnion(C.Union):
    _fields_ = [("offset", U32), ("userptr", C.c_ulong), ("planes", C.c_void_p), ("fd", C.c_int32)]


class Buffer(C.Structure):
    _fields_ = [("index", U32), ("type", U32), ("bytesused", U32), ("flags", U32), ("field", U32), ("timestamp", TimeVal),
                ("timecode", TimeCode), ("sequence", U32), ("memory", U32), ("m", _BufferUnion), ("length", U32),
                ("reserved2", U32), ("request_fd", C.c_int32)]


class _SizeUnion(C.Union):
    _fields_ = [("wh", U32 * 2), ("step", U32 * 6)]  # step: min/max/step width, min/max/step height


class FrameSize(C.Structure):
    _fields_ = [("index", U32), ("pixel_format", U32), ("type", U32), ("u", _SizeUnion), ("reserved", U32 * 2)]


class _IntervalUnion(C.Union):
    _fields_ = [("discrete", Fract), ("step", Fract * 3)]  # step: min, max, step


class FrameInterval(C.Structure):
    _fields_ = [("index", U32), ("pixel_format", U32), ("width", U32), ("height", U32), ("type", U32),
                ("u", _IntervalUnion), ("reserved", U32 * 2)]


def _io(direction, nr, struct):
    return direction << 30 | C.sizeof(struct) << 16 | ord("V") << 8 | nr


ENUM_FMT = _io(3, 2, FmtDesc)
S_FMT = _io(3, 5, Format)
REQBUFS = _io(3, 8, RequestBuffers)
QUERYBUF = _io(3, 9, Buffer)
QBUF = _io(3, 15, Buffer)
DQBUF = _io(3, 17, Buffer)
STREAMON = _io(1, 18, C.c_int)
STREAMOFF = _io(1, 19, C.c_int)
S_PARM = _io(3, 22, StreamParm)
ENUM_FRAMESIZES = _io(3, 74, FrameSize)
ENUM_FRAMEINTERVALS = _io(3, 75, FrameInterval)

Mode = namedtuple("Mode", "width height fps")
STANDARD_SIZES = ((1920, 1080), (1280, 720), (854, 480), (640, 360))


# ---------------------------------------------------------------- choosing a mode


def _score(m):
    # As on the Mac (CardCapture.swift): frame rate first, up to 60, then as close to 1080p as there is.
    return min(m.fps, 60.0) * 1000 - abs(m.height - 1080) * (2 if m.height < 1080 else 1)


def ladder(modes):
    """The modes to use, best first: each step down is clearly lighter on the network than the one before."""
    modes = [m for m in modes if m.fps >= 20 and m.fps <= 61 and m.height >= 360] or list(modes)
    wide = [m for m in modes if abs(m.width / m.height - 16 / 9) < 0.03]
    left = wide or modes
    steps = []
    while left:
        best = max(left, key=_score)
        steps.append(best)
        cost = best.width * best.height * best.fps
        left = [m for m in left if m.width * m.height * m.fps <= cost * 0.6]
    return steps


# ---------------------------------------------------------------- JPEG

# The standard Huffman tables (JPEG, Annex K). Some cards leave them out of every picture, as motion JPEG may, and then
# an ordinary JPEG decoder can't read it.
_DC = ((0, 1, 5, 1, 1, 1, 1, 1, 1, 0, 0, 0, 0, 0, 0, 0), (0, 3, 1, 1, 1, 1, 1, 1, 1, 1, 1, 0, 0, 0, 0, 0))
_AC_BITS = ((0, 2, 1, 3, 3, 2, 4, 3, 5, 5, 4, 4, 0, 0, 1, 0x7D), (0, 2, 1, 2, 4, 4, 3, 4, 7, 5, 4, 4, 0, 1, 2, 0x77))
_AC_VALUES = (
    "01020300041105122131410613516107227114328191a1082342b1c11552d1f02433627282090a161718191a25262728292a3435363738393a"
    "434445464748494a535455565758595a636465666768696a737475767778797a838485868788898a92939495969798999aa2a3a4a5a6a7a8a9"
    "aab2b3b4b5b6b7b8b9bac2c3c4c5c6c7c8c9cad2d3d4d5d6d7d8d9dae1e2e3e4e5e6e7e8e9eaf1f2f3f4f5f6f7f8f9fa",
    "0001020311040521310612415107617113223281081442"
    "91a1b1c109233352f0156272d10a162434e125f11718191a262728292a35363738393a434445464748494a535455565758595a636465666768"
    "696a737475767778797a82838485868788898a92939495969798999aa2a3a4a5a6a7a8a9aab2b3b4b5b6b7b8b9bac2c3c4c5c6c7c8c9cad2d3"
    "d4d5d6d7d8d9dae2e3e4e5e6e7e8e9eaf2f3f4f5f6f7f8f9fa")


def _dht():
    body = b""
    for i in (0, 1):
        body += bytes([i]) + bytes(_DC[i]) + bytes(range(12))
        body += bytes([0x10 | i]) + bytes(_AC_BITS[i]) + bytes.fromhex(_AC_VALUES[i])
    return b"\xff\xc4" + (len(body) + 2).to_bytes(2, "big") + body


DHT = _dht()


def complete_jpeg(data):
    """The picture as a JPEG any decoder reads (missing Huffman tables put in), or None if it isn't a whole one."""
    if len(data) < 100 or data[:2] != b"\xff\xd8":
        return None
    i = 2
    while i + 4 <= len(data):
        if data[i] != 0xFF:
            return None
        marker = data[i + 1]
        if marker == 0xFF:  # padding
            i += 1
            continue
        if marker == 0xC4:
            return data
        if marker == 0xDA:
            return data[:i] + DHT + data[i:]
        i += 2 + int.from_bytes(data[i + 2:i + 4], "big")
    return None


# ---------------------------------------------------------------- the device


class Camera:
    """An open V4L2 capture device."""

    def __init__(self, node):
        self.node = node
        self.fd = os.open(node, os.O_RDWR | os.O_NONBLOCK | os.O_CLOEXEC)
        self.maps = []
        self.streaming = False
        self.format = None

    def _ioctl(self, request, arg):
        while True:
            try:
                return fcntl.ioctl(self.fd, request, arg, True)
            except InterruptedError:
                continue

    def _enumerate(self, request, make):
        for i in range(256):
            item = make()
            item.index = i
            try:
                self._ioctl(request, item)
            except OSError as e:
                if e.errno in (errno.EINVAL, errno.ENOTTY):
                    return
                raise
            yield item

    def modes(self):
        """Every MJPEG size and frame rate on offer. Uncompressed pictures are too big for a home network."""
        formats = [d.pixelformat for d in self._enumerate(ENUM_FMT, lambda: FmtDesc(type=CAPTURE))]
        self.format = next((f for f in (MJPG, JPEG) if f in formats), None)
        if self.format is None:
            return []
        out = []
        for s in self._enumerate(ENUM_FRAMESIZES, lambda: FrameSize(pixel_format=self.format)):
            if s.type == DISCRETE:
                out += self._rates(s.u.wh[0], s.u.wh[1])
            else:
                lo_w, hi_w, _, lo_h, hi_h, _ = s.u.step
                for w, h in STANDARD_SIZES:
                    if lo_w <= w <= hi_w and lo_h <= h <= hi_h:
                        out += self._rates(w, h)
                break
        return out

    def _rates(self, w, h):
        out = []
        make = lambda: FrameInterval(pixel_format=self.format, width=w, height=h)  # noqa: E731
        for v in self._enumerate(ENUM_FRAMEINTERVALS, make):
            if v.type == DISCRETE:
                if v.u.discrete.num:
                    out.append(Mode(w, h, round(v.u.discrete.den / v.u.discrete.num, 2)))
            else:
                shortest, longest = v.u.step[0], v.u.step[1]
                fastest = shortest.den / shortest.num if shortest.num else 60.0
                slowest = longest.den / longest.num if longest.num else 0.0
                out += [Mode(w, h, float(f)) for f in (60, 30) if slowest <= f <= fastest + 0.5]
                break
        return out or [Mode(w, h, 30.0)]

    def start(self, mode):
        f = Format(type=CAPTURE)
        f.fmt.pix.width, f.fmt.pix.height = mode.width, mode.height
        f.fmt.pix.pixelformat, f.fmt.pix.field = self.format, FIELD_NONE
        self._ioctl(S_FMT, f)
        p = StreamParm(type=CAPTURE)
        p.parm.capture.timeperframe.num, p.parm.capture.timeperframe.den = 1000, int(round(mode.fps * 1000))
        fps = mode.fps
        try:
            self._ioctl(S_PARM, p)
            t = p.parm.capture.timeperframe
            if t.num and t.den:
                fps = round(t.den / t.num, 2)
        except OSError:
            pass  # a device with a single rate may refuse to be told it
        r = RequestBuffers(count=BUFFERS, type=CAPTURE, memory=MEMORY_MMAP)
        self._ioctl(REQBUFS, r)
        for i in range(r.count):
            b = Buffer(index=i, type=CAPTURE, memory=MEMORY_MMAP)
            self._ioctl(QUERYBUF, b)
            self.maps.append(mmap.mmap(self.fd, b.length, mmap.MAP_SHARED, mmap.PROT_READ | mmap.PROT_WRITE,
                                       offset=b.m.offset))
            self._ioctl(QBUF, b)
        self._ioctl(STREAMON, C.c_int(CAPTURE))
        self.streaming = True
        return Mode(f.fmt.pix.width, f.fmt.pix.height, fps)

    def read(self, timeout):
        """(newest whole picture or None, how many arrived). Older ones waiting in line are skipped."""
        if not select.select([self.fd], [], [], timeout)[0]:
            return None, 0
        newest, count = None, 0
        for _ in range(BUFFERS):
            b = Buffer(type=CAPTURE, memory=MEMORY_MMAP)
            try:
                self._ioctl(DQBUF, b)
            except BlockingIOError:
                break
            if not b.flags & BUF_FLAG_ERROR and b.bytesused:
                newest = self.maps[b.index][:b.bytesused]
                count += 1
            self._ioctl(QBUF, b)
        return (complete_jpeg(newest) if newest else None), count

    def stop(self):
        if self.streaming:
            self.streaming = False
            try:
                self._ioctl(STREAMOFF, C.c_int(CAPTURE))
            except OSError:
                pass  # unplugged
        for m in self.maps:
            m.close()
        self.maps = []
        try:
            self._ioctl(REQBUFS, RequestBuffers(count=0, type=CAPTURE, memory=MEMORY_MMAP))
        except OSError:
            pass

    def close(self):
        if self.fd is not None:
            self.stop()
            os.close(self.fd)
            self.fd = None
