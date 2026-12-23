// What size to capture and encode at, and the sane ranges for the host's capture settings.
import Foundation

/// A capture card plugged into the Raspberry Pi: where it answers, and the pad key both ends hold.
public struct PiCardAddress: Equatable {
    public let address: String
    public let port: UInt16
    public let key: Data
    public let name: String

    /// Reads the `pi` part of a `capture` command; nil unless all of it makes sense.
    public init?(_ v: Any?) {
        guard let d = v as? [String: Any], let address = JSONValue.string(d["address"]), !address.isEmpty, address.count <= 64,
              let port = JSONValue.int(d["port"]), port > 0, port < 65536, let text = JSONValue.string(d["key"]) else { return nil }
        let base64 = text.replacingOccurrences(of: "-", with: "+").replacingOccurrences(of: "_", with: "/") + "="
        guard let key = Data(base64Encoded: base64), key.count == 32 else { return nil }
        self.address = address
        self.port = UInt16(port)
        self.key = key
        name = String((JSONValue.string(d["name"]) ?? "Capture card on the Pi").prefix(140))
    }
}

public struct CaptureRequest: Equatable {
    /// The card on the Raspberry Pi to use instead of one on this Mac.
    public var pi: PiCardAddress?
    /// The capture card to use (an AVCaptureDevice uniqueID), or nil for the one that looks like a capture card.
    public var device: String?
    /// Where the sound comes from, or nil for the capture card's own.
    public var audioDevice: String?
    public var maxEdge: Int
    public var fps: Int
    public var kbps: Int
    public var audio: Bool
    /// H.264 Constrained High (every viewer's browser agreed to it) rather than Constrained Baseline.
    public var high: Bool = false
    /// The coarsest quantiser the encoder may use (detail first: it drops frames instead), or nil for no limit.
    public var maxQP: Int?

    public init(device: String? = nil, maxEdge: Int = 1920, fps: Int = 60, kbps: Int = 8000, audio: Bool = true) {
        self.device = device; self.maxEdge = maxEdge; self.fps = fps; self.kbps = kbps; self.audio = audio
    }

    /// Reads a `capture` command, clamping each value into a range the encoder handles well.
    public init(command c: [String: Any]) {
        device = JSONValue.string(c["device"]).flatMap { $0.isEmpty || $0.count > 300 ? nil : $0 }
        audioDevice = JSONValue.string(c["audioDevice"]).flatMap { $0.isEmpty || $0.count > 300 ? nil : $0 }
        pi = PiCardAddress(c["pi"])
        maxEdge = CaptureSizing.clampEdge(JSONValue.int(c["maxEdge"]) ?? 1920)
        fps = CaptureSizing.clampFps(JSONValue.int(c["fps"]) ?? 60)
        kbps = CaptureSizing.clampKbps(JSONValue.int(c["kbps"]) ?? 8000)
        audio = JSONValue.bool(c["audio"]) ?? true
        high = JSONValue.string(c["profile"]) == "high"
        maxQP = JSONValue.int(c["maxQp"]).map(CaptureSizing.clampQP)
    }
}

public enum CaptureSizing {
    /// H.264 level 5.2 tops out around 4096 pixels wide; nothing Farplay sends needs more.
    public static func clampEdge(_ v: Int) -> Int { min(max(v, 160), 4096) }
    public static func clampFps(_ v: Int) -> Int { min(max(v, 1), 60) }
    /// VideoToolbox misbehaves with an AverageBitRate of 0, and below ~100 kbit/s nothing is readable anyway.
    public static func clampKbps(_ v: Int) -> Int { min(max(v, 100), 50_000) }
    /// H.264 quantisers run 0–51; below 18 the encoder would spend bits on detail nobody can see.
    public static func clampQP(_ v: Int) -> Int { min(max(v, 18), 51) }

    /// The encoded size for a picture of pixelWidth × pixelHeight: the longest edge at most maxEdge, the display's
    /// shape kept, both sides even (4:2:0 video needs that), and never bigger than the picture itself.
    public static func outputSize(pixelWidth: Int, pixelHeight: Int, maxEdge: Int) -> (width: Int, height: Int) {
        let pw = max(pixelWidth, 2), ph = max(pixelHeight, 2)
        // Whole-number arithmetic, so 2940 px scaled to 1920 really is 1920 (floating point gives 1919.99...).
        let longest = max(pw, ph), edge = min(max(maxEdge, 2), longest)
        let w = (pw * edge / longest) & ~1
        let h = (ph * edge / longest) & ~1
        return (max(w, 2), max(h, 2))
    }
}
