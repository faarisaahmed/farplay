#!/bin/bash
# Every Farplay.app test, in order:
#
#   host/app/test/run.sh [--no-real] [--no-bundle] [--no-ui] [--node-cache <dir>]
#
#   1. build (release), `Farplay --selftest` and `Farplay --devices`;
#   2. the fake host against --synthetic (test pattern and tone): host restarts, IPC, capture and encoding (checked
#      with ffprobe/ffmpeg), volume, every command;
#   3. a short capture from a USB capture card, only when `Farplay --devices` lists one as a card (needs the Camera
#      permission for this terminal; everything captured is deleted at once). Without a card it is skipped, and
#      instead capture is checked to fail with capture-error (never falling back to the Mac's own camera);
#   4. a built Farplay.app: make-app.sh with the official Node.js (downloaded and checksum-checked; --node-cache keeps it
#      between runs) and the fake host as its bundled host;
#   5. the menu bar item, shown for a few seconds.
#
# Nothing here asks for a permission, uses the Mac's own camera, shows a notification, or registers a login item.
# Each run gets its own temporary FARPLAY_HOME, removed at the end.
set -uo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
PKG="$(cd "$HERE/.." && pwd)"
ROOT="$(cd "$PKG/../.." && pwd)"
REAL=1 BUNDLE=1 UI=1 NODE_CACHE=""
while [ $# -gt 0 ]; do
  case "$1" in
    --no-real) REAL=0 ;;
    --no-bundle) BUNDLE=0 ;;
    --no-ui) UI=0 ;;
    --node-cache) NODE_CACHE="${2:?--node-cache needs a folder}"; shift ;;
    *) echo "unknown option $1" >&2; exit 2 ;;
  esac
  shift
done

NODE="$(command -v node)" || { echo "run.sh: Node.js is needed to run the fake host" >&2; exit 1; }
for tool in ffprobe ffmpeg; do command -v "$tool" >/dev/null || { echo "run.sh: $tool is needed (brew install ffmpeg)" >&2; exit 1; }; done
TMP="$(mktemp -d -t farplay-app-test)"
trap 'rm -rf "$TMP"' EXIT
APP="$PKG/.build/release/Farplay"
declare -a SUMMARY=()
FAILED=0

step() { printf '\n== %s\n' "$*"; }
record() { # name status [report file]
  local verdict="PASS"
  [ "$2" = 0 ] || { verdict="FAIL (exit $2)"; FAILED=1; }
  local counts=""
  [ -n "${3:-}" ] && [ -f "$3" ] && counts=" — $(tail -n 1 "$3")"
  [ -n "${3:-}" ] && [ ! -f "$3" ] && { verdict="FAIL (no report)"; FAILED=1; }
  SUMMARY+=("$verdict $1$counts")
}
# Runs the app with the fake host in one mode. Extra arguments go to the app.
fake_host() { # mode app-binary args...
  local mode="$1" bin="$2"; shift 2
  local home="$TMP/home-$mode"
  mkdir -p "$home"
  FARPLAY_HOME="$home" FARPLAY_FAKE_MODE="$mode" FARPLAY_FAKE_REPORT="$home/report.txt" \
    "$bin" --exit-with-host "$@" >"$home/output.txt" 2>&1
  local status=$?
  if [ -f "$home/report.txt" ]; then grep -v '^PASS' "$home/report.txt" | sed 's/^/   /'; fi
  [ "$status" = 0 ] || tail -n 30 "$home/output.txt" | sed 's/^/   | /'
  cp "$home/report.txt" "$TMP/report-$mode.txt" 2>/dev/null
  return $status
}

# Some Command Line Tools installs can't build the package (xcrun can't find the macOS platform); use Xcode when it's
# there and nothing else was chosen. make-app.sh inherits this too.
if [ -z "${DEVELOPER_DIR:-}" ] && [ -d /Applications/Xcode.app/Contents/Developer ]; then
  export DEVELOPER_DIR=/Applications/Xcode.app/Contents/Developer
fi

step "build"
(cd "$PKG" && swift build -c release 2>&1 | grep -vE '^\[[0-9]+/[0-9]+\]|search path .* not found'; exit "${PIPESTATUS[0]}")
# A failed build would otherwise leave the previous binary in place and test that instead.
[ $? = 0 ] && [ -x "$APP" ] || { echo "run.sh: the build failed" >&2; exit 1; }

step "selftest"
"$APP" --selftest >"$TMP/selftest.txt" 2>&1
status=$?
grep -v '^PASS' "$TMP/selftest.txt"
record "selftest" $status
SUMMARY[${#SUMMARY[@]}-1]+=" — $(tail -n 1 "$TMP/selftest.txt")"

step "devices (--devices lists the inputs and exits)"
"$APP" --devices >"$TMP/devices.txt" 2>&1
status=$?
sed 's/^/   /' "$TMP/devices.txt"
# Each line: "video|audio", "card" or four spaces, the name, then the id in brackets.
if [ "$status" = 0 ] && ! grep -qvE '^(video|audio)  (card|    )  .+  \[.+\]$' "$TMP/devices.txt"; then
  echo "   PASS --devices exits 0, one well-formed line per input ($(wc -l <"$TMP/devices.txt" | tr -d ' ') inputs)"
else
  echo "   FAIL --devices: exit $status, or a line that isn't \"video|audio  card|    name  [id]\""; [ "$status" = 0 ] && status=1
fi
record "devices" $status

step "synthetic (fake host: restarts, IPC, capture, volume, commands)"
fake_host synthetic "$APP" --synthetic --no-ui --node "$NODE" --host "$HERE/fake-host.mjs"
record "synthetic" $? "$TMP/report-synthetic.txt"

if [ "$REAL" = 1 ]; then
  # Only a device that looks like a capture card counts: the Mac's own camera is never captured.
  if "$APP" --devices | grep -q '^video  card'; then
    step "real capture card (short; nothing kept)"
    fake_host real "$APP" --no-ui --node "$NODE" --host "$HERE/fake-host.mjs"
    record "real capture" $? "$TMP/report-real.txt"
    rm -rf "$TMP/home-real"
  else
    step "real capture card: skipped (no capture card plugged in); checking capture fails plainly instead"
    SUMMARY+=("SKIP real capture (no capture card plugged in)")
    fake_host nocard "$APP" --no-ui --node "$NODE" --host "$HERE/fake-host.mjs"
    record "no capture card" $? "$TMP/report-nocard.txt"
  fi
fi

if [ "$BUNDLE" = 1 ]; then
  step "Farplay.app (official Node.js inside, fake host as the bundled host)"
  CACHE="${NODE_CACHE:-$TMP/node}"
  if OFFICIAL="$("$HERE/fetch-node.sh" "$CACHE")"; then
    mkdir -p "$TMP/host-bundle"
    cp "$HERE/fake-host.mjs" "$TMP/host-bundle/farplay-host.mjs"
    if "$ROOT/host/scripts/make-app.sh" --skip-build --host-bundle "$TMP/host-bundle" --node "$OFFICIAL" --out "$TMP/build" >"$TMP/make-app.txt" 2>&1; then
      sed 's/^/   /' "$TMP/make-app.txt" | grep -v 'valid on disk\|satisfies its'
      fake_host bundle "$TMP/build/Farplay.app/Contents/MacOS/Farplay" --synthetic --no-ui
      status=$?
      # `uninstall` in a test run must leave the app where it is, still intact.
      if [ ! -d "$TMP/build/Farplay.app" ] || ! codesign --verify --deep --strict "$TMP/build/Farplay.app" 2>/dev/null; then
        echo "   FAIL Farplay.app is gone or broken after uninstall in a test run"; status=1
      else
        echo "   PASS Farplay.app still there and intact after uninstall in a test run"
      fi
      # Hardened runtime without these two: macOS refuses the capture card's picture and sound and never asks.
      ent="$(codesign -d --entitlements - --xml "$TMP/build/Farplay.app" 2>/dev/null)"
      if grep -q 'com.apple.security.device.camera' <<<"$ent" && grep -q 'com.apple.security.device.audio-input' <<<"$ent"; then
        echo "   PASS Farplay.app is signed with the camera and microphone entitlements"
      else
        echo "   FAIL Farplay.app is missing the camera or microphone entitlement: Allow in Setup would do nothing"; status=1
      fi
      record "bundle" $status "$TMP/report-bundle.txt"
    else
      cat "$TMP/make-app.txt"; record "bundle (make-app.sh failed)" 1
    fi
  else
    record "bundle (couldn't fetch Node.js)" 1
  fi
fi

if [ "$UI" = 1 ]; then
  step "menu bar item (appears for a few seconds)"
  fake_host ui "$APP" --synthetic --node "$NODE" --host "$HERE/fake-host.mjs"
  record "menu bar" $? "$TMP/report-ui.txt"
fi

step "summary"
printf '%s\n' "${SUMMARY[@]}"
exit $FAILED
