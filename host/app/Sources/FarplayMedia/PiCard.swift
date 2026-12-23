// The game's picture and sound from a capture card plugged into the Raspberry Pi instead of this Mac
// (docs/PAD-PROTOCOL.md, "The capture card on the Pi"; the Pi's side is pad/farplay_pad/cardserver.py).
//
// The Pi passes on the card's own compressed pictures (motion JPEG), sealed for this Mac. Here they are opened, decoded
// by the media engine (about 7 ms for 1080p) and scaled to the size the encoder wants; from there on nothing differs
// from a card on this Mac's USB. No Camera or Microphone permission is involved: to macOS this is a network connection.
import Foundation
import CryptoKit
import Network
import CoreMedia
import CoreVideo
import VideoToolbox
import FarplayCore

/// Where captured pictures and sound come from: a card on this Mac (CardCapturer) or on the Pi (PiCardCapturer).
protocol CaptureSource: AnyObject {
    /// A picture at the output size, and when it arrived. On the video queue.
    var onVideo: ((CVPixelBuffer, UInt64) -> Void)? { get set }
    /// Interleaved 48 kHz stereo and the time of its first frame. On the audio queue.
    var onAudio: (([Float], UInt64) -> Void)? { get set }
    var onStop: ((Error) -> Void)? { get set }
    var deviceName: String { get }
    var sourceWidth: Int { get }
    var sourceHeight: Int { get }
    var frameRate: Double { get }
    func setOutputSize(width: Int, height: Int)
    func start()
    func stop()
}

/// Handshake and sealed records, without the network, so the self-test can run both ends.
public struct PiLink {
    public static let magic = Data("FPCV".utf8) + Data([1])
    public static let nonceLength = 32
    public static let answerLength = 5 + 32 + 32
    static let tagLength = 16

    private static func mac(_ key: Data, _ label: String, _ nonceMac: Data, _ noncePi: Data) -> Data {
        var h = HMAC<SHA256>(key: SymmetricKey(data: key))
        h.update(data: Data(label.utf8) + Data([0]))
        h.update(data: nonceMac)
        h.update(data: noncePi)
        return Data(h.finalize())
    }

    public static func hello(key: Data, nonce: Data) -> Data {
        magic + Data(SHA256.hash(data: key)).prefix(4) + nonce
    }

    /// Checks the Pi's answer. Returns our proof and the link, or nil if the Pi doesn't have our key.
    public static func finish(key: Data, nonce: Data, answer: Data) -> (proof: Data, link: PiLink)? {
        let a = [UInt8](answer)
        guard a.count == answerLength, Data(a[0..<5]) == magic else { return nil }
        let noncePi = Data(a[5..<37])
        let wanted = [UInt8](mac(key, "farplay card proof pi", nonce, noncePi))
        var difference: UInt8 = 0
        for i in 0..<32 { difference |= wanted[i] ^ a[37 + i] }
        guard difference == 0 else { return nil }
        let link = PiLink(send: mac(key, "farplay card key mac", nonce, noncePi), receive: mac(key, "farplay card key pi", nonce, noncePi))
        return (mac(key, "farplay card proof mac", nonce, noncePi), link)
    }

    private let sendKey: SymmetricKey
    private let receiveKey: SymmetricKey
    private var sent: UInt64 = 0
    private var received: UInt64 = 0

    public init(send: Data, receive: Data) {
        sendKey = SymmetricKey(data: send)
        receiveKey = SymmetricKey(data: receive)
    }

    private static func nonce(_ n: UInt64) throws -> ChaChaPoly.Nonce {
        var d = Data(count: 4)
        d.appendBigEndian(n)
        return try ChaChaPoly.Nonce(data: d)
    }

    /// One record, its length in front.
    public mutating func seal(_ type: UInt8, _ payload: Data = Data()) throws -> Data {
        let box = try ChaChaPoly.seal(Data([type]) + payload, using: sendKey, nonce: Self.nonce(sent))
        sent += 1
        var out = Data()
        out.appendBigEndian(UInt32(box.ciphertext.count + box.tag.count))
        out.append(box.ciphertext)
        out.append(box.tag)
        return out
    }

    /// Opens one record (without its length).
    public mutating func open(_ sealed: Data) throws -> (type: UInt8, payload: Data) {
        guard sealed.count > Self.tagLength else { throw CryptoKitError.incorrectParameterSize }
        let box = try ChaChaPoly.SealedBox(nonce: Self.nonce(received), ciphertext: sealed.dropLast(Self.tagLength),
                                           tag: sealed.suffix(Self.tagLength))
        let plain = try ChaChaPoly.open(box, using: receiveKey)
        received += 1
        return (plain[plain.startIndex], plain.dropFirst())
    }
}

/// Motion JPEG pictures → pixel buffers in the encoder's format, size and colours. Video queue only.
public final class JPEGDecoder {
    private var session: VTDecompressionSession?
    private var transfer: VTPixelTransferSession?
    private var format: CMVideoFormatDescription?
    private var size = (width: 0, height: 0)
    private var pool: CVPixelBufferPool?
    private var poolSize = (width: 0, height: 0)

    public init() {}

    deinit { if let session { VTDecompressionSessionInvalidate(session) } }

    /// `width` and `height` are the picture's own; it comes out at `outWidth` x `outHeight`.
    public func decode(_ jpeg: Data, width: Int, height: Int, outWidth: Int, outHeight: Int) -> CVPixelBuffer? {
        guard prepare(width: width, height: height), let session, let format,
              let picture = decompress(jpeg, session, format) else { return nil }
        return convert(picture, width: outWidth, height: outHeight)
    }

    private func prepare(width: Int, height: Int) -> Bool {
        if session != nil, size == (width, height) { return true }
        if let old = session { VTDecompressionSessionInvalidate(old) }
        session = nil
        var f: CMVideoFormatDescription?
        CMVideoFormatDescriptionCreate(allocator: nil, codecType: kCMVideoCodecType_JPEG, width: Int32(width),
                                       height: Int32(height), extensions: nil, formatDescriptionOut: &f)
        guard let f else { return false }
        var s: VTDecompressionSession?
        guard VTDecompressionSessionCreate(allocator: nil, formatDescription: f, decoderSpecification: nil,
                                           imageBufferAttributes: nil, outputCallback: nil,
                                           decompressionSessionOut: &s) == noErr, let s else { return false }
        VTSessionSetProperty(s, key: kVTDecompressionPropertyKey_RealTime, value: kCFBooleanTrue)
        (session, format, size) = (s, f, (width, height))
        return true
    }

    private func decompress(_ jpeg: Data, _ session: VTDecompressionSession, _ format: CMVideoFormatDescription) -> CVPixelBuffer? {
        var block: CMBlockBuffer?
        guard CMBlockBufferCreateWithMemoryBlock(allocator: nil, memoryBlock: nil, blockLength: jpeg.count, blockAllocator: nil,
                                                 customBlockSource: nil, offsetToData: 0, dataLength: jpeg.count,
                                                 flags: kCMBlockBufferAssureMemoryNowFlag, blockBufferOut: &block) == noErr,
              let block else { return nil }
        let copied = jpeg.withUnsafeBytes { p -> OSStatus in
            guard let base = p.baseAddress else { return -1 }
            return CMBlockBufferReplaceDataBytes(with: base, blockBuffer: block, offsetIntoDestination: 0, dataLength: jpeg.count)
        }
        guard copied == noErr else { return nil }
        var sample: CMSampleBuffer?
        var length = jpeg.count
        guard CMSampleBufferCreateReady(allocator: nil, dataBuffer: block, formatDescription: format, sampleCount: 1,
                                        sampleTimingEntryCount: 0, sampleTimingArray: nil, sampleSizeEntryCount: 1,
                                        sampleSizeArray: &length, sampleBufferOut: &sample) == noErr,
              let sample else { return nil }
        // Without the asynchronous flag, the handler has run by the time this returns.
        var picture: CVPixelBuffer?
        let status = VTDecompressionSessionDecodeFrame(session, sampleBuffer: sample, flags: [], infoFlagsOut: nil) { _, _, image, _, _ in
            picture = image
        }
        return status == noErr ? picture : nil
    }

    /// JPEG colours are BT.601 full range; the encoder is told BT.709 video range, so this converts as well as scales.
    private func convert(_ picture: CVPixelBuffer, width: Int, height: Int) -> CVPixelBuffer? {
        if transfer == nil {
            VTPixelTransferSessionCreate(allocator: nil, pixelTransferSessionOut: &transfer)
            guard let transfer else { return nil }
            VTSessionSetProperty(transfer, key: kVTPixelTransferPropertyKey_RealTime, value: kCFBooleanTrue)
            VTSessionSetProperty(transfer, key: kVTPixelTransferPropertyKey_DestinationYCbCrMatrix, value: kCVImageBufferYCbCrMatrix_ITU_R_709_2)
            VTSessionSetProperty(transfer, key: kVTPixelTransferPropertyKey_DestinationColorPrimaries, value: kCVImageBufferColorPrimaries_ITU_R_709_2)
            VTSessionSetProperty(transfer, key: kVTPixelTransferPropertyKey_DestinationTransferFunction, value: kCVImageBufferTransferFunction_ITU_R_709_2)
        }
        if pool == nil || poolSize != (width, height) {
            pool = nil
            let attributes: [CFString: Any] = [
                kCVPixelBufferPixelFormatTypeKey: kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange,
                kCVPixelBufferWidthKey: width,
                kCVPixelBufferHeightKey: height,
                kCVPixelBufferIOSurfacePropertiesKey: [:] as CFDictionary,
            ]
            CVPixelBufferPoolCreate(nil, nil, attributes as CFDictionary, &pool)
            poolSize = (width, height)
        }
        guard let transfer, let pool else { return nil }
        var out: CVPixelBuffer?
        guard CVPixelBufferPoolCreatePixelBuffer(nil, pool, &out) == kCVReturnSuccess, let out,
              VTPixelTransferSessionTransferImage(transfer, from: picture, to: out) == noErr else { return nil }
        return out
    }
}

/// One running connection to the Pi's capture card service.
/// Sendable by construction: the link is only touched on `net`, the decoder and output size on the video queue, the
/// sound clock on the audio queue, and the rest sits behind `lock`.
final class PiCardCapturer: CaptureSource, @unchecked Sendable {
    var onVideo: ((CVPixelBuffer, UInt64) -> Void)?
    var onAudio: (([Float], UInt64) -> Void)?
    var onStop: ((Error) -> Void)?
    var log: (String) -> Void = { _ in }

    /// Record types (cardlink.py).
    private enum FromPi { static let info: UInt8 = 1, video: UInt8 = 2, audio: UInt8 = 3, error: UInt8 = 4 }
    private enum ToPi { static let start: UInt8 = 1, ping: UInt8 = 2 }
    private static let maxRecord = 8 << 20
    private static let openTimeout: TimeInterval = 8
    /// The Pi sends something at least every second.
    private static let silence: TimeInterval = 5

    private let pi: PiCardAddress
    private let videoQueue: DispatchQueue
    private let audioQueue: DispatchQueue
    private let net = DispatchQueue(label: "farplay.picard", qos: .userInteractive)
    private let connection: NWConnection
    private let decoder = JPEGDecoder()

    private let lock = NSLock()
    private var size = (width: 1920, height: 1080)
    private var rate = 60.0
    private var running = false
    private var finished = false
    private var decoding = 0
    private var openResult: Result<Void, Error>?
    private let opened = DispatchSemaphore(value: 0)

    // `net` only
    private var link: PiLink?
    private var nonce = Data()
    private var timer: DispatchSourceTimer?
    private var lastHeard = Date()
    private var waitingFor: NWError?
    // video queue only
    private var output = (width: 1920, height: 1080)
    private var undecodable = 0
    // audio queue only
    private var soundTime: UInt64 = 0

    var deviceName: String { pi.name }
    var sourceWidth: Int { lock.withLock { size.width } }
    var sourceHeight: Int { lock.withLock { size.height } }
    var frameRate: Double { lock.withLock { rate } }

    init(pi: PiCardAddress, videoQueue: DispatchQueue, audioQueue: DispatchQueue) {
        self.pi = pi
        self.videoQueue = videoQueue
        self.audioQueue = audioQueue
        let tcp = NWProtocolTCP.Options()
        tcp.noDelay = true
        tcp.connectionTimeout = 5
        let parameters = NWParameters(tls: nil, tcp: tcp)
        parameters.serviceClass = .interactiveVideo
        connection = NWConnection(host: NWEndpoint.Host(pi.address), port: NWEndpoint.Port(rawValue: pi.port) ?? 47811, using: parameters)
    }

    /// Connects, proves the key both ways and waits for the picture's size. Blocks for a moment (at most 8 s).
    func open(withAudio: Bool) throws {
        connection.stateUpdateHandler = { [weak self] state in
            guard let self else { return }
            switch state {
            case .ready: self.shakeHands(withAudio: withAudio)
            case .waiting(let e):
                self.waitingFor = e
                if case .posix(.ECONNREFUSED) = e { self.end(self.networkProblem(e)) }
            case .failed(let e): self.end(self.networkProblem(e))
            default: break
            }
        }
        connection.start(queue: net)
        if opened.wait(timeout: .now() + Self.openTimeout) == .timedOut {
            net.sync { end(networkProblem(waitingFor)) }
        }
        if case .failure(let e)? = lock.withLock({ openResult }) { throw e }
    }

    func setOutputSize(width: Int, height: Int) { output = (width, height) }

    func start() {
        lock.withLock { running = true }
        log("picture from \(pi.name): \(sourceWidth)x\(sourceHeight), \(frameRate) fps")
    }

    func stop() {
        lock.withLock { running = false; finished = true }
        net.async { [self] in
            timer?.cancel()
            timer = nil
            connection.stateUpdateHandler = nil
            connection.cancel()
        }
    }

    // MARK: the network queue

    private func networkProblem(_ e: NWError?) -> CardError {
        if case .posix(.ECONNREFUSED)? = e {
            return .onPi(code: "capture-failed", "The Pi is on, but its capture card service isn't answering. Run the Pi command from Setup on it once more.")
        }
        if let e { log("connection to the Pi: \(e)") }
        return .onPi(code: "capture-failed", "The Mac can't reach the capture card on the Pi. Check that the Pi is on and on the same network, and that Farplay is on under Privacy & Security › Local Network in the Mac's System Settings.")
    }

    /// Ends the connection, once: fails open() if it is still waiting, otherwise reports that capture stopped.
    private func end(_ error: Error) {
        let (tellOpen, tellStop) = lock.withLock { () -> (Bool, Bool) in
            if finished { return (false, false) }
            finished = true
            if openResult == nil { openResult = .failure(error); return (true, false) }
            return (false, true)
        }
        timer?.cancel()
        timer = nil
        connection.cancel()
        if tellOpen { opened.signal() }
        if tellStop { onStop?(error) }
    }

    private func send(_ data: Data) {
        connection.send(content: data, completion: .contentProcessed { _ in })
    }

    private func receive(_ count: Int, _ then: @escaping (Data) -> Void) {
        connection.receive(minimumIncompleteLength: count, maximumLength: count) { [weak self] data, _, _, error in
            guard let self else { return }
            guard let data, data.count == count else {
                self.end(error.map { self.networkProblem($0) } ?? CardError.onPi(code: "capture-failed", "The Pi closed the connection."))
                return
            }
            self.lastHeard = Date()
            then(data)
        }
    }

    private func shakeHands(withAudio: Bool) {
        var random = SystemRandomNumberGenerator()
        nonce = Data((0..<PiLink.nonceLength).map { _ in UInt8.random(in: .min ... .max, using: &random) })
        send(PiLink.hello(key: pi.key, nonce: nonce))
        receive(PiLink.answerLength) { [weak self] answer in
            guard let self else { return }
            guard let (proof, link) = PiLink.finish(key: self.pi.key, nonce: self.nonce, answer: answer) else {
                self.end(CardError.onPi(code: "capture-failed", "The Pi has a different key from this Mac. Run the Pi command from Setup on it once more."))
                return
            }
            self.link = link
            self.send(proof)
            self.sendRecord(ToPi.start, IPC.json(["audio": withAudio]))
            self.nextRecord()
            self.startPinging()
        }
    }

    private func sendRecord(_ type: UInt8, _ payload: Data = Data()) {
        if let sealed = try? link?.seal(type, payload) { send(sealed) }
    }

    private func startPinging() {
        lastHeard = Date()
        let t = DispatchSource.makeTimerSource(queue: net)
        t.schedule(deadline: .now() + 1, repeating: 1)
        t.setEventHandler { [weak self] in
            guard let self else { return }
            if Date().timeIntervalSince(self.lastHeard) > Self.silence {
                self.end(self.networkProblem(nil))
            } else {
                self.sendRecord(ToPi.ping)
            }
        }
        t.resume()
        timer = t
    }

    private func nextRecord() {
        receive(4) { [weak self] head in
            guard let self else { return }
            let length = head.reduce(0) { $0 << 8 | Int($1) }
            guard length > PiLink.tagLength, length <= Self.maxRecord else {
                self.end(CardError.onPi(code: "capture-failed", "The Pi sent something Farplay doesn't understand."))
                return
            }
            self.receive(length) { sealed in
                guard let record = try? self.link?.open(sealed) else {
                    self.end(CardError.onPi(code: "capture-failed", "The Pi sent something Farplay doesn't understand."))
                    return
                }
                self.handle(record.type, record.payload)
                self.nextRecord()
            }
        }
    }

    private func handle(_ type: UInt8, _ payload: Data) {
        switch type {
        case FromPi.info: info(IPC.parseObject(Data(payload)) ?? [:])
        case FromPi.video: picture(payload)
        case FromPi.audio: sound(payload)
        case FromPi.error:
            let e = IPC.parseObject(Data(payload)) ?? [:]
            let code = JSONValue.string(e["code"]) == "no-card" ? "no-capture-card" : "capture-failed"
            end(CardError.onPi(code: code, String((JSONValue.string(e["message"]) ?? "The Pi couldn't read the capture card.").prefix(200))))
        default: break // nothing to do for the once-a-second "still here", or anything newer
        }
    }

    /// The picture's size: first thing after connecting, and again if the Pi goes smaller on a slow network.
    private func info(_ i: [String: Any]) {
        guard let w = JSONValue.int(i["width"]), let h = JSONValue.int(i["height"]), (16...8192).contains(w), (16...8192).contains(h) else {
            end(CardError.onPi(code: "capture-failed", "The Pi sent something Farplay doesn't understand."))
            return
        }
        let first = lock.withLock { () -> Bool in
            size = (w, h)
            if let r = JSONValue.number(i["fps"]), r >= 1, r <= 240 { rate = r }
            defer { if openResult == nil { openResult = .success(()) } }
            return openResult == nil
        }
        if first { opened.signal() } else { log("the Pi now sends \(w)x\(h): the network couldn't carry more") }
    }

    private func picture(_ jpeg: Data) {
        let arrived = hostMicros()
        // At most one picture waits behind the one being decoded; a Mac that is behind skips to newer ones.
        let (go, w, h) = lock.withLock { () -> (Bool, Int, Int) in
            guard running, decoding < 2 else { return (false, 0, 0) }
            decoding += 1
            return (true, size.width, size.height)
        }
        guard go else { return }
        videoQueue.async { [self] in
            defer { lock.withLock { decoding -= 1 } }
            guard lock.withLock({ running }) else { return }
            if let pb = decoder.decode(jpeg, width: w, height: h, outWidth: output.width, outHeight: output.height) {
                undecodable = 0
                onVideo?(pb, arrived)
                return
            }
            undecodable += 1
            if undecodable == 60 {
                net.async { self.end(CardError.onPi(code: "capture-failed", "The Mac can't read the pictures this capture card sends through the Pi. Plug the card into the Mac instead.")) }
            }
        }
    }

    /// 16-bit stereo at 48 kHz. The network delivers it unevenly, so its times are counted from the samples themselves
    /// and set right only when they drift from the clock.
    private func sound(_ payload: Data) {
        let now = hostMicros()
        let bytes = [UInt8](payload)
        guard lock.withLock({ running }) else { return }
        audioQueue.async { [self] in
            let frames = bytes.count / 4
            guard frames > 0 else { return }
            var pcm = [Float](repeating: 0, count: frames * 2)
            for i in 0..<(frames * 2) {
                let v = Int16(bitPattern: UInt16(bytes[2 * i]) | UInt16(bytes[2 * i + 1]) << 8)
                pcm[i] = Float(v) / 32768
            }
            let length = UInt64(frames) * 1_000_000 / 48_000
            let began = now &- length
            let drift = soundTime > began ? soundTime - began : began - soundTime
            if drift > 80_000 { soundTime = began }
            onAudio?(pcm, soundTime)
            soundTime += length
        }
    }
}
