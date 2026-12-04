// The menu bar icon: a Switch, but with a Mac where its screen should be. The two controller grips, each with its
// stick, hold a little laptop between them, because in Farplay the console's game runs through your computer. It is
// a template image, so macOS colours it for a light or dark menu bar. While someone is playing, the laptop's screen
// lights up (fills in).
import AppKit

enum MenuIcon {
    enum Style { case idle, connected }

    /// Wider than tall, like the shape itself, so it stands a full 16 points high in the menu bar.
    static let size = NSSize(width: 24, height: 18)

    static func image(_ style: Style) -> NSImage {
        let img = NSImage(size: size, flipped: true) { rect in
            draw(style, in: rect)
            return true
        }
        img.isTemplate = true
        img.accessibilityDescription = style == .connected ? "Farplay, someone is playing" : "Farplay"
        return img
    }

    /// Draws in a 64-unit space (y grows downwards). The artwork spans x 3–61 and y 12–52; fit that to the rect.
    private static func draw(_ style: Style, in rect: NSRect) {
        let scale = min(rect.width / 60, rect.height / 44)
        let t = NSAffineTransform()
        t.translateX(by: rect.midX - 32 * scale, yBy: rect.midY - 32 * scale)
        t.scale(by: scale)
        t.concat()
        NSColor.black.set()

        // The grips: rounded on the outside, flat where they meet the laptop, each with its stick cut out.
        grip(x: 3, outerLeft: true, stick: NSPoint(x: 11, y: 24))
        grip(x: 47, outerLeft: false, stick: NSPoint(x: 53, y: 38))

        // The laptop: its screen and the base it sits on.
        let screen = NSBezierPath(roundedRect: NSRect(x: 22, y: 15, width: 20, height: 24), xRadius: 2.5, yRadius: 2.5)
        screen.lineWidth = 4
        screen.stroke()
        let base = NSBezierPath()
        base.move(to: NSPoint(x: 19.5, y: 47))
        base.line(to: NSPoint(x: 44.5, y: 47))
        base.lineWidth = 4.5
        base.lineCapStyle = .round
        base.stroke()
        if style == .connected {
            // The screen lit, with a gap inside the frame so the outline still reads at menu bar size.
            NSBezierPath(roundedRect: NSRect(x: 26.5, y: 19.5, width: 11, height: 15), xRadius: 1, yRadius: 1).fill()
        }
    }

    /// One grip, 14 wide and 40 tall from y 12, rounded on its outer side, with a round hole for the stick.
    private static func grip(x: CGFloat, outerLeft: Bool, stick: NSPoint) {
        let r: CGFloat = 8, top: CGFloat = 12, bottom: CGFloat = 52, w: CGFloat = 14
        let p = NSBezierPath()
        if outerLeft {
            p.move(to: NSPoint(x: x + w, y: top))
            p.line(to: NSPoint(x: x + r, y: top))
            p.appendArc(from: NSPoint(x: x, y: top), to: NSPoint(x: x, y: top + r), radius: r)
            p.line(to: NSPoint(x: x, y: bottom - r))
            p.appendArc(from: NSPoint(x: x, y: bottom), to: NSPoint(x: x + r, y: bottom), radius: r)
            p.line(to: NSPoint(x: x + w, y: bottom))
        } else {
            p.move(to: NSPoint(x: x, y: top))
            p.line(to: NSPoint(x: x + w - r, y: top))
            p.appendArc(from: NSPoint(x: x + w, y: top), to: NSPoint(x: x + w, y: top + r), radius: r)
            p.line(to: NSPoint(x: x + w, y: bottom - r))
            p.appendArc(from: NSPoint(x: x + w, y: bottom), to: NSPoint(x: x + w - r, y: bottom), radius: r)
            p.line(to: NSPoint(x: x, y: bottom))
        }
        p.close()
        p.appendOval(in: NSRect(x: stick.x - 3.6, y: stick.y - 3.6, width: 7.2, height: 7.2))
        p.windingRule = .evenOdd
        p.fill()
    }

    /// Saves both styles as PNGs at 1x, 2x and 4x, on a light and a dark background, tinted as macOS would.
    static func render(to dir: String) throws {
        try FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true)
        for (style, name) in [(Style.idle, "idle"), (.connected, "connected")] {
            for scale in [1, 2, 4] {
                for (bg, fg, tone) in [(NSColor.white, NSColor.black, "light"), (NSColor(white: 0.15, alpha: 1), NSColor.white, "dark")] {
                    let pw = Int(size.width) * scale, ph = Int(size.height) * scale
                    guard let rep = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: pw + 8 * scale, pixelsHigh: ph + 4 * scale,
                                                     bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true, isPlanar: false,
                                                     colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0) else { continue }
                    rep.size = NSSize(width: size.width + 8, height: size.height + 4)
                    NSGraphicsContext.saveGraphicsState()
                    NSGraphicsContext.current = NSGraphicsContext(bitmapImageRep: rep)
                    bg.setFill()
                    NSRect(origin: .zero, size: rep.size).fill()
                    // Tint the template the way the menu bar does: fill with the colour, masked by the icon.
                    let tinted = NSImage(size: size, flipped: false) { r in
                        image(style).draw(in: r)
                        fg.set()
                        r.fill(using: .sourceAtop)
                        return true
                    }
                    tinted.draw(in: NSRect(x: 4, y: 2, width: size.width, height: size.height))
                    NSGraphicsContext.restoreGraphicsState()
                    let path = (dir as NSString).appendingPathComponent("menu-\(name)-\(tone)@\(scale)x.png")
                    try rep.representation(using: .png, properties: [:])?.write(to: URL(fileURLWithPath: path))
                }
            }
        }
    }
}
