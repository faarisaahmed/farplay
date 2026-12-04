#!/bin/bash
# make-app.sh: compiles the Swift app in host/app and packs it into Farplay.app. Xcode isn't required; the
# Command Line Tools are enough.
#
#   host/scripts/make-app.sh [--host-bundle <dir>] [--node <path>] [--out <dir>]
#                            [--identity <sha1> --keychain <path>] [--skip-build] [--intel]
#
#   --host-bundle <dir>  folder holding farplay-host.mjs and the rest of the host; lands in Contents/Resources/host/
#   --node <path>        Node.js to put in Contents/Helpers/node. Use the standalone build from nodejs.org; a node
#                        that links Homebrew libraries only runs on Macs with Homebrew, so it's turned away.
#   --out <dir>          output folder for Farplay.app (defaults to build/ in the repository root)
#   --identity <sha1>    code-signing identity to use (ad hoc, "-", if left out), such as Farplay's self-signed cert
#   --keychain <path>    the keychain that holds that identity (sign-with-p12.sh makes a temporary one)
#   --skip-build         package the existing host/app/.build/release binary without compiling
#   --intel              produce an x86_64 build for Intel Macs; pair it with an Intel Node.js via --node
#
# Inside the bundle: Contents/MacOS/Farplay, Contents/Info.plist, Contents/Resources/AppIcon.icns and host/, and
# Contents/Helpers/node. node is signed before the app (no --deep), both with the hardened runtime, and the
# finished bundle must pass a strict deep codesign check.
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$HERE/../.." && pwd)"
PKG="$ROOT/host/app"
OUT="$ROOT/build"
HOST_BUNDLE=""
NODE=""
IDENTITY="-"
KEYCHAIN=""
BUILD=1
INTEL=0

die() { printf 'make-app: %s\n' "$*" >&2; exit 1; }
say() { printf 'make-app: %s\n' "$*"; }

while [ $# -gt 0 ]; do
  case "$1" in
    --host-bundle) HOST_BUNDLE="${2:?--host-bundle: say which folder}"; shift ;;
    --node) NODE="${2:?--node: say which node binary}"; shift ;;
    --out) OUT="${2:?--out: say which folder}"; shift ;;
    --identity) IDENTITY="${2:?--identity: give the certificate SHA-1}"; shift ;;
    --keychain) KEYCHAIN="${2:?--keychain: say which keychain file}"; shift ;;
    --skip-build) BUILD=0 ;;
    --intel) INTEL=1 ;;
    -h|--help) sed -n '2,19p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    **) die "no such option: $1 (see --help)" ;;
  esac
  shift
done
[ -n "$KEYCHAIN" ] && [ "$IDENTITY" = "-" ] && die "--keychain goes together with --identity"
[ -z "$HOST_BUNDLE" ] || [ -f "$HOST_BUNDLE/farplay-host.mjs" ] || die "farplay-host.mjs is missing from $HOST_BUNDLE"
[ -z "$NODE" ] || [ -x "$NODE" ] || die "can't run $NODE (not an executable file)"

# One version number: Info.plist says what the app is; the binary's fallback (for runs outside the bundle) must agree.
PLIST="$PKG/Resources/Info.plist"
VERSION="$(/usr/libexec/PlistBuddy -c 'Print :CFBundleShortVersionString' "$PLIST")"
CODE_VERSION="$(sed -n 's/.*static let version = "\(.*\)".*/\1/p' "$PKG/Sources/Farplay/Options.swift")"
[ "$VERSION" = "$CODE_VERSION" ] ||
  die "version mismatch: Info.plist has $VERSION, Sources/Farplay/Options.swift has $CODE_VERSION (set-version.sh fixes both)"

# 1. Build.
# The Intel version is built into its own folder (.build-intel), so it never replaces the Apple silicon build.
BUILD_ARGS=(-c release)
[ "$INTEL" = 1 ] && BUILD_ARGS+=(--triple x86_64-apple-macosx13.0 --scratch-path .build-intel)
if [ "$BUILD" = 1 ]; then
  say "compiling Farplay $VERSION$([ "$INTEL" = 1 ] && echo " for Intel"), release configuration…"
  (cd "$PKG" && swift build "${BUILD_ARGS[@]}")
fi
BIN="$(cd "$PKG" && swift build "${BUILD_ARGS[@]}" --show-bin-path)/Farplay"
[ -x "$BIN" ] || die "$BIN doesn't exist yet: compile first, or leave out --skip-build"

# 2. Assemble next to the destination, then swap it in, so a failed build never leaves half an app behind.
mkdir -p "$OUT"
STAGE="$(mktemp -d "$OUT/.Farplay.app.XXXXXX")"
trap 'rm -rf "$STAGE"' EXIT
APP="$STAGE/Farplay.app"
C="$APP/Contents"
mkdir -p "$C/MacOS" "$C/Resources"
cp "$BIN" "$C/MacOS/Farplay"
cp "$PLIST" "$C/Info.plist"
cp "$PKG/Resources/AppIcon.icns" "$C/Resources/AppIcon.icns"
printf 'APPL????' > "$C/PkgInfo"
if [ -n "$HOST_BUNDLE" ]; then
  ditto "$HOST_BUNDLE" "$C/Resources/host"
else
  say "heads-up: without --host-bundle this Farplay.app carries no host (OK when a test supplies --host)"
fi

NODE_SIGNED_BY_US=0
if [ -n "$NODE" ]; then
  mkdir -p "$C/Helpers"
  cp -L "$NODE" "$C/Helpers/node"
  chmod 755 "$C/Helpers/node"
  file -b "$C/Helpers/node" | grep -q 'Mach-O' || die "$NODE isn't a macOS program (not Mach-O)"
  # A node that loads libraries from outside the system won't start on a Mac without the same libraries.
  FOREIGN="$(otool -L "$C/Helpers/node" | tail -n +2 | awk '{print $1}' | grep -vE '^(/usr/lib/|/System/)' || true)"
  if [ -n "$FOREIGN" ]; then
    die "$NODE links $(($(echo "$FOREIGN" | wc -l))) non-system libraries (first: $(echo "$FOREIGN" | head -n 1)), so it would break on other Macs. Get the standalone build from nodejs.org."
  fi
  NODE_VERSION="$("$C/Helpers/node" --version)" || die "node fails to run once copied into the bundle"
  [ "${NODE_VERSION#v}" != "$NODE_VERSION" ] && [ "$(echo "${NODE_VERSION#v}" | cut -d. -f1)" -ge 22 ] ||
    die "$NODE is Node.js $NODE_VERSION; the host needs version 22 or newer"
  say "bundled Node.js $NODE_VERSION, $(lipo -archs "$C/Helpers/node")"
fi

# Finder metadata and quarantine flags make codesign refuse ("resource fork, Finder information, or similar detritus").
xattr -cr "$APP"

# 3. Sign, inside out. The official node is already signed by its makers (hardened runtime, the JIT entitlement V8
#    needs): keep that. A node without a valid signature gets ours, with the same entitlements Node.js ships with.
SIGN=(codesign --force --options runtime --sign "$IDENTITY")
[ -n "$KEYCHAIN" ] && SIGN+=(--keychain "$KEYCHAIN")
if [ -n "$NODE" ] && ! codesign --verify --strict "$C/Helpers/node" 2>/dev/null; then
  ENT="$STAGE/node.entitlements"
  cat > "$ENT" <<'PLIST'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>com.apple.security.cs.allow-jit</key><true/>
  <key>com.apple.security.cs.allow-unsigned-executable-memory</key><true/>
  <key>com.apple.security.cs.disable-library-validation</key><true/>
</dict>
</plist>
PLIST
  "${SIGN[@]}" --entitlements "$ENT" "$C/Helpers/node"
  rm -f "$ENT"
  NODE_SIGNED_BY_US=1
fi
# Farplay itself: the camera and microphone entitlements (the capture card's picture and sound). Without them the
# hardened runtime refuses both silently and macOS never even asks.
"${SIGN[@]}" --entitlements "$PKG/Resources/Farplay.entitlements" "$APP"
codesign --verify --deep --strict --verbose=1 "$APP" 2>&1 | sed 's/^/make-app: /'

# 4. Swap it in.
DEST="$OUT/Farplay.app"
rm -rf "$DEST"
mv "$APP" "$DEST"
say "ready: $DEST"
say "  $VERSION, $([ "$IDENTITY" = "-" ] && echo "ad hoc signature" || echo "signed with $IDENTITY")$([ "$NODE_SIGNED_BY_US" = 1 ] && echo "; node signed here too")"
codesign -d -r- "$DEST" 2>&1 | sed -n 's/^designated => /make-app:   requirement: /p'
