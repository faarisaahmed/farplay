// What the host needs to know about the Mac, watched and reported as events: permissions and capture devices. Also
// power assertions. Nothing here ever shows a permission prompt except `request`, which only runs when the host asks
// (the owner pressed a button in Setup).
import AppKit
import AVFoundation
import IOKit.pwr_mgt
import FarplayCore
import FarplayMedia

/// A capture card is a camera and a microphone to macOS: those are the only two permissions Farplay needs.
struct Permissions: Equatable {
    var camera: Bool
    var microphone: Bool

    var json: [String: Any] { ["camera": camera, "microphone": microphone] }

    /// The synthetic source needs neither, so in that test mode they count as granted.
    static func current(synthetic: Bool) -> Permissions {
        Permissions(camera: synthetic || AVCaptureDevice.authorizationStatus(for: .video) == .authorized,
                    microphone: synthetic || AVCaptureDevice.authorizationStatus(for: .audio) == .authorized)
    }

    /// Forgets what macOS remembers about this permission for Farplay, then asks again. Fixes a switch that shows on in
    /// System Settings but belongs to an older copy of Farplay.
    static func reset(_ which: String) -> Bool {
        let service: String
        switch which {
        case "camera": service = "Camera"
        case "microphone": service = "Microphone"
        default: return false
        }
        let p = Process()
        p.executableURL = URL(fileURLWithPath: "/usr/bin/tccutil")
        p.arguments = ["reset", service, Bundle.main.bundleIdentifier ?? "io.github.faarisaahmed.farplay"]
        p.standardOutput = FileHandle.nullDevice
        p.standardError = FileHandle.nullDevice
        do { try p.run(); p.waitUntilExit() } catch { return false }
        Log.shared.info("macOS forgot the \(which) permission (tccutil exit \(p.terminationStatus)); requesting it fresh")
        request(which)
        return p.terminationStatus == 0
    }

    /// Shows macOS's own prompt the first time; once it has been answered, opens the page in System Settings.
    static func request(_ which: String) {
        let media: AVMediaType
        let anchor: String
        switch which {
        case "camera": media = .video; anchor = "Privacy_Camera"
        case "microphone": media = .audio; anchor = "Privacy_Microphone"
        default:
            Log.shared.warn("request-permission: Farplay has no \"\(which)\" permission to ask for")
            return
        }
        if AVCaptureDevice.authorizationStatus(for: media) == .notDetermined {
            AVCaptureDevice.requestAccess(for: media) { ok in Log.shared.info("\(which) access \(ok ? "allowed" : "declined") in macOS's prompt") }
        } else if let url = URL(string: "x-apple.systempreferences:com.apple.preference.security?\(anchor)") {
            NSWorkspace.shared.open(url)
        }
    }
}

/// Polls permissions (every 3 s) and listens for capture devices coming and going. Each change becomes an event for
/// the host. Main thread.
final class SystemWatch {
    var onPermissions: ((Permissions) -> Void)?
    var onDevices: (([String: Any]) -> Void)?

    private let synthetic: Bool
    private var timers: [Timer] = []
    private var observers: [NSObjectProtocol] = []
    private(set) var permissions: Permissions
    private var devicesCheck: DispatchWorkItem?

    init(synthetic: Bool) {
        self.synthetic = synthetic
        permissions = Permissions.current(synthetic: synthetic)
    }

    /// Every video and audio input, for Setup's capture card choice.
    var devices: [String: Any] {
        ["video": CaptureDevices.listVideo(synthetic: synthetic).map(\.json),
         "audio": CaptureDevices.listAudio(synthetic: synthetic).map(\.json)]
    }

    func start() {
        let p = Timer(timeInterval: 3, repeats: true) { [weak self] _ in self?.checkPermissions() }
        RunLoop.main.add(p, forMode: .common)
        timers.append(p)
        guard !synthetic else { return }
        for name in [NSNotification.Name.AVCaptureDeviceWasConnected, .AVCaptureDeviceWasDisconnected] {
            observers.append(NotificationCenter.default.addObserver(forName: name, object: nil, queue: .main) { [weak self] _ in
                self?.devicesChanged()
            })
        }
    }

    func stop() {
        timers.forEach { $0.invalidate() }
        timers = []
        observers.forEach(NotificationCenter.default.removeObserver)
        observers = []
    }

    func checkPermissions(force: Bool = false) {
        let now = Permissions.current(synthetic: synthetic)
        if force || now != permissions {
            permissions = now
            onPermissions?(now)
        }
    }

    /// Devices come and go in bursts (a card is a video and an audio device); look once things have settled.
    private func devicesChanged() {
        devicesCheck?.cancel()
        let work = DispatchWorkItem { [weak self] in
            guard let self else { return }
            self.onDevices?(self.devices)
        }
        devicesCheck = work
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.5, execute: work)
    }
}

/// Power assertions: "Prevent Sleep" stops idle system sleep, and so does a session (the game is captured from the
/// card, so the Mac's own display may sleep). Main thread.
final class Power {
    private var awake: IOPMAssertionID = 0
    private var display: IOPMAssertionID = 0

    var keepingAwake: Bool { awake != 0 }
    var holdingDisplay: Bool { display != 0 }

    func setKeepAwake(_ on: Bool) {
        if on && awake == 0 {
            let r = IOPMAssertionCreateWithName(kIOPMAssertionTypePreventUserIdleSystemSleep as CFString,
                                                IOPMAssertionLevel(kIOPMAssertionLevelOn),
                                                "Farplay: Prevent Sleep is on, so the Switch stays reachable" as CFString, &awake)
            if r != kIOReturnSuccess { Log.shared.warn("Prevent Sleep didn't take (IOReturn \(r))"); awake = 0 }
        } else if !on && awake != 0 {
            IOPMAssertionRelease(awake)
            awake = 0
        }
    }

    func setSessionActive(_ on: Bool) {
        if on && display == 0 {
            let r = IOPMAssertionCreateWithName(kIOPMAssertionTypePreventUserIdleSystemSleep as CFString,
                                                IOPMAssertionLevel(kIOPMAssertionLevelOn),
                                                "Farplay: a game is streaming" as CFString, &display)
            if r != kIOReturnSuccess { Log.shared.warn("couldn't hold off sleep during the game (IOReturn \(r))"); display = 0 }
        } else if !on && display != 0 {
            IOPMAssertionRelease(display)
            display = 0
        }
    }

    func releaseAll() {
        setKeepAwake(false)
        setSessionActive(false)
    }
}
