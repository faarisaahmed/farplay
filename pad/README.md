# Farplay Pad

Farplay Pad is the small Raspberry Pi helper for Farplay. It lets you play a docked Nintendo Switch from your phone or laptop.

Your Mac captures the Switch's picture and streams it. Your button presses go from the viewer to the Mac, then over your home network to the Pi. The Pi presses them on the Switch by acting as a Bluetooth Pro Controller, using [NXBT](https://github.com/Brikwerk/nxbt).

The capture card can plug into the Pi too. Then nothing but the Pi has to be near the Switch, and the Mac can be anywhere on your home network.

Farplay works with Nintendo Switch. It is not made by, endorsed by, or connected with Nintendo.

## What you need

- A Raspberry Pi with Bluetooth: Pi 3, Pi 4, Pi 5 or Zero 2 W.
- Raspberry Pi OS, or another Debian with apt and systemd. Lite is fine.
- The Pi and the Mac on the same home network. They talk over UDP port 47811.
- Your Switch within Bluetooth range of the Pi (a few metres works best).

Don't run other Bluetooth programs on the Pi at the same time, because Farplay Pad takes over its Bluetooth.

## Install

1. In Farplay's Setup on your Mac, find the Raspberry Pi controller step. Copy the install command it shows. The command contains your pad key.
2. On the Pi, paste it into a terminal (SSH is fine). It looks like this:

   ```sh
   curl -fsSL https://faarisaahmed.github.io/farplay/pad.sh | sudo bash -s -- <your-pad-key>
   ```

The installer does the following:

- installs `bluez`, `python3-venv`, `python3-dbus`, `python3-cryptography` and `alsa-utils` with apt
- puts NXBT 0.1.4 and Farplay Pad in `/opt/farplay-pad`
- saves the key to `/etc/farplay-pad/key`, readable only by root
- starts two services, which also start on every boot: `farplay-pad` (the controller) and `farplay-card` (the capture card, if one is plugged into the Pi)

To update, run the same command again. If you have a new key, pass it. If you run it with no key, it keeps the current one.

## Pair with your Switch

You only need to do this once.

1. On the Switch, open **Controllers → Change Grip/Order** from the HOME menu, and stay on that screen.
2. On your Mac, press **Pair controller** in Farplay's Setup.
3. Within a few seconds a Pro Controller joins on the Switch, and Farplay shows it as connected.
4. Press **A** or **B** once to leave the Switch screen. Press it just once, then wait for the screen to close.

After that the Pi reconnects to the same Switch by itself. If the Switch is asleep, wake it with its own controller or the power button. The Pi keeps trying and connects once the Switch is awake.

**Forget** in Farplay's Setup removes the pairing. To pair again, do the steps above.

## Put the capture card on the Pi

Do this if your Mac isn't in the same room as the Switch.

1. Run HDMI from the Switch dock to the capture card, and plug the card into a USB port on the Pi (a blue one on a Pi 4 or 5).
2. That's all. Farplay's Setup shows the card in step 1 within a few seconds, and uses it whenever the Mac has no card of its own. With a card on both, pick one in Setup.

The network carries the card's picture from the Pi to the Mac, and that is a lot of data: 1080p at 60 frames a second takes very roughly 50 to 150 Mbit/s, depending on the card and the game.

- **A network cable to the Pi is best.** On a Pi 4 or 5 it leaves plenty of room. It also keeps Wi-Fi out of the way of Bluetooth, which carries your button presses and shares the Pi's radio.
- **Wi-Fi can work on 5 GHz** (Pi 3 B+, 4 and 5) close to the router.
- **Pi 3 B and Zero 2 W** have only 2.4 GHz Wi-Fi, so expect a smaller picture there.

When the network can't keep up, Farplay skips pictures instead of falling behind, then switches the card to 720p. The Pi needs a card that sends MJPEG, which nearly all do.

The picture and sound are encrypted between the Pi and the Mac with your pad key.

## Troubleshooting

To see what the Pi is doing, run:

```sh
journalctl -u farplay-pad -u farplay-card -f   # live log
systemctl status farplay-pad
sudo /opt/farplay-pad/bin/python -m farplay_pad --selftest
```

- **Farplay can't find the Pad.** Check that the Pi and the Mac are on the same network. Guest Wi-Fi and "client isolation" block them from seeing each other. Check that the service is running. If the log says "ignored datagrams … keyid", the Pi has a different key from the Mac. Run the installer again with the key Farplay shows now.
- **"Bluetooth is off".** Run `sudo rfkill unblock bluetooth`, then `sudo systemctl restart farplay-pad`. On some Pis Bluetooth is turned off in `/boot/firmware/config.txt` with `dtoverlay=disable-bt`. Remove that line and reboot.
- **Pairing does nothing.** The Switch has to be on **Change Grip/Order** before you press Pair. Pairing mode stops after 3 minutes, so press Pair again if it timed out. Moving the Pi closer helps.
- **It was paired but won't connect.** On the Switch, go to System Settings → Controllers and Sensors → Disconnect Controllers. Press **Forget** in Farplay, then pair again.
- **Buttons stay pressed.** They shouldn't. The Pi lets go of everything if it hears nothing from the Mac for half a second. If it happens anyway, please tell us and include the log.
- **No picture from a card on the Pi.** `journalctl -u farplay-card -e` says what the card offers and why it stopped. `lsusb` should list the card. If Setup says the service isn't answering, run the install command again.
- **Lag.** Bluetooth gets crowded. Use 5 GHz Wi-Fi or Ethernet for the Pi, and keep it close to the Switch.

The service restarts `bluetooth.service` once per boot, because NXBT runs BlueZ without its plugins (`/run/systemd/system/bluetooth.service.d/nxbt.conf`). While Farplay Pad is installed, other Bluetooth devices on that Pi may not work.

## Uninstall

```sh
curl -fsSL https://faarisaahmed.github.io/farplay/pad.sh | sudo bash -s -- --uninstall
```

This removes the services, `/opt/farplay-pad` and `/etc/farplay-pad`, and puts Bluetooth back to normal. It leaves the apt packages installed. It also leaves the Switch pairing in the Pi's Bluetooth list. To remove that, run `bluetoothctl devices`, then `bluetoothctl remove <address>`.

## What hasn't been checked yet

Farplay Pad has been tested off the Pi only: the protocol, the daemon logic, and the installer's syntax and packaging. It has not yet been run end to end on a Raspberry Pi with a Switch. In particular:

- **NXBT on current Raspberry Pi OS (Bookworm and Trixie, Python 3.11 and 3.13).** NXBT's own install is often painful there, because its pinned extras don't build. We avoid that by installing NXBT with `--no-deps`: it only needs the D-Bus bindings, which come from apt. NXBT itself was last released in 2021, and its use of BlueZ compatibility mode and `hciconfig` on the newest BlueZ hasn't been verified.
- **A real capture card on the Pi.** The service has been tested with a virtual capture card on Linux and with the real Mac app, but not yet with a card on a Raspberry Pi.
- **Switch 2.** NXBT was written for the original Switch. Switch 2 accepts real Pro Controllers, but we haven't verified that it accepts NXBT's. Treat Switch 2 as unknown for now.
- **Pi 5 and Zero 2 W.** Their Bluetooth chips should work the same as the Pi 3 and 4, but this hasn't been tested.

## For developers

```sh
python3 -m unittest discover -s pad/test          # from the repo root; no Pi, nxbt or network needed
python3 pad/test/make_vectors.py                  # regenerate test/vectors.json
bash pad/build.sh                                 # -> pad/dist/pad.sh (installer with the package embedded)
python3 -m farplay_pad --fake --key-file KEYFILE  # run the daemon anywhere, logging inputs instead of using Bluetooth
```

- The wire format is in `docs/PAD-PROTOCOL.md`.
- `python3 -m farplay_pad.cardserver --fake DIR --key-file KEYFILE` sends the 1080p `.jpg` files in DIR and a tone, with no card.
- `test/vectors.json` holds the byte-for-byte examples that the Mac side checks against.
- The key file can also be set with `FARPLAY_PAD_KEY_FILE`. The port can be set with `--port` or `FARPLAY_PAD_PORT`.
