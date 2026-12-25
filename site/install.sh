#!/bin/bash
# Puts Farplay on the Mac that has the capture card plugged in:
#
#   curl -fsSL https://faarisaahmed.github.io/farplay/install.sh | bash
#
# Step by step: make sure this is a Mac on macOS 13.5 or newer and see which chip it has; look up the newest Farplay
# release on GitHub (or the one named in $FARPLAY_VERSION); download it with its SHA-256 file and refuse anything that
# doesn't match; check the code signature and bundle ID; quit a Farplay that's already open; copy the new one over the
# old (or into /Applications, or ~/Applications when /Applications isn't writable) and open it. The first time,
# Farplay then opens Setup in your browser.
#
# A download made by curl carries no quarantine flag, so Gatekeeper doesn't stop Farplay on first launch even
# though Farplay isn't notarized by Apple. Only built-in tools are used (curl, shasum, ditto, codesign, osascript),
# and nothing here needs an administrator password.
#
# Flags: --update (no output; Farplay's own updater passes it), --no-open, --dir <folder>.
set -euo pipefail

REPO="faarisaahmed/farplay"
BUNDLE_ID="io.github.faarisaahmed.farplay"
UPDATE=0
OPEN=1
DEST_DIR=""

while [ $# -gt 0 ]; do
  case "$1" in
    --update) UPDATE=1 ;;
    --no-open) OPEN=0 ;;
    --dir) DEST_DIR="${2:?--dir: say which folder}"; shift ;;
    **) echo "install.sh: no such option: $1" >&2; exit 2 ;;
  esac
  shift
done

say() { [ "$UPDATE" = 1 ] || printf '%s\n' "$*"; }
fail() { printf "Farplay wasn't installed: %s\n" "$*" >&2; exit 1; }

# 1. This Mac.
[ "$(uname -s)" = "Darwin" ] || fail "this needs to run in Terminal on a Mac (the one your capture card plugs into)."
# Apple silicon or Intel? (Asked of the hardware, not the shell: a Terminal running under Rosetta would say Intel.)
if [ "$(sysctl -n hw.optional.arm64 2>/dev/null || echo 0)" = "1" ]; then SUFFIX=""; else SUFFIX="-intel"; fi
# macOS 13.5 Ventura or later: the Node.js inside Farplay.app needs 13.5.
MACOS_VERSION="$(sw_vers -productVersion)"
MACOS_MAJOR="$(echo "$MACOS_VERSION" | cut -d. -f1)"
MACOS_MINOR="$(echo "$MACOS_VERSION" | cut -s -d. -f2)"
{ [ "$MACOS_MAJOR" -gt 13 ] || { [ "$MACOS_MAJOR" -eq 13 ] && [ "${MACOS_MINOR:-0}" -ge 5 ]; }; } 2>/dev/null ||
  fail "it can't run on macOS $MACOS_VERSION; 13.5 (Ventura) is the oldest that works. See if System Settings › General › Software Update offers you one."

# 2. Which release.
# FARPLAY_RELEASES_API lets tests point the installer at a local copy of the releases API.
API="${FARPLAY_RELEASES_API:-https://api.github.com/repos/$REPO/releases}"
if [ -n "${FARPLAY_VERSION:-}" ]; then
  RELEASE_JSON="$(curl -fsSL -H 'Accept: application/vnd.github+json' "$API/tags/v${FARPLAY_VERSION#v}")" ||
    fail "there's no Farplay release called ${FARPLAY_VERSION}."
else
  RELEASE_JSON="$(curl -fsSL -H 'Accept: application/vnd.github+json' "$API/latest")" ||
    fail "GitHub didn't answer, so the newest release is unknown. Is this Mac online? Then run the command again."
fi
# The release JSON is parsed with plain grep/sed so nothing extra is needed.
# Downloads must come over https; only a test pointing FARPLAY_RELEASES_API at a local server may use plain http.
URL_RE='https:'
[ -n "${FARPLAY_RELEASES_API:-}" ] && URL_RE='https?:'
# `|| true`: a release missing a file must reach the friendly message below, not end the script silently.
asset_url() {
  { printf '%s' "$RELEASE_JSON" | grep -o '"browser_download_url": *"[^"]*"' | sed 's/.*"\([^"]*\)"$/\1/' |
    grep -E "^${URL_RE}//[^ ]*/$1\$" | head -n 1; } || true
}
TAG="$( { printf '%s' "$RELEASE_JSON" | grep -o '"tag_name": *"[^"]*"' | head -n 1 | sed 's/.*"\([^"]*\)"$/\1/'; } || true)"
# x.y.z, or x.y.z-alpha.N (beta, rc) for a test build asked for by FARPLAY_VERSION. Spelled out so the Intel file
# (Farplay-x.y.z-intel.zip) can never pass for a test build of the other chip's.
VER_RE='[0-9]+\.[0-9]+\.[0-9]+(-(alpha|beta|rc)\.[0-9]+)?'
ZIP_URL="$(asset_url "Farplay-${VER_RE}${SUFFIX}\\.zip")"
SUM_URL="$(asset_url "Farplay-${VER_RE}${SUFFIX}\\.zip\\.sha256")"
if [ -n "$TAG" ] && [ -z "$ZIP_URL" ] && [ -n "$SUFFIX" ]; then
  fail "release ${TAG#v} has no download for Intel Macs, only for Apple silicon."
fi
[ -n "$TAG" ] && [ -n "$ZIP_URL" ] && [ -n "$SUM_URL" ] || fail "that release is missing its app download or its checksum file."
say "Downloading Farplay ${TAG#v}…"

# 3. Download and check.
WORK="$(mktemp -d -t farplay-install)"
trap 'rm -rf "$WORK"' EXIT
curl -fL --retry 3 --progress-bar -o "$WORK/Farplay.zip" "$ZIP_URL" 2>/dev/null || curl -fsSL --retry 3 -o "$WORK/Farplay.zip" "$ZIP_URL" ||
  fail "the download stopped partway. Run the command again."
curl -fsSL --retry 3 -o "$WORK/Farplay.zip.sha256" "$SUM_URL" || fail "the checksum file didn't download."
EXPECTED="$(awk '{print $1; exit}' "$WORK/Farplay.zip.sha256")"
ACTUAL="$(shasum -a 256 "$WORK/Farplay.zip" | awk '{print $1}')"
[ -n "$EXPECTED" ] && [ "$EXPECTED" = "$ACTUAL" ] ||
  fail "the download failed its checksum test and was thrown away. Wait a few minutes, then run the command again."

# 4. Unpack and check the signature.
ditto -x -k "$WORK/Farplay.zip" "$WORK/unpacked"
NEW_APP="$WORK/unpacked/Farplay.app"
[ -d "$NEW_APP" ] || fail "there's no Farplay.app inside the download."
codesign --verify --deep --strict "$NEW_APP" 2>/dev/null || fail "the app's code signature didn't check out, so it was thrown away."
[ "$(defaults read "$NEW_APP/Contents/Info" CFBundleIdentifier 2>/dev/null)" = "$BUNDLE_ID" ] || fail "the downloaded app has someone else's bundle ID."

# 5. Install.
if [ -z "$DEST_DIR" ]; then
  EXISTING="$(mdfind "kMDItemCFBundleIdentifier == '$BUNDLE_ID'" 2>/dev/null | grep -E '/Farplay\.app$' | grep -v "^$WORK" | head -n 1 || true)"
  if [ -n "$EXISTING" ] && [ -w "$(dirname "$EXISTING")" ]; then
    DEST_DIR="$(dirname "$EXISTING")"
  elif [ -w /Applications ]; then
    DEST_DIR="/Applications"
  else
    DEST_DIR="$HOME/Applications"
  fi
fi
mkdir -p "$DEST_DIR"
DEST="$DEST_DIR/Farplay.app"

# -a matters: pgrep and pkill leave out their own ancestors unless asked, and Farplay's "Update" runs this script from
# inside Farplay, so without it Farplay was never found, never quit, and kept running on files deleted from under it (no
# picture until it was restarted by hand).
farplay_running() { pgrep -a -x Farplay >/dev/null 2>&1; }
wait_for_exit() { # seconds
  local i=0
  while farplay_running && [ "$i" -lt "$(($1 * 4))" ]; do sleep 0.25; i=$((i + 1)); done
  ! farplay_running
}
if farplay_running; then
  say "Quitting the Farplay that's open now…"
  # In the background: if macOS stops to ask whether this may control Farplay, the steps below carry on regardless.
  osascript -e "tell application id \"$BUNDLE_ID\" to quit" >/dev/null 2>&1 &
  if ! wait_for_exit 8; then
    pkill -a -x Farplay >/dev/null 2>&1 || true
    if ! wait_for_exit 5; then
      pkill -9 -a -x Farplay >/dev/null 2>&1 || true
      wait_for_exit 3 || fail "another copy is open and ignoring us. Close it from its menu bar icon, then paste the command once more."
    fi
  fi
fi

# Replace in place at the same path, so macOS keeps Farplay's login item.
if [ -d "$DEST" ]; then rm -rf "$DEST.old"; mv "$DEST" "$DEST.old"; fi
if ditto "$NEW_APP" "$DEST"; then
  rm -rf "$DEST.old"
else
  [ -d "$DEST.old" ] && mv "$DEST.old" "$DEST"
  fail "copying into $DEST_DIR didn't work; anything that was there before is back in place."
fi
# Belt and braces: make sure nothing marked the copy as downloaded.
xattr -dr com.apple.quarantine "$DEST" 2>/dev/null || true

say "Done: Farplay ${TAG#v} is in $DEST_DIR."
if [ "$OPEN" = 1 ]; then
  open "$DEST"
  say "Starting it now. Look for a new icon beside the clock. If this is your first time, a Setup page comes up next:"
  say "plug in the capture card and follow it down, through the Raspberry Pi, to your phone."
fi
