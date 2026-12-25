#!/bin/bash
# Takes Farplay off this Mac:
#
#   curl -fsSL https://faarisaahmed.github.io/farplay/uninstall.sh | bash
#
# Quits Farplay, switches off Open at Login, removes its settings, logs and Keychain item, then sends Farplay.app to
# the Trash. Phones and laptops paired with this Mac can't play on it afterwards; their passkeys can be deleted.
# Setup can do the same clean-up: its Uninstall button.
set -uo pipefail

BUNDLE_ID="io.github.faarisaahmed.farplay"
say() { printf '%s\n' "$*"; }

APPS="$(mdfind "kMDItemCFBundleIdentifier == '$BUNDLE_ID'" 2>/dev/null | grep -E '/Farplay\.app$' || true)"
for p in /Applications/Farplay.app "$HOME/Applications/Farplay.app"; do
  [ -d "$p" ] && APPS="$(printf '%s\n%s' "$APPS" "$p")"
done
APPS="$(printf '%s\n' "$APPS" | sed '/^$/d' | sort -u)"

if pgrep -x Farplay >/dev/null 2>&1; then
  say "Quitting Farplay…"
  osascript -e "tell application id \"$BUNDLE_ID\" to quit" >/dev/null 2>&1 || true
  for _ in 1 2 3 4 5 6 7 8 9 10; do pgrep -x Farplay >/dev/null 2>&1 || break; sleep 0.5; done
  pkill -x Farplay >/dev/null 2>&1 || true
fi

# Stop it starting at login (the app removes its own login item).
while IFS= read -r app; do
  [ -x "$app/Contents/MacOS/Farplay" ] && "$app/Contents/MacOS/Farplay" --unregister-login-item >/dev/null 2>&1 || true
done <<< "$APPS"
launchctl bootout "gui/$(id -u)/$BUNDLE_ID" >/dev/null 2>&1 || true
rm -f "$HOME/Library/LaunchAgents/$BUNDLE_ID.plist"

say "Removing Farplay's settings, logs and Keychain item…"
security delete-generic-password -s "$BUNDLE_ID" -a secrets >/dev/null 2>&1 || true
rm -rf "$HOME/Library/Application Support/Farplay" "$HOME/Library/Logs/Farplay"

while IFS= read -r app; do
  [ -n "$app" ] && [ -d "$app" ] || continue
  if osascript -e "tell application \"Finder\" to delete (POSIX file \"$app\" as alias)" >/dev/null 2>&1; then
    say "$app is in the Trash."
  else
    rm -rf "$app" && say "$app is deleted."
  fi
done <<< "$APPS"

say "All gone from this Mac. Your other devices still remember it, harmlessly. To tidy those up as well, throw out the"
say "passkey called Farplay in each one's passwords, and the Farplay entry in the app that made your codes."
