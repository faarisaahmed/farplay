// The game's picture and sound from a USB capture card (any UVC video device and its USB audio), with AVFoundation.
// A capture card is a "camera" to macOS, so Farplay needs the Camera permission for the picture and the Microphone
// permission for the sound; it never needs Screen Recording or Accessibility.
import Foundation
import AVFoundation
import CoreMedia
import CoreVideo
import FarplayCore

/// A video or audio input the owner can choose in Setup.
public struct CaptureDeviceInfo: Equatable {
    public let id: String
    public let name: String
    /// Our guess that this is a capture card (not a webcam or the Mac's own microphone).
    public let looksLikeCard: Bool

    public var json: [String: Any] { ["id": id, "name": name, "card": looksLikeCard] }
}

public enum CaptureDevices {
    /// The id the synthetic (test pattern) device goes by.
    public static let syntheticID = "farplay-test-pattern"

    /// Words that capture cards (and the chips inside them) put in their names. Webcams, the Mac's own camera and
    /// microphone, and phones used as cameras never count as one.
    static let cardWords = ["capture", "hdmi", "usb video", "usb3", "ms2130", "ms2109", "macrosilicon", "cam link",
                            "elgato", "ugreen", "hagibis", "guermok", "avermedia", "game", "usb digital audio", "uvc"]
    static let notCardWords = ["facetime", "iphone", "ipad", "continuity", "built-in", "macbook", "display camera",
                               "studio display", "desk view", "virtual", "obs"]

    public static func looksLikeCard(_ name: String) -> Bool {
        let n = name.lowercased()
        if notCardWords.contains(where: n.contains) { return false }
        return cardWords.contains(where: n.contains)
    }

    static func videoDevices() -> [AVCaptureDevice] {
        var types: [AVCaptureDevice.DeviceType] = [.builtInWideAngleCamera]
        if #available(macOS 14.0, *) { types.append(.external) } else { types.append(.externalUnknown) }
        return AVCaptureDevice.DiscoverySession(deviceTypes: types, mediaType: .video, position: .unspecified).devices
    }

    static func audioDevices() -> [AVCaptureDevice] {
        var types: [AVCaptureDevice.DeviceType] = []
        if #available(macOS 14.0, *) { types += [.microphone, .external] } else { types += [.builtInMicrophone, .externalUnknown] }
        return AVCaptureDevice.DiscoverySession(deviceTypes: types, mediaType: .audio, position: .unspecified).devices
    }

    public static func listVideo(synthetic: Bool) -> [CaptureDeviceInfo] {
        if synthetic { return [CaptureDeviceInfo(id: syntheticID, name: "Test pattern", looksLikeCard: true)] }
        return videoDevices().map { CaptureDeviceInfo(id: $0.uniqueID, name: $0.localizedName, looksLikeCard: looksLikeCard($0.localizedName)) }
    }

    public static func listAudio(synthetic: Bool) -> [CaptureDeviceInfo] {
        if synthetic { return [CaptureDeviceInfo(id: syntheticID, name: "Test tone", looksLikeCard: true)] }
        return audioDevices().map { CaptureDeviceInfo(id: $0.uniqueID, name: $0.localizedName, looksLikeCard: looksLikeCard($0.localizedName)) }
    }

    /// The video device to use: the one asked for if it is plugged in, else the only thing that looks like a capture
    /// card. Never the Mac's own camera by itself: nobody wants their face streamed by accident.
    static func video(_ wanted: String?) -> AVCaptureDevice? {
        let all = videoDevices()
        if let w = wanted, let d = all.first(where: { $0.uniqueID == w }) { return d }
        return all.first { looksLikeCard($0.localizedName) }
    }

    /// The capture card's own sound: the audio device asked for, else one from the same USB device (same model, or
    /// the same name), else one that looks like a capture card. Never the Mac's microphone by itself.
    static func audio(_ wanted: String?, for video: AVCaptureDevice?) -> AVCaptureDevice? {
        let all = audioDevices()
        if let w = wanted, let d = all.first(where: { $0.uniqueID == w }) { return d }
        if let v = video {
            if let d = all.first(where: { $0.modelID == v.modelID && !v.modelID.isEmpty }) { return d }
            if let d = all.first(where: { $0.localizedName == v.localizedName }) { return d }
        }
        return all.first { looksLikeCard($0.localizedName) }
    }

    /// Picks the device format to capture in: as close to 1920x1080 as there is (never smaller than needed), at the
    /// highest frame rate up to `fps`, uncompressed rather than MJPEG (decoding MJPEG costs time on every frame).
    static func bestFormat(_ d: AVCaptureDevice, fps: Int) -> (AVCaptureDevice.Format, AVFrameRateRange?, Double)? {
        var best: (AVCaptureDevice.Format, AVFrameRateRange?, Double, Double)?
        for f in d.formats {
            let dims = CMVideoFormatDescriptionGetDimensions(f.formatDescription)
            let range = f.videoSupportedFrameRateRanges.max { $0.maxFrameRate < $1.maxFrameRate }
            let usable = min(range?.maxFrameRate ?? 0, Double(fps))
            let sub = CMFormatDescriptionGetMediaSubType(f.formatDescription)
            let compressed = sub == kCMVideoCodecType_JPEG || sub == kCMVideoCodecType_JPEG_OpenDML || sub == 0x646d_6231 // 'dmb1'
            // Score: frame rate first (up to what was asked), then 1080p, then not compressed.
            var score = usable * 1000
            score -= abs(Double(dims.height) - 1080) * (dims.height < 1080 ? 2 : 1)
            if compressed { score -= 500 }
            if best == nil || score > best!.3 { best = (f, range, usable, score) }
        }
        return best.map { ($0.0, $0.1, $0.2) }
    }

    /// The frame duration to ask for: 1/fps, kept inside what the range allows. Cards report rates like 60.0002
    /// (a UVC interval of 166666 × 100 ns) as a single-value range, and AVFoundation throws an Objective-C exception
    /// (a crash, Swift can't catch it) for any duration outside the range, so a plain 1/60 s is not safe.
    static func frameDuration(fps: Double, in range: AVFrameRateRange) -> CMTime {
        let wanted = CMTime(value: 1_000_000, timescale: CMTimeScale(fps * 1_000_000))
        return CMTimeClampToRange(wanted, range: CMTimeRange(start: range.minFrameDuration, end: range.maxFrameDuration))
    }

    /// Sound as 48 kHz interleaved stereo floats (mono is copied to both sides, extra channels are dropped).
    public static func interleavedFloat32(from sb: CMSampleBuffer) -> [Float]? {
        guard let fd = CMSampleBufferGetFormatDescription(sb),
              let asbd = CMAudioFormatDescriptionGetStreamBasicDescription(fd)?.pointee,
              asbd.mFormatFlags & kAudioFormatFlagIsFloat != 0, asbd.mBitsPerChannel == 32 else { return nil }
        let frames = CMSampleBufferGetNumSamples(sb)
        let ch = Int(asbd.mChannelsPerFrame)
        guard frames > 0, ch > 0 else { return nil }
        var needed = 0
        CMSampleBufferGetAudioBufferListWithRetainedBlockBuffer(sb, bufferListSizeNeededOut: &needed, bufferListOut: nil,
                                                                bufferListSize: 0, blockBufferAllocator: nil,
                                                                blockBufferMemoryAllocator: nil, flags: 0, blockBufferOut: nil)
        guard needed > 0 else { return nil }
        let raw = UnsafeMutableRawPointer.allocate(byteCount: needed, alignment: 16)
        defer { raw.deallocate() }
        let abl = raw.bindMemory(to: AudioBufferList.self, capacity: 1)
        var block: CMBlockBuffer?
        guard CMSampleBufferGetAudioBufferListWithRetainedBlockBuffer(sb, bufferListSizeNeededOut: nil, bufferListOut: abl,
                                                                      bufferListSize: needed, blockBufferAllocator: nil,
                                                                      blockBufferMemoryAllocator: nil,
                                                                      flags: kCMSampleBufferFlag_AudioBufferList_Assure16ByteAlignment,
                                                                      blockBufferOut: &block) == noErr else { return nil }
        let list = UnsafeMutableAudioBufferListPointer(abl)
        var out = [Float](repeating: 0, count: frames * 2)
        if asbd.mFormatFlags & kAudioFormatFlagIsNonInterleaved != 0 {
            for c in 0..<2 {
                let src = min(c, list.count - 1)
                guard src >= 0, let p = list[src].mData?.assumingMemoryBound(to: Float.self) else { continue }
                let n = min(frames, Int(list[src].mDataByteSize) / 4)
                for i in 0..<n { out[i * 2 + c] = p[i] }
            }
        } else if let p = list[0].mData?.assumingMemoryBound(to: Float.self) {
            let n = min(frames, Int(list[0].mDataByteSize) / 4 / ch)
            for i in 0..<n {
                out[i * 2] = p[i * ch]
                out[i * 2 + 1] = p[i * ch + min(1, ch - 1)]
            }
        }
        return out
    }
}

public enum CardError: Error, CustomStringConvertible {
    case noDevice
    case noPermission
    case cannotUse(String)
    /// Something about a card plugged into the Pi, already in words for the player. `code` is the protocol's.
    case onPi(code: String, String)

    public var description: String {
        switch self {
        case .noDevice: return "no capture card is plugged in"
        case .noPermission: return "Farplay isn't allowed to use the camera (the capture card)"
        case .cannotUse(let why): return why
        case .onPi(_, let why): return why
        }
    }
}

/// One running AVCaptureSession on a capture card. Pictures arrive on the video queue already scaled to the size
/// the encoder wants (AVFoundation scales for free on the way out), sound on the audio queue.
final class CardCapturer: NSObject, CaptureSource, AVCaptureVideoDataOutputSampleBufferDelegate, AVCaptureAudioDataOutputSampleBufferDelegate,
                          @unchecked Sendable {
    var onVideo: ((CVPixelBuffer, UInt64) -> Void)?
    var onAudio: (([Float], UInt64) -> Void)?
    var onStop: ((Error) -> Void)?
    var log: (String) -> Void = { _ in }

    private let session = AVCaptureSession()
    private let videoOut = AVCaptureVideoDataOutput()
    private let audioOut = AVCaptureAudioDataOutput()
    private let videoQueue: DispatchQueue
    private let audioQueue: DispatchQueue
    private var observers: [NSObjectProtocol] = []
    private var device: AVCaptureDevice?
    private(set) var deviceName = ""
    /// The picture's size as the card delivers it, before scaling.
    private(set) var sourceWidth = 1920
    private(set) var sourceHeight = 1080
    private(set) var frameRate: Double = 60

    init(videoQueue: DispatchQueue, audioQueue: DispatchQueue) {
        self.videoQueue = videoQueue
        self.audioQueue = audioQueue
    }

    /// Opens the card and works out its size. Call before start().
    func open(video wanted: String?, audio wantedAudio: String?, withAudio: Bool, fps: Int) throws {
        guard AVCaptureDevice.authorizationStatus(for: .video) == .authorized else { throw CardError.noPermission }
        guard let device = CaptureDevices.video(wanted) else { throw CardError.noDevice }
        deviceName = device.localizedName
        self.device = device
        session.beginConfiguration()
        defer { session.commitConfiguration() }
        let input: AVCaptureDeviceInput
        do { input = try AVCaptureDeviceInput(device: device) } catch { throw CardError.cannotUse("Couldn't open \(device.localizedName): \(error.localizedDescription)") }
        guard session.canAddInput(input) else { throw CardError.cannotUse("Couldn't use \(device.localizedName).") }
        session.addInput(input)
        if let (format, range, rate) = CaptureDevices.bestFormat(device, fps: fps) {
            do {
                try device.lockForConfiguration()
                device.activeFormat = format
                if rate > 0, let range {
                    let d = CaptureDevices.frameDuration(fps: rate, in: range)
                    device.activeVideoMinFrameDuration = d
                    device.activeVideoMaxFrameDuration = d
                }
                device.unlockForConfiguration()
                frameRate = rate
            } catch {
                log("could not choose the capture card's format: \(error)")
            }
        }
        let dims = CMVideoFormatDescriptionGetDimensions(device.activeFormat.formatDescription)
        if dims.width > 0 && dims.height > 0 { sourceWidth = Int(dims.width); sourceHeight = Int(dims.height) }
        videoOut.alwaysDiscardsLateVideoFrames = true
        videoOut.setSampleBufferDelegate(self, queue: videoQueue)
        guard session.canAddOutput(videoOut) else { throw CardError.cannotUse("Couldn't read pictures from \(device.localizedName).") }
        session.addOutput(videoOut)

        if withAudio, AVCaptureDevice.authorizationStatus(for: .audio) == .authorized,
           let mic = CaptureDevices.audio(wantedAudio, for: device),
           let ain = try? AVCaptureDeviceInput(device: mic), session.canAddInput(ain) {
            session.addInput(ain)
            audioOut.audioSettings = [
                AVFormatIDKey: kAudioFormatLinearPCM, AVSampleRateKey: 48_000, AVNumberOfChannelsKey: 2,
                AVLinearPCMBitDepthKey: 32, AVLinearPCMIsFloatKey: true, AVLinearPCMIsNonInterleaved: false,
            ]
            audioOut.setSampleBufferDelegate(self, queue: audioQueue)
            if session.canAddOutput(audioOut) { session.addOutput(audioOut); log("sound from \(mic.localizedName)") }
        } else if withAudio {
            log("no sound: \(AVCaptureDevice.authorizationStatus(for: .audio) == .authorized ? "no audio device for the capture card" : "Microphone permission not given")")
        }

        observers.append(NotificationCenter.default.addObserver(forName: .AVCaptureDeviceWasDisconnected, object: device,
                                                                queue: nil) { [weak self] _ in
            self?.onStop?(CardError.cannotUse("The capture card was unplugged."))
        })
        observers.append(NotificationCenter.default.addObserver(forName: .AVCaptureSessionRuntimeError, object: session,
                                                                queue: nil) { [weak self] n in
            let e = n.userInfo?[AVCaptureSessionErrorKey] as? Error
            self?.onStop?(e ?? CardError.cannotUse("The capture card stopped."))
        })
    }

    /// The size pictures come out at (AVFoundation scales them).
    func setOutputSize(width: Int, height: Int) {
        videoOut.videoSettings = [
            kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange,
            kCVPixelBufferWidthKey as String: width,
            kCVPixelBufferHeightKey as String: height,
        ]
    }

    func start() {
        session.startRunning()
        // What the card really runs at once the session has started (it can differ from what open() chose).
        if let d = device {
            let dims = CMVideoFormatDescriptionGetDimensions(d.activeFormat.formatDescription)
            let dur = d.activeVideoMinFrameDuration
            let rate = dur.isValid && dur.seconds > 0 ? 1 / dur.seconds : 0
            log(String(format: "capture card running at %dx%d, %.2f fps (%@)", dims.width, dims.height, rate,
                       String(describing: d.activeFormat.formatDescription.mediaSubType)))
        }
    }

    func stop() {
        observers.forEach(NotificationCenter.default.removeObserver)
        observers = []
        videoOut.setSampleBufferDelegate(nil, queue: nil)
        audioOut.setSampleBufferDelegate(nil, queue: nil)
        if session.isRunning { session.stopRunning() }
    }

    func captureOutput(_ output: AVCaptureOutput, didOutput sb: CMSampleBuffer, from connection: AVCaptureConnection) {
        if output === videoOut {
            guard let pb = CMSampleBufferGetImageBuffer(sb) else { return }
            // Arrival time on the host clock: the picture is as new as it is now, whatever the card stamped it.
            onVideo?(pb, hostMicros())
        } else {
            guard let pcm = CaptureDevices.interleavedFloat32(from: sb) else { return }
            onAudio?(pcm, micros(CMSampleBufferGetPresentationTimeStamp(sb)) ?? hostMicros())
        }
    }
}
