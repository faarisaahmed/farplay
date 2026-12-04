// The menu bar icon: Farplay's mark from site/img/icon.svg, redrawn in code. An upright bar (the docked Switch), an
// arrow out along the top (the picture leaving for your phone) and an arrow back along the bottom (your buttons
// coming home). It is a template image, so macOS colours it for a light or dark menu bar. While a game is streaming a
// round "live" dot sits in the bottom corner.
import AppKit

enum MenuIcon {
    enum Style { case idle, connected }

    static let size = NSSize(width: 18, height: 18)

    static func image(_ style: Style) -> NSImage {
        let img = NSImage(size: size, flipped: true) { rect in
            draw(style, in: rect)
            return true
        }
        img.isTemplate = true
        img.accessibilityDescription = style == .connected ? "Farplay, streaming a game" : "Farplay"
        return img
    }

    /// Draws in the SVG's 64-unit space (y grows downwards, as in the SVG). With the live dot the drawing covers
    /// x 13–52.5 and y 9.5–52.5; both styles use the same frame so the mark doesn't shift when the dot appears.
    private static func draw(_ style: Style, in rect: NSRect) {
        let scale = min(rect.width, rect.height) / 44
        let t = NSAffineTransform()
        t.translateX(by: rect.midX - 32.75 * scale, yBy: rect.midY - 31 * scale)
        t.scale(by: scale)
        t.concat()
        NSColor.black.set()

        NSBezierPath(roundedRect: NSRect(x: 13, y: 12, width: 8, height: 40), xRadius: 2.5, yRadius: 2.5).fill()
        line([(21, 19.5), (43, 19.5)], width: 7)
        line([(40.5, 12.5), (49.5, 19.5), (40.5, 26.5)], width: 6)
        line([(48, 36.5), (30, 36.5)], width: 7)
        line([(32.5, 29.5), (23.5, 36.5), (32.5, 43.5)], width: 6)
        if style == .connected {
            NSBezierPath(ovalIn: NSRect(x: 42.5, y: 44.5, width: 8, height: 8)).fill()
        }
    }

    /// A stroked polyline with round ends and corners, like the SVG's arrows.
    private static func line(_ points: [(CGFloat, CGFloat)], width: CGFloat) {
        let p = NSBezierPath()
        for (i, (x, y)) in points.enumerated() {
            if i == 0 { p.move(to: NSPoint(x: x, y: y)) } else { p.line(to: NSPoint(x: x, y: y)) }
        }
        p.lineWidth = width
        p.lineCapStyle = .round
        p.lineJoinStyle = .round
        p.stroke()
    }

    /// Saves both styles as PNGs at 1x, 2x and 4x, on a light and a dark background, tinted as macOS would.
    static func render(to dir: String) throws {
        try FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true)
        for (style, name) in [(Style.idle, "idle"), (.connected, "connected")] {
            for scale in [1, 2, 4] {
                for (bg, fg, tone) in [(NSColor.white, NSColor.black, "light"), (NSColor(white: 0.15, alpha: 1), NSColor.white, "dark")] {
                    let px = Int(size.width) * scale
                    guard let rep = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: px + 8 * scale, pixelsHigh: px + 4 * scale,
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
