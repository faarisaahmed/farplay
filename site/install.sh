#!/bin/bash
# Farplay installer.
#
#   curl -fsSL https://farplay.pages.dev/install.sh | bash
#
# What it does, in order:
#   1. checks this Mac runs macOS 13.5 or later, and whether it has Apple silicon or an Intel chip;
#   2. asks GitHub for the latest Farplay release (or the version in $FARPLAY_VERSION);
#   3. downloads Farplay.zip and its checksum, and stops unless they match;
#   4. checks the app's code signature is intact;
#   5. quits Farplay if it's running, puts the new copy in /Applications (or ~/Applications if you can't write to
#      /Applications), and opens it. Farplay then opens its Setup page in your browser.
#
# Files fetched by curl aren't marked "downloaded from the internet", which is why macOS opens Farplay without the
# "Apple cannot check it" block even though Farplay isn't registered with Apple's paid developer programme.
# Uses only tools every Mac has (curl, shasum, ditto, codesign, osascript). Never asks for your password.
#
# Options: --update (quiet; used by Farplay's own "Update" menu item), --no-open, --dir <folder>.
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
    --dir) DEST_DIR="${2:?--dir needs a folder}"; shift ;;
    *) echo "Unknown option: $1" >&2; exit 2 ;;
  esac
  shift
done

say() { [ "$UPDATE" = 1 ] || printf '%s\n' "$*"; }
fail() { printf 'Farplay install failed: %s\n' "$*" >&2; exit 1; }

# 1. This Mac.
[ "$(uname -s)" = "Darwin" ] || fail "Farplay runs on macOS only."
# Apple silicon or Intel? (Asked of the hardware, not the shell: a Terminal running under Rosetta would say Intel.)
if [ "$(sysctl -n hw.optional.arm64 2>/dev/null || echo 0)" = "1" ]; then SUFFIX=""; else SUFFIX="-intel"; fi
# macOS 13.5 Ventura or later: the Node.js inside Farplay.app needs 13.5.
MACOS_VERSION="$(sw_vers -productVersion)"
MACOS_MAJOR="$(echo "$MACOS_VERSION" | cut -d. -f1)"
MACOS_MINOR="$(echo "$MACOS_VERSION" | cut -s -d. -f2)"
{ [ "$MACOS_MAJOR" -gt 13 ] || { [ "$MACOS_MAJOR" -eq 13 ] && [ "${MACOS_MINOR:-0}" -ge 5 ]; }; } 2>/dev/null ||
  fail "Farplay needs macOS 13.5 Ventura or later (this Mac has $MACOS_VERSION). Ventura 13.5 and later are free updates in System Settings › General › Software Update."

# 2. Which release.
# FARPLAY_RELEASES_API lets tests point the installer at a local copy of the releases API.
API="${FARPLAY_RELEASES_API:-https://api.github.com/repos/$REPO/releases}"
if [ -n "${FARPLAY_VERSION:-}" ]; then
  RELEASE_JSON="$(curl -fsSL -H 'Accept: application/vnd.github+json' "$API/tags/v${FARPLAY_VERSION#v}")" ||
    fail "couldn't find Farplay version ${FARPLAY_VERSION}."
else
  RELEASE_JSON="$(curl -fsSL -H 'Accept: application/vnd.github+json' "$API/latest")" ||
    fail "couldn't reach GitHub to find the latest Farplay. Check your internet connection and try again."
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
  fail "Farplay ${TAG#v} has no version for Intel Macs. Intel support starts with Farplay 0.3."
fi
[ -n "$TAG" ] && [ -n "$ZIP_URL" ] && [ -n "$SUM_URL" ] || fail "the latest release doesn't have the files this installer expects."
say "Installing Farplay ${TAG#v}…"

# 3. Download and check.
WORK="$(mktemp -d -t farplay-install)"
trap 'rm -rf "$WORK"' EXIT
curl -fL --retry 3 --progress-bar -o "$WORK/Farplay.zip" "$ZIP_URL" 2>/dev/null || curl -fsSL --retry 3 -o "$WORK/Farplay.zip" "$ZIP_URL" ||
  fail "the download didn't finish. Try again."
curl -fsSL --retry 3 -o "$WORK/Farplay.zip.sha256" "$SUM_URL" || fail "couldn't download the checksum."
EXPECTED="$(awk '{print $1; exit}' "$WORK/Farplay.zip.sha256")"
ACTUAL="$(shasum -a 256 "$WORK/Farplay.zip" | awk '{print $1}')"
[ -n "$EXPECTED" ] && [ "$EXPECTED" = "$ACTUAL" ] ||
  fail "the download doesn't match its checksum, so it was not installed. Try again later."

# 4. Unpack and check the signature.
ditto -x -k "$WORK/Farplay.zip" "$WORK/unpacked"
NEW_APP="$WORK/unpacked/Farplay.app"
[ -d "$NEW_APP" ] || fail "the download doesn't contain Farplay.app."
codesign --verify --deep --strict "$NEW_APP" 2>/dev/null || fail "Farplay's code signature is broken, so it was not installed."
[ "$(defaults read "$NEW_APP/Contents/Info" CFBundleIdentifier 2>/dev/null)" = "$BUNDLE_ID" ] || fail "that isn't Farplay."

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
  say "Closing the running Farplay…"
  # In the background: if macOS stops to ask whether this may control Farplay, the steps below carry on regardless.
  osascript -e "tell application id \"$BUNDLE_ID\" to quit" >/dev/null 2>&1 &
  if ! wait_for_exit 8; then
    pkill -a -x Farplay >/dev/null 2>&1 || true
    if ! wait_for_exit 5; then
      pkill -9 -a -x Farplay >/dev/null 2>&1 || true
      wait_for_exit 3 || fail "couldn't close the running Farplay. Quit it from its menu bar icon, then try again."
    fi
  fi
fi

# Replace in place at the same path, so macOS keeps Farplay's login item.
if [ -d "$DEST" ]; then rm -rf "$DEST.old"; mv "$DEST" "$DEST.old"; fi
if ditto "$NEW_APP" "$DEST"; then
  rm -rf "$DEST.old"
else
  [ -d "$DEST.old" ] && mv "$DEST.old" "$DEST"
  fail "couldn't copy Farplay into $DEST_DIR."
fi
# Belt and braces: make sure nothing marked the copy as downloaded.
xattr -dr com.apple.quarantine "$DEST" 2>/dev/null || true

say "Farplay ${TAG#v} is installed in $DEST_DIR."
if [ "$OPEN" = 1 ]; then
  open "$DEST"
  say "Farplay is starting: look for its icon in the menu bar. Setup opens in your browser the first time."
fi
