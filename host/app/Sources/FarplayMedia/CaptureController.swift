// Runs capture for the host's `capture` commands: opens the capture card (or the synthetic pattern), picks the size,
// makes an encoder, and hands encoded video and audio back. docs/PROTOCOL.md, "WebRTC" and "IPC".
//
// Threads: commands arrive on the main thread and are run one after another (opening a capture card blocks, and a
// quick capture-on/capture-off pair must not overlap). Everything about pictures runs on one video queue; encoded
// frames come back on VideoToolbox's thread; audio has its own queue.
import Foundation
import CoreMedia
import CoreVideo
import CoreGraphics
import AVFoundation
import FarplayCore

/// The host clock in microseconds.
public func hostMicros() -> UInt64 { micros(CMClockGetTime(CMClockGetHostTimeClock())) ?? 0 }

func micros(_ t: CMTime) -> UInt64? {
    guard t.isValid, t.isNumeric else { return nil }
    return UInt64(max(0, t.seconds) * 1_000_000)
}

/// Timestamps that only ever go forward (the protocol promises monotonic pts). Use from one queue.
final class MonotonicClock {
    private var last: UInt64 = 0
    func next(_ candidate: UInt64) -> UInt64 {
        last = max(last + 1, candidate)
        return last
    }
}

/// Decides which encoded frames may go to the host. Until a keyframe has gone out, and again after any frame that
/// couldn't be sent, only a keyframe may: every other frame builds on pictures the viewer would never have had.
final class KeyframeGate {
    private let lock = NSLock()
    private var awaiting = true
    private var closed = false

    var isAwaiting: Bool { lock.withLock { awaiting } }
    func request() { lock.withLock { awaiting = true } }
    func close() { lock.withLock { closed = true } }

    func admit(_ frame: EncodedFrame, canSend: Bool) -> Bool {
        lock.lock(); defer { lock.unlock() }
        if closed { return false }
        if !canSend { awaiting = true; return false }
        if frame.isKeyframe { awaiting = false; return true }
        return !awaiting
    }
}

/// The game's sound (or the test tone) → 20 ms Opus packets with their timestamps. Audio queue only.
final class AudioPipeline {
    private let encoder: OpusEncoder
    private let clock = MonotonicClock()
    var onPacket: ((UInt64, Data) -> Void)?
    /// How loud what is sent is ("sent to this device", AudioLevels.stream).
    var gain = GainStage()

    init() throws { encoder = try OpusEncoder(channels: 2, bitRate: 64_000) }

    /// `pts` is the time of the first frame in `pcm` (interleaved stereo, 48 kHz).
    func feed(_ pcm: [Float], pts: UInt64) {
        var pcm = pcm
        gain.apply(&pcm)
        // Frames still waiting from the previous buffer come first in the next packet.
        var t = Double(pts) - Double(encoder.bufferedFrames) * 1_000_000 / Double(OpusEncoder.sampleRate)
        for packet in encoder.encode(pcm) {
            onPacket?(clock.next(UInt64(max(0, t))), packet)
            t += 1_000_000 * Double(OpusEncoder.framesPerPacket) / Double(OpusEncoder.sampleRate)
        }
    }
}

/// One running capture: a source (the card or the test pattern) and an encoder.
/// Sendable by construction: its picture state is only touched on the video queue, audio state on the audio queue.
final class CaptureSession: @unchecked Sendable {
    private(set) var request: CaptureRequest
    private(set) var width: Int
    private(set) var height: Int
    let synthetic: Bool
    let gate = KeyframeGate()
    var onVideo: ((EncodedFrame) -> Void)?
    var onAudio: ((UInt64, Data) -> Void)?
    var onFailure: ((Error) -> Void)?
    var canSend: () -> Bool = { true }
    var log: (String) -> Void = { _ in }
    /// The capture card's name, for the log and Setup ("Test pattern" when synthetic).
    private(set) var deviceName = "Test pattern"
    private(set) var sourceFps = 60

    private let videoQueue: DispatchQueue
    private let audioQueue: DispatchQueue
    private var encoder: H264Encoder
    private var card: CaptureSource?
    private var audio: AudioPipeline?
    private var videoTimers: [DispatchSourceTimer] = []
    private var toneTimer: DispatchSourceTimer?
    private let videoClock = MonotonicClock()
    /// When the last picture went to the encoder (video queue).
    private var lastEncoded: UInt64 = 0
    private var stream: Double = 1

    var profileName: String { profileLock.withLock { shownProfile } }
    private let profileLock = NSLock()
    private var shownProfile = "baseline"
    private static func name(_ e: H264Encoder) -> String { e.profile?.contains("High") == true ? "high" : "baseline" }

    /// Opens the source (so its size is known) and makes the encoder; start() starts the pictures.
    init(request: CaptureRequest, synthetic: Bool, videoQueue: DispatchQueue, audioQueue: DispatchQueue,
         log: @escaping (String) -> Void) throws {
        self.request = request
        self.synthetic = synthetic
        self.videoQueue = videoQueue
        self.audioQueue = audioQueue
        self.log = log
        var srcW = 1920, srcH = 1080
        if !synthetic {
            let c: CaptureSource
            if let pi = request.pi {
                let p = PiCardCapturer(pi: pi, videoQueue: videoQueue, audioQueue: audioQueue)
                p.log = log
                do { try p.open(withAudio: request.audio) } catch { p.stop(); throw error }
                c = p
            } else {
                let usb = CardCapturer(videoQueue: videoQueue, audioQueue: audioQueue)
                usb.log = log
                // The card always runs at its best rate (up to 60): a lower frame rate later is made by skipping
                // pictures (frameArrived), so going back up needs no reopening.
                try usb.open(video: request.device, audio: request.audioDevice, withAudio: request.audio, fps: 60)
                c = usb
            }
            srcW = c.sourceWidth
            srcH = c.sourceHeight
            deviceName = c.deviceName
            sourceFps = Int(c.frameRate.rounded())
            card = c
        }
        let size = CaptureSizing.outputSize(pixelWidth: srcW, pixelHeight: srcH, maxEdge: request.maxEdge)
        width = size.width
        height = size.height
        if !synthetic, sourceFps > 0, sourceFps < self.request.fps { self.request.fps = sourceFps }
        encoder = try H264Encoder(width: width, height: height, fps: self.request.fps, bitsPerSecond: request.kbps * 1000,
                                  high: request.high, maxQP: request.maxQP)
        shownProfile = Self.name(encoder)
        // The encoder's slow first frame is paid on the video queue while the card starts, not before it.
        let e = encoder
        videoQueue.async { e.warmUp(ptsMicros: hostMicros()) }
        wire(encoder)
    }

    private func wire(_ e: H264Encoder) {
        e.onFrame = { [weak self] frame in
            guard let self, self.gate.admit(frame, canSend: self.canSend()) else { return }
            self.onVideo?(frame)
        }
        e.onDrop = nil
    }

    func setMaxQP(_ qp: Int?) {
        videoQueue.sync {
            request.maxQP = qp
            encoder.setMaxQP(qp)
        }
    }

    /// A new picture size or frame rate on the running card: a new encoder and a keyframe; the sound carries on.
    func resize(maxEdge: Int, kbps: Int, fps: Int, maxQP: Int?) throws {
        let srcW = card?.sourceWidth ?? 1920, srcH = card?.sourceHeight ?? 1080
        let size = CaptureSizing.outputSize(pixelWidth: srcW, pixelHeight: srcH, maxEdge: maxEdge)
        let rate = synthetic ? fps : min(fps, max(1, sourceFps))
        let fresh = try H264Encoder(width: size.width, height: size.height, fps: rate, bitsPerSecond: kbps * 1000,
                                    high: request.high, maxQP: maxQP)
        fresh.warmUp(ptsMicros: hostMicros())
        wire(fresh)
        videoQueue.sync {
            let old = encoder
            old.onFrame = nil
            encoder = fresh
            width = size.width
            height = size.height
            request.maxEdge = maxEdge
            request.kbps = kbps
            request.fps = rate
            request.maxQP = maxQP
            profileLock.withLock { shownProfile = Self.name(fresh) }
            gate.request()
            old.invalidate()
            card?.setOutputSize(width: size.width, height: size.height)
            if synthetic {
                videoTimers.forEach { $0.cancel() }
                videoTimers = []
                startPattern()
            }
        }
    }

    func start() throws {
        if request.audio {
            let pipeline = try AudioPipeline()
            pipeline.onPacket = { [weak self] pts, packet in self?.onAudio?(pts, packet) }
            audio = pipeline
        }
        if let c = card {
            c.setOutputSize(width: width, height: height)
            c.onVideo = { [weak self] pb, t in self?.frameArrived(pb, pts: t) }
            c.onAudio = { [weak self] pcm, t in self?.audio?.feed(pcm, pts: t) }
            c.onStop = { [weak self] error in self?.onFailure?(error) }
            c.start()
        } else {
            videoQueue.sync { startPattern() }
            if request.audio { audioQueue.sync { startTone() } }
        }
    }

    func stop() {
        gate.close()
        card?.stop()
        card = nil
        videoQueue.sync {
            videoTimers.forEach { $0.cancel() }
            videoTimers = []
        }
        audioQueue.sync { toneTimer?.cancel(); toneTimer = nil }
        videoQueue.sync { encoder.invalidate() }
    }

    /// The next picture (at most one frame away: the card never stops sending) is a keyframe.
    func keyframe() { gate.request() }

    func setBitrate(kbps: Int) {
        videoQueue.async { [self] in encoder.setBitRate(CaptureSizing.clampKbps(kbps) * 1000) }
    }

    /// How loud the game is in what is sent (0...1.5). Any thread.
    func setVolume(_ v: Double) {
        audioQueue.async { [self] in stream = v; audio?.gain.target = Float(v) }
    }

    // MARK: video queue

    private func frameArrived(_ pb: CVPixelBuffer, pts: UInt64) {
        // Right after a size change a few pictures of the old size are still on their way: skip them.
        guard CVPixelBufferGetWidth(pb) == width, CVPixelBufferGetHeight(pb) == height else { return }
        // Fewer frames than the card sends (a slow link asked for 30): skip the ones that come too soon. The margin
        // keeps a 60 fps card at 60 when 60 is asked for, whatever the jitter in its timestamps.
        if !synthetic, request.fps < sourceFps, lastEncoded != 0,
           pts &- lastEncoded < UInt64(Double(1_000_000 / request.fps) * 0.8) { return }
        lastEncoded = pts
        encoder.encode(pb, ptsMicros: videoClock.next(pts), forceKeyframe: gate.isAwaiting)
    }

    private func startPattern() {
        let pattern = SyntheticVideoSource(width: width, height: height)
        let fps = request.fps
        let start = hostMicros()
        var lastIndex = -1
        let t = DispatchSource.makeTimerSource(queue: videoQueue)
        let interval = 1_000_000 / fps
        t.schedule(deadline: .now(), repeating: .microseconds(interval), leeway: .milliseconds(2))
        t.setEventHandler { [weak self] in
            guard let self else { return }
            let now = hostMicros()
            let index = Int((now &- start) * UInt64(fps) / 1_000_000)
            guard index != lastIndex, let pb = pattern.makeFrame(index: index) else { return }
            lastIndex = index
            self.frameArrived(pb, pts: now)
        }
        t.resume()
        videoTimers.append(t)
    }

    // MARK: audio queue

    private func startTone() {
        let tone = ToneGenerator()
        let start = hostMicros()
        let rate = Double(OpusEncoder.sampleRate), per = OpusEncoder.framesPerPacket
        var produced = 0
        let t = DispatchSource.makeTimerSource(queue: audioQueue)
        t.schedule(deadline: .now(), repeating: .milliseconds(20), leeway: .milliseconds(2))
        t.setEventHandler { [weak self] in
            guard let self else { return }
            let due = Int(Double(hostMicros() &- start) * rate / 1_000_000)
            if due - produced > Int(rate) { produced = due - per }
            while produced + per <= due {
                self.audio?.feed(tone.next(frames: per), pts: start + UInt64(Double(produced) * 1_000_000 / rate))
                produced += per
            }
        }
        t.resume()
        toneTimer = t
    }
}

/// Sendable by construction: shared state sits behind `lock`, and `chain` is only used on the main thread.
public final class CaptureController: @unchecked Sendable {
    public let synthetic: Bool
    /// Encoded video ready to send (already gated: the first frame is always a keyframe). VideoToolbox's thread.
    public var onVideo: ((EncodedFrame) -> Void)?
    /// One 20 ms Opus packet and its timestamp. The audio queue.
    public var onAudio: ((UInt64, Data) -> Void)?
    /// A protocol event for the host (capture-started, capture-stopped, capture-error). Any thread.
    public var onEvent: (([String: Any]) -> Void)?
    /// Asked before each video frame goes out: false (the pipe to the host is backed up) drops it.
    public var canSendVideo: () -> Bool = { true }
    public var log: (String) -> Void = { _ in }

    private let videoQueue = DispatchQueue(label: "farplay.video", qos: .userInteractive)
    private let audioQueue = DispatchQueue(label: "farplay.audio", qos: .userInteractive)
    private let lock = NSLock()
    private var generation = 0
    private var current: CaptureSession?
    private var pendingKbps: Int?
    private var volume: Double = 1
    private var lastRequest: CaptureRequest?
    private var startedAt = Date.distantPast
    private var restartsInARow = 0
    static let maxRestarts = 3
    /// Commands run one at a time, in order. Main thread only.
    private var chain: Task<Void, Never>?

    public init(synthetic: Bool) { self.synthetic = synthetic }

    public var isCapturing: Bool { lock.withLock { current != nil } }

    /// Starts capture, or changes it. Main thread.
    public func capture(_ request: CaptureRequest) {
        let gen = nextGeneration()
        lock.withLock { pendingKbps = nil; lastRequest = request; restartsInARow = 0 }
        enqueue { [self] in await start(request, generation: gen) }
    }

    /// Stops capture. `notify` false is for when there is no host left to tell. Main thread.
    public func stop(reason: String, notify: Bool = true) {
        let gen = nextGeneration()
        lock.withLock { lastRequest = nil }
        enqueue { [self] in
            guard isLatest(gen) else { return }
            teardown()
            if notify { onEvent?(["e": "capture-stopped", "reason": reason]) }
        }
    }

    public func keyframe() { lock.withLock { current }?.keyframe() }

    public func setBitrate(kbps: Int) {
        let s = lock.withLock { () -> CaptureSession? in pendingKbps = kbps; return current }
        s?.setBitrate(kbps: kbps)
    }

    /// How loud the game's sound is in what is sent: 0 to 1.5. Any thread.
    public func setVolume(_ v: Double) {
        let clamped = v.isFinite ? min(max(v, 0), AudioLevels.maxStream) : 1
        let s = lock.withLock { () -> CaptureSession? in volume = clamped; return current }
        s?.setVolume(clamped)
    }

    /// Calls `done` (on any thread) once every command queued so far has finished. Main thread.
    public func whenSettled(_ done: @escaping () -> Void) {
        let pending = chain
        Task { await pending?.value; done() }
    }

    // MARK: internals

    private func enqueue(_ op: @escaping () async -> Void) {
        let previous = chain
        chain = Task { await previous?.value; await op() }
    }

    private func nextGeneration() -> Int { lock.withLock { generation += 1; return generation } }
    private func isLatest(_ gen: Int) -> Bool { lock.withLock { gen == generation } }

    private func start(_ request: CaptureRequest, generation gen: Int) async {
        guard isLatest(gen) else { return }
        if let cur = lock.withLock({ current }), cur.request.device == request.device, cur.request.pi == request.pi,
           cur.request.audioDevice == request.audioDevice,
           cur.request.audio == request.audio, cur.request.high == request.high {
            if cur.request.maxEdge == request.maxEdge && cur.request.fps == min(request.fps, max(1, cur.sourceFps)) {
                // Same picture: take the new bitrate (and detail cap), and a keyframe so whoever asked can start.
                cur.setBitrate(kbps: request.kbps)
                if cur.request.maxQP != request.maxQP { cur.setMaxQP(request.maxQP) }
                cur.keyframe()
                emitStarted(cur)
                return
            }
            do {
                try cur.resize(maxEdge: request.maxEdge, kbps: request.kbps, fps: request.fps, maxQP: request.maxQP)
                log("capture now \(cur.width)x\(cur.height), \(cur.request.fps) fps, \(request.kbps) kbit/s")
                emitStarted(cur)
                return
            } catch {
                log("resize didn't work (\(error)); capture starts over")
            }
        }
        teardown()
        let s: CaptureSession
        do {
            s = try await Self.open(request, synthetic: synthetic, videoQueue: videoQueue, audioQueue: audioQueue, log: log)
        } catch {
            log("capture didn't start: \(error)")
            onEvent?(["e": "capture-error", "code": Self.errorCode(error), "message": Self.message(error)])
            return
        }
        guard isLatest(gen) else { s.stop(); return }
        s.canSend = { [weak self] in self?.canSendVideo() ?? false }
        s.onVideo = { [weak self] frame in self?.onVideo?(frame) }
        s.onAudio = { [weak self] pts, packet in self?.onAudio?(pts, packet) }
        s.onFailure = { [weak self, weak s] error in
            DispatchQueue.main.async { if let self, let s { self.failed(s, error) } }
        }
        do {
            try s.start()
        } catch {
            s.stop()
            log("capture didn't start: \(error)")
            onEvent?(["e": "capture-error", "code": Self.errorCode(error), "message": Self.message(error)])
            return
        }
        let (kbps, vol) = lock.withLock { () -> (Int?, Double) in current = s; startedAt = Date(); return (pendingKbps, volume) }
        s.setVolume(vol)
        if let kbps { s.setBitrate(kbps: kbps) }
        log("capturing \(s.deviceName): \(s.width)x\(s.height), \(s.request.fps) fps, \(request.kbps) kbit/s, sound \(request.audio ? "on" : "off")")
        emitStarted(s)
    }

    /// Opening a capture card blocks for a moment: off the main thread.
    private static func open(_ r: CaptureRequest, synthetic: Bool, videoQueue: DispatchQueue, audioQueue: DispatchQueue,
                             log: @escaping (String) -> Void) async throws -> CaptureSession {
        try await withCheckedThrowingContinuation { cont in
            DispatchQueue.global(qos: .userInitiated).async {
                do { cont.resume(returning: try CaptureSession(request: r, synthetic: synthetic, videoQueue: videoQueue,
                                                               audioQueue: audioQueue, log: log)) }
                catch { cont.resume(throwing: error) }
            }
        }
    }

    private func teardown() {
        guard let s = lock.withLock({ () -> CaptureSession? in defer { current = nil }; return current }) else { return }
        s.stop()
    }

    /// The card stopped by itself (unplugged, or a runtime error): try again a few times, then tell the host.
    private func failed(_ session: CaptureSession, _ error: Error) {
        enqueue { [self] in
            guard lock.withLock({ current === session }) else { return }
            log("macOS stopped the capture: \(error)")
            teardown()
            let retry = lock.withLock { () -> (CaptureRequest, Int)? in
                guard let r = lastRequest else { return nil }
                if Date().timeIntervalSince(startedAt) > 10 { restartsInARow = 0 }
                guard restartsInARow < Self.maxRestarts else { return nil }
                restartsInARow += 1
                return (r, generation)
            }
            if let (request, gen) = retry {
                log("capture retry \(lock.withLock { restartsInARow })/\(Self.maxRestarts)")
                try? await Task.sleep(nanoseconds: 1_000_000_000)
                await start(request, generation: gen)
                return
            }
            onEvent?(["e": "capture-error", "code": Self.errorCode(error), "message": Self.message(error)])
            onEvent?(["e": "capture-stopped", "reason": "error"])
        }
    }

    private func emitStarted(_ s: CaptureSession) {
        onEvent?(["e": "capture-started", "width": s.width, "height": s.height, "fps": s.request.fps, "profile": s.profileName,
                  "device": s.deviceName])
    }

    static func errorCode(_ error: Error) -> String {
        switch error as? CardError {
        case .noPermission?: return "no-camera-permission"
        case .noDevice?: return "no-capture-card"
        case .onPi(let code, _)?: return code
        default: return "capture-failed"
        }
    }

    static func message(_ error: Error) -> String {
        switch error as? CardError {
        case .noPermission?: return "The Mac hasn't let Farplay use the capture card yet. Turn on Camera for Farplay in Setup."
        case .noDevice?: return "The Mac doesn't see a capture card. Check its USB cable."
        case .onPi(_, let why)?: return why
        default: return "The Mac couldn't get a picture from the capture card: \((error as? CardError)?.description ?? (error as NSError).localizedDescription)"
        }
    }
}
