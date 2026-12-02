#!/usr/bin/env bash
# Build the self-contained installer: pad/dist/pad.sh
#
#   bash pad/build.sh [output-path]
#
# Takes pad/install.sh and embeds the farplay_pad package in it (a
# reproducible tar.gz, base64 in a heredoc), so the one file served at
# https://faarisaahmed.github.io/farplay/pad.sh is all a Pi needs. Also writes
# pad/dist/farplay_pad.tar.gz alongside it.

set -euo pipefail

here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
out=${1:-$here/dist/pad.sh}

python3 - "$here" "$out" <<'PY'
import base64, gzip, io, os, sys, tarfile

here, out = sys.argv[1], sys.argv[2]
pkg = os.path.join(here, "farplay_pad")

# Reproducible tar: sorted, fixed mtime/owner/modes, no __pycache__.
buf = io.BytesIO()
with tarfile.open(fileobj=buf, mode="w", format=tarfile.USTAR_FORMAT) as tar:
    def add(path, arc):
        info = tar.gettarinfo(path, arc)
        info.mtime = 0
        info.uid = info.gid = 0
        info.uname = info.gname = "root"
        if info.isdir():
            info.mode = 0o755
            tar.addfile(info)
        else:
            info.mode = 0o644
            with open(path, "rb") as f:
                tar.addfile(info, f)
    add(pkg, "farplay_pad")
    for name in sorted(os.listdir(pkg)):
        if name.endswith(".py"):
            add(os.path.join(pkg, name), "farplay_pad/" + name)
gz = io.BytesIO()
with gzip.GzipFile(fileobj=gz, mode="wb", mtime=0, filename="") as f:
    f.write(buf.getvalue())
tgz = gz.getvalue()

b64 = base64.encodebytes(tgz).decode("ascii").rstrip("\n")  # 76-column lines

with open(os.path.join(here, "install.sh")) as f:
    script = f.read()
marker = "\n@@FARPLAY_PAD_PAYLOAD@@\n"
flag = "\nPAYLOAD_EMBEDDED=0 # build.sh sets this to 1\n"
if script.count(marker) != 1 or script.count(flag) != 1:
    sys.exit("build.sh: install.sh is missing its payload marker or flag line")
script = script.replace(marker, "\n" + b64 + "\n").replace(flag, "\nPAYLOAD_EMBEDDED=1\n")

os.makedirs(os.path.dirname(os.path.abspath(out)), exist_ok=True)
with open(out, "w") as f:
    f.write(script)
os.chmod(out, 0o755)
with open(os.path.join(os.path.dirname(os.path.abspath(out)), "farplay_pad.tar.gz"), "wb") as f:
    f.write(tgz)
print("wrote %s (%d bytes, package %d bytes)" % (out, len(script), len(tgz)))
PY

bash -n "$out"
