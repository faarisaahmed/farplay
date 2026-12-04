// The menu bar icon: a Switch with the Mac's ⌘ key on its screen, because in Farplay the console's game runs through
// your Mac. (⌘, not Apple's logo: Apple doesn't let other apps use its logo.) It is a template image, so macOS
// colours it for a light or dark menu bar. While someone is playing the screen lights up: filled, with the ⌘ cut out.
import AppKit

enum MenuIcon {
    enum Style { case idle, connected }

    /// Wider than tall, like a Switch. The artwork is about 24.5 by 12.5 points, with room around it.
    static let size = NSSize(width: 26, height: 18)

    static func image(_ style: Style) -> NSImage {
        let img = NSImage(size: size, flipped: true) { rect in
            draw(style, in: rect)
            return true
        }
        img.isTemplate = true
        img.accessibilityDescription = style == .connected ? "Farplay, someone is playing" : "Farplay"
        return img
    }

    /// Draws in a 64-unit square (y grows downwards), centred on (32, 32). The artwork spans x 4.8–59.2 and y 18–46,
    /// drawn 12.5 points tall at the menu bar's size.
    private static func draw(_ style: Style, in rect: NSRect) {
        let scale = min(rect.width / 54.4, rect.height * 12.5 / 18 / 28)
        let t = NSAffineTransform()
        t.translateX(by: rect.midX - 32 * scale, yBy: rect.midY - 32 * scale)
        t.scale(by: scale)
        t.concat()
        NSColor.black.set()

        // The two grips, rounded on the outside, each with its stick cut out.
        grip(x: 4.8, outerLeft: true, stick: NSPoint(x: 10.3, y: 26.4))
        grip(x: 49.2, outerLeft: false, stick: NSPoint(x: 53.7, y: 37))

        // The screen between them, 2.2 units clear of each grip.
        let screen = NSRect(x: 17, y: 18, width: 30, height: 28)
        if style == .connected {
            // Lit: filled, with the ⌘ cut out. In a transparency layer, so the cut-out only reaches the screen.
            guard let cg = NSGraphicsContext.current?.cgContext else { return }
            cg.beginTransparencyLayer(auxiliaryInfo: nil)
            NSBezierPath(roundedRect: screen, xRadius: 2, yRadius: 2).fill()
            cg.setBlendMode(.destinationOut)
            command(at: NSPoint(x: 32, y: 32))
            cg.setBlendMode(.normal)
            cg.endTransparencyLayer()
        } else {
            let frame = NSBezierPath(roundedRect: screen.insetBy(dx: 1.7, dy: 1.7), xRadius: 1.6, yRadius: 1.6)
            frame.lineWidth = 3.4
            frame.stroke()
            command(at: NSPoint(x: 32, y: 32))
        }
    }

    /// One grip, 10 wide and 28 tall from y 18, rounded on its outer side, with a round hole for the stick.
    private static func grip(x: CGFloat, outerLeft: Bool, stick: NSPoint) {
        let r: CGFloat = 7, top: CGFloat = 18, bottom: CGFloat = 46, w: CGFloat = 10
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
        p.appendOval(in: NSRect(x: stick.x - 2.4, y: stick.y - 2.4, width: 4.8, height: 4.8))
        p.windingRule = .evenOdd
        p.fill()
    }

    /// ⌘: a square whose sides run on into four round loops, stroked.
    private static func command(at c: NSPoint) {
        let a: CGFloat = 3, r: CGFloat = 2.4, e = a + r
        let p = NSBezierPath()
        for x in [c.x - a, c.x + a] { p.move(to: NSPoint(x: x, y: c.y - e)); p.line(to: NSPoint(x: x, y: c.y + e)) }
        for y in [c.y - a, c.y + a] { p.move(to: NSPoint(x: c.x - e, y: y)); p.line(to: NSPoint(x: c.x + e, y: y)) }
        for dx in [-e, e] {
            for dy in [-e, e] { p.appendOval(in: NSRect(x: c.x + dx - r, y: c.y + dy - r, width: 2 * r, height: 2 * r)) }
        }
        p.lineWidth = 2.2
        p.lineCapStyle = .round
        p.stroke()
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
