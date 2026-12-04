#!/bin/bash
# A signed test build of what is committed, installed on this Mac:
#   host/scripts/alpha.sh [--no-install] [--now] [--next x.y.z]
#
# 1. Tags HEAD v<next>-alpha.<n> (<next> is the version after the one in the code, 0.3.3 → 0.3.4; <n> one more than
#    the last test build of it; --next names the version, e.g. 0.4.0 after the last 0.3.x) and pushes only that tag.
# 2. The Release workflow builds it on GitHub's Mac, signs it with Farplay's certificate (so this Mac keeps Farplay's
#    Screen Recording and Accessibility) and publishes it as a pre-release: install.sh installs it only by name, and
#    Farplay's update check never offers it. About five minutes.
# 3. Waits until nobody is connected to this Mac's Farplay (--now: don't wait), then installs it with this checkout's
#    install.sh, which quits Farplay, replaces it and opens it again.
set -euo pipefail
INSTALL=1 NOW=0 NAMED=""
while [ $# -gt 0 ]; do
  case "$1" in
    --no-install) INSTALL=0 ;;
    --now) NOW=1 ;;
    --next) NAMED="${2:?--next: say which version, like 0.4.0}"; shift ;;
    **) echo "alpha.sh takes --no-install, --now and --next x.y.z (got $1)" >&2; exit 2 ;;
  esac
  shift
done
[ -z "$NAMED" ] || [[ "$NAMED" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || { echo "alpha: --next wants a plain x.y.z version" >&2; exit 2; }
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
cd "$ROOT"
[ -z "$(git status --porcelain)" ] || { echo "alpha: there are uncommitted changes. Test builds come from commits, so commit first." >&2; exit 1; }

BASE="$(/usr/libexec/PlistBuddy -c 'Print :CFBundleShortVersionString' host/app/Resources/Info.plist)"
IFS=. read -r MAJOR MINOR PATCH <<< "$BASE"
NEXT="${NAMED:-$MAJOR.$MINOR.$((PATCH + 1))}"
git fetch -q --tags origin
LAST="$(git tag -l "v$NEXT-alpha.*" | sed "s/^v$NEXT-alpha\.//" | sort -n | tail -n 1)"
VERSION="$NEXT-alpha.$(( ${LAST:-0} + 1 ))"
TAG="v$VERSION"
git tag "$TAG"
git push -q origin "$TAG"
echo "alpha: tagged $TAG; GitHub Actions is building it…"

RUN=""
for _ in $(seq 1 30); do
  RUN="$(gh run list --workflow release.yml --branch "$TAG" --limit 1 --json databaseId --jq '.[0].databaseId // empty' 2>/dev/null || true)"
  [ -n "$RUN" ] && break
  sleep 4
done
[ -n "$RUN" ] || { echo "alpha: no release run showed up for $TAG on GitHub Actions." >&2; exit 1; }
if ! gh run watch "$RUN" --exit-status --interval 20 >/dev/null 2>&1; then
  echo "alpha: release run $RUN failed; the log is at: gh run view $RUN --log-failed" >&2
  exit 1
fi
echo "alpha: pre-release $VERSION is up on GitHub."
[ "$INSTALL" = 1 ] || exit 0

# Is a game streaming? The app logs each time its menu icon turns live or idle. Older builds logged
# "menu bar icon: connected|idle" instead; that still counts, so updating from one of them waits too.
LOG="$HOME/Library/Logs/Farplay/host.log"
connected() {
  [ -f "$LOG" ] && grep -E '\[app\] (menu icon shows (live|idle)|menu bar icon: (connected|idle))$' "$LOG" | tail -n 1 |
    grep -qE '(live|connected)$'
}
if [ "$NOW" = 0 ] && connected; then
  echo "alpha: a game is streaming right now; the install waits until it ends…"
  while connected; do sleep 15; done
fi
FARPLAY_VERSION="$VERSION" bash "$ROOT/site/install.sh"
echo "alpha: this Mac now runs Farplay $VERSION."
