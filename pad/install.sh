#!/usr/bin/env bash
# Farplay Pad installer for Raspberry Pi.
#
#   curl -fsSL https://faarisaahmed.github.io/farplay/pad.sh | sudo bash -s -- <pad-key>
#   curl -fsSL https://faarisaahmed.github.io/farplay/pad.sh | sudo bash -s -- --uninstall
#
# Installs the Farplay Pad service, which lets the Farplay app on your Mac
# press buttons on a Nintendo Switch through this Pi's Bluetooth (it acts as
# a Pro Controller using NXBT). Re-running updates in place; pass a new key to
# change it, or no key to keep the current one.
#
# What it touches:
#   apt packages   bluez python3 python3-venv python3-dbus python3-cryptography
#                  alsa-utils (left installed on uninstall)
#   /opt/farplay-pad                    Python venv with nxbt + farplay_pad
#   /etc/farplay-pad/key                the pad key (root only, 0600)
#   /etc/systemd/system/farplay-pad.service
#   /etc/systemd/system/farplay-card.service   (a capture card on this Pi)
#   NXBT itself adds /run/systemd/system/bluetooth.service.d/nxbt.conf at runtime
#   (bluetoothd without plugins); it is gone after a reboot and removed on uninstall.
#
# dist/pad.sh is this file with the farplay_pad package embedded (pad/build.sh).

set -euo pipefail

PREFIX=/opt/farplay-pad
CONF_DIR=/etc/farplay-pad
KEY_FILE=$CONF_DIR/key
UNIT_NAME=farplay-pad.service
UNIT_FILE=/etc/systemd/system/$UNIT_NAME
CARD_UNIT_NAME=farplay-card.service
CARD_UNIT_FILE=/etc/systemd/system/$CARD_UNIT_NAME
NXBT_DROPIN=/run/systemd/system/bluetooth.service.d/nxbt.conf

# NXBT 0.1.4 (latest release, 2021). Installed with --no-deps: at runtime it
# only needs the dbus bindings (python3-dbus from apt). Its pinned extras
# (Flask, eventlet, cryptography 3.3, psutil 5.6, dbus-python 1.2.16) are for
# its web UI/TUI and don't build on current Raspberry Pi OS; we don't use them.
NXBT_VERSION=0.1.4
NXBT_WHEEL=nxbt-0.1.4-py3-none-any.whl
NXBT_URL=https://files.pythonhosted.org/packages/5f/45/ae4b75e89f6b1bfb5d1e2f987648250a4267a96b8c3fb1ac4214cac5cefc/$NXBT_WHEEL
NXBT_SHA256=6da3e69daabbbbcbfc9fdc55cbbfffc7cb4aab6a5e1c5d48c4270c069f022b30

APT_PACKAGES=(bluez python3 python3-venv python3-dbus python3-cryptography alsa-utils ca-certificates curl)

say() { printf '\033[1m==>\033[0m %s\n' "$*"; }
warn() { printf '\033[33mwarning:\033[0m %s\n' "$*" >&2; }
die() {
  printf '\033[31merror:\033[0m %s\n' "$*" >&2
  exit 1
}

usage() {
  cat <<'EOF'
Farplay Pad installer

  sudo bash pad.sh <pad-key>      install or update, using this pad key
  sudo bash pad.sh                update, keeping the current key
  sudo bash pad.sh --uninstall    remove Farplay Pad

The pad key is the 43-character code Farplay shows in Setup on your Mac.
Set FARPLAY_PAD_FORCE=1 to install on Linux that isn't a Raspberry Pi.
EOF
}

# The farplay_pad package as a base64 tar.gz. pad/build.sh fills this in.
write_payload() {
  base64 -d >"$1" <<'FARPLAY_PAD_PAYLOAD'
@@FARPLAY_PAD_PAYLOAD@@
FARPLAY_PAD_PAYLOAD
}

PAYLOAD_EMBEDDED=0 # build.sh sets this to 1

payload_embedded() { [[ $PAYLOAD_EMBEDDED == 1 ]]; }

check_system() {
  [[ $(uname -s) == Linux ]] || die "Farplay Pad runs on Linux (Raspberry Pi OS)."
  [[ ${EUID:-$(id -u)} -eq 0 ]] || die "Please run with sudo:  curl -fsSL https://faarisaahmed.github.io/farplay/pad.sh | sudo bash -s -- <pad-key>"
  command -v apt-get >/dev/null || die "This installer needs apt (Raspberry Pi OS / Debian)."
  command -v systemctl >/dev/null || die "This installer needs systemd."

  local model=""
  if [[ -r /proc/device-tree/model ]]; then
    model=$(tr -d '\0' </proc/device-tree/model)
  fi
  if [[ $model == *"Raspberry Pi"* ]]; then
    say "Found: $model"
  elif [[ ${FARPLAY_PAD_FORCE:-} == 1 ]]; then
    warn "Not a Raspberry Pi (${model:-unknown model}); continuing because FARPLAY_PAD_FORCE=1."
  else
    die "This doesn't look like a Raspberry Pi (${model:-unknown model}). Set FARPLAY_PAD_FORCE=1 to try anyway."
  fi

  if ! compgen -G '/sys/class/bluetooth/hci*' >/dev/null; then
    if [[ ${FARPLAY_PAD_FORCE:-} == 1 ]]; then
      warn "No Bluetooth adapter found; continuing because FARPLAY_PAD_FORCE=1."
    else
      die "No Bluetooth adapter found. Pi 3, 4, 5 and Zero 2 W have one built in: check that
       'dtoverlay=disable-bt' is not in /boot/firmware/config.txt (or /boot/config.txt), then reboot."
    fi
  fi
}

check_key() {
  [[ $1 =~ ^[A-Za-z0-9_-]{43}$ ]] || die "That pad key doesn't look right: it should be the 43-character code from Farplay's Setup (letters, digits, - and _)."
}

install_packages() {
  say "Installing system packages: ${APT_PACKAGES[*]}"
  export DEBIAN_FRONTEND=noninteractive
  apt-get update -q </dev/null
  apt-get install -y -q --no-install-recommends "${APT_PACKAGES[@]}" </dev/null
  command -v hciconfig >/dev/null || warn "hciconfig is missing (NXBT needs it for pairing); your bluez package may have dropped it."
  if command -v rfkill >/dev/null; then
    rfkill unblock bluetooth || true
  fi
  systemctl enable --now bluetooth.service >/dev/null 2>&1 || warn "Could not start bluetooth.service."
}

install_app() {
  local tmp=$1
  local py=$PREFIX/bin/python

  say "Creating Python environment in $PREFIX"
  # Fresh each time so a Python upgrade or a half-finished install can't linger.
  # --system-site-packages: the dbus bindings come from apt (python3-dbus).
  python3 -m venv --clear --system-site-packages "$PREFIX"

  say "Installing NXBT $NXBT_VERSION"
  curl -fsSL --retry 3 -o "$tmp/$NXBT_WHEEL" "$NXBT_URL"
  echo "$NXBT_SHA256  $tmp/$NXBT_WHEEL" | sha256sum -c --quiet - || die "NXBT download didn't match its checksum."
  "$py" -m pip install --quiet --disable-pip-version-check --no-index --no-deps "$tmp/$NXBT_WHEEL" </dev/null

  say "Installing Farplay Pad"
  if payload_embedded; then
    write_payload "$tmp/farplay_pad.tar.gz"
    mkdir "$tmp/src"
    tar -xzf "$tmp/farplay_pad.tar.gz" -C "$tmp/src" --no-same-owner
  else
    # Running install.sh straight from a checkout: use the package next to it.
    local here
    here=$(cd "$(dirname "${BASH_SOURCE[0]:-$0}")" && pwd)
    [[ -f $here/farplay_pad/__init__.py ]] || die "This installer has no Farplay Pad package in it (run pad/build.sh)."
    mkdir "$tmp/src"
    cp -R "$here/farplay_pad" "$tmp/src/"
  fi
  [[ -f $tmp/src/farplay_pad/__main__.py ]] || die "The Farplay Pad package is incomplete."
  local site
  site=$("$py" -c 'import sysconfig; print(sysconfig.get_paths()["purelib"])')
  rm -rf "${site:?}/farplay_pad"
  cp -R "$tmp/src/farplay_pad" "$site/farplay_pad"
  find "$site/farplay_pad" -name '__pycache__' -prune -exec rm -rf {} +
  chmod -R u=rwX,go=rX "$site/farplay_pad"

  "$py" -c 'import dbus, nxbt, farplay_pad' || die "Python can't load NXBT (see the error above)."
}

write_key() {
  install -d -m 0700 "$CONF_DIR"
  local tmpkey
  tmpkey=$(mktemp "$CONF_DIR/.key.XXXXXX")
  chmod 0600 "$tmpkey"
  printf '%s\n' "$1" >"$tmpkey"
  mv -f "$tmpkey" "$KEY_FILE"
}

write_unit() {
  cat >"$UNIT_FILE" <<EOF
[Unit]
Description=Farplay Pad (Switch controller over Bluetooth for Farplay)
Documentation=https://faarisaahmed.github.io/farplay/
After=bluetooth.service network-online.target
Wants=bluetooth.service network-online.target

[Service]
Type=simple
User=root
ExecStart=$PREFIX/bin/python -u -m farplay_pad --key-file $KEY_FILE
Restart=always
RestartSec=3
TimeoutStopSec=15

[Install]
WantedBy=multi-user.target
EOF
  chmod 0644 "$UNIT_FILE"

  # The capture card service: a throwaway user that may read USB video and sound, handed the key by systemd.
  cat >"$CARD_UNIT_FILE" <<EOF
[Unit]
Description=Farplay capture card (sends a capture card on this Pi to the Mac)
Documentation=https://faarisaahmed.github.io/farplay/
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
DynamicUser=yes
SupplementaryGroups=video audio
LoadCredential=key:$KEY_FILE
ExecStart=$PREFIX/bin/python -u -m farplay_pad.cardserver --key-file \${CREDENTIALS_DIRECTORY}/key
Restart=always
RestartSec=3
TimeoutStopSec=10
ProtectHome=yes

[Install]
WantedBy=multi-user.target
EOF
  chmod 0644 "$CARD_UNIT_FILE"
}

do_install() {
  local key=${1:-}
  check_system
  if [[ -n $key ]]; then
    check_key "$key"
  elif [[ -s $KEY_FILE ]]; then
    say "Keeping the existing pad key in $KEY_FILE"
  else
    usage >&2
    die "Please pass the pad key shown in Farplay's Setup."
  fi

  install_packages

  if systemctl is-active --quiet "$UNIT_NAME"; then
    say "Stopping the running Farplay Pad"
    systemctl stop "$UNIT_NAME"
  fi

  local tmp
  tmp=$(mktemp -d)
  # shellcheck disable=SC2064  # expand $tmp now
  trap "rm -rf '$tmp'" EXIT
  install_app "$tmp"

  if [[ -n $key ]]; then
    write_key "$key"
  fi

  say "Checking the install"
  "$PREFIX/bin/python" -m farplay_pad --selftest --key-file "$KEY_FILE" || die "Self-test failed (see above)."

  write_unit
  systemctl daemon-reload
  systemctl enable "$UNIT_NAME" >/dev/null 2>&1
  systemctl restart "$UNIT_NAME"
  systemctl enable "$CARD_UNIT_NAME" >/dev/null 2>&1
  systemctl restart "$CARD_UNIT_NAME"
  sleep 2
  systemctl is-active --quiet "$CARD_UNIT_NAME" ||
    warn "The capture card service isn't running (it's only needed with the card on this Pi); see: journalctl -u farplay-card -e"
  systemctl is-active --quiet "$UNIT_NAME" || warn "The service isn't running yet; see: journalctl -u farplay-pad -e"

  local ip
  ip=$(hostname -I 2>/dev/null | awk '{print $1}') || true
  cat <<EOF

Farplay Pad is installed and running${ip:+ on $ip} (UDP port 47811).

Next steps:
  1. On your Switch open Controllers → Change Grip/Order (from the HOME
     menu) and leave that screen open.
  2. Then press "Pair controller" in Farplay's Setup on your Mac.
  3. When Farplay shows the controller as connected, leave the Switch
     screen by pressing A or B once (just once, then wait a moment).

After that the Pi reconnects to this Switch on its own whenever it starts.

The capture card can go in this Pi too, so the Mac can be in another room:
plug it into a USB port here (a blue one if there is one). Farplay finds it.

Logs:       journalctl -u farplay-pad -u farplay-card -f
Status:     systemctl status farplay-pad
Uninstall:  curl -fsSL https://faarisaahmed.github.io/farplay/pad.sh | sudo bash -s -- --uninstall
EOF
}

do_uninstall() {
  [[ ${EUID:-$(id -u)} -eq 0 ]] || die "Please run with sudo."
  say "Removing Farplay Pad"
  if command -v systemctl >/dev/null; then
    systemctl disable --now "$UNIT_NAME" "$CARD_UNIT_NAME" >/dev/null 2>&1 || true
  fi
  rm -f "$UNIT_FILE" "$CARD_UNIT_FILE"
  rm -rf "$PREFIX" "$CONF_DIR"
  if [[ -f $NXBT_DROPIN ]]; then
    # NXBT runs bluetoothd without its plugins; put it back to normal.
    rm -f "$NXBT_DROPIN"
    systemctl daemon-reload || true
    systemctl restart bluetooth.service || true
  else
    systemctl daemon-reload >/dev/null 2>&1 || true
  fi
  cat <<'EOF'
Farplay Pad is removed.

Left in place: the apt packages (bluez, python3-venv, python3-dbus,
python3-cryptography, alsa-utils) and the
Switch pairing that Bluetooth remembers. To forget the Switch too:
  bluetoothctl devices        (find the "Nintendo Switch" line)
  bluetoothctl remove <address>
On the Switch, you can remove the controller in System Settings → Controllers and Sensors → Disconnect Controllers.
EOF
}

main() {
  case "${1:-}" in
    -h | --help) usage ;;
    --uninstall) do_uninstall ;;
    -*) usage >&2 && die "Unknown option: $1" ;;
    *)
      [[ $# -le 1 ]] || die "Too many arguments (expected just the pad key)."
      do_install "${1:-}"
      ;;
  esac
}

# Everything above only defines things; nothing runs until the whole script
# has downloaded, so a cut-off download can't run half an install.
if [[ ${FARPLAY_PAD_SOURCE_ONLY:-} != 1 ]]; then
  main "$@"
fi
