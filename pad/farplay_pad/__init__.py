"""Farplay Pad: the Raspberry Pi side of Farplay.

Receives controller state from the Farplay Mac app over UDP (see
docs/PAD-PROTOCOL.md) and presses those buttons on a Nintendo Switch by acting
as a Pro Controller over Bluetooth with NXBT. If the capture card is plugged into
the Pi, a second service (cardserver.py) sends its picture and sound to the Mac.
"""

__version__ = "0.2.0"
