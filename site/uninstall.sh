#!/bin/bash
# Removes Farplay from this Mac.
#
#   curl -fsSL https://faarisaahmed.github.io/farplay/uninstall.sh | bash
#
# Quits Farplay, stops it starting at login, deletes its settings, logs and Keychain entry, and moves the app to the
# Trash. Your paired devices stop working with this Mac (their passkeys can then be deleted from them).
# Farplay's own Setup page has an "Uninstall Farplay" button that does the same.
set -uo pipefail

BUNDLE_ID="io.github.faarisaahmed.farplay"
say() { printf '%s\n' "$*"; }

APPS="$(mdfind "kMDItemCFBundleIdentifier == '$BUNDLE_ID'" 2>/dev/null | grep -E '/Farplay\.app$' || true)"
for p in /Applications/Farplay.app "$HOME/Applications/Farplay.app"; do
  [ -d "$p" ] && APPS="$(printf '%s\n%s' "$APPS" "$p")"
done
APPS="$(printf '%s\n' "$APPS" | sed '/^$/d' | sort -u)"

if pgrep -x Farplay >/dev/null 2>&1; then
  say "Closing Farplay…"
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

say "Deleting Farplay's settings and Keychain entry…"
security delete-generic-password -s "$BUNDLE_ID" -a secrets >/dev/null 2>&1 || true
rm -rf "$HOME/Library/Application Support/Farplay" "$HOME/Library/Logs/Farplay"

while IFS= read -r app; do
  [ -n "$app" ] && [ -d "$app" ] || continue
  if osascript -e "tell application \"Finder\" to delete (POSIX file \"$app\" as alias)" >/dev/null 2>&1; then
    say "Moved $app to the Trash."
  else
    rm -rf "$app" && say "Deleted $app."
  fi
done <<< "$APPS"

say "Farplay is uninstalled. To finish, delete the Farplay passkeys on your other devices (in their password settings)"
say "and remove Farplay from your authenticator app."
