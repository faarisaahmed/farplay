// Farplay.app's brain: starts the host process (and restarts it if it dies), turns its commands into capture, menu,
// power and notification changes, and reports what happens on the Mac back to it as events.
// docs/PROTOCOL.md, "App ⇄ host process (IPC)". Main thread unless noted.
import AppKit
import FarplayCore
import FarplayMedia

final class AppController: NSObject, NSApplicationDelegate, @unchecked Sendable {
    let options: Options
    private let bundled = AppPaths.isBundled
    private let capture: CaptureController
    private let power = Power()
    private let watch: SystemWatch
    private var menu: StatusMenu?
    private var notifier: Notifier?

    /// The running host and its pipe. `link` is read from capture threads, so it sits behind a lock.
    private var host: HostProcess?
    private let linkLock = NSLock()
    private var link: HostProcess?
    private var restarts = 0
    private var restartTimer: DispatchWorkItem?
    private var lastHostStatus: Int32?

    private var sessionViewer: String?
    private var sessionActive = false
    private var shuttingDown = false
    private var signalSources: [DispatchSourceSignal] = []
    /// App Nap would otherwise throttle a menu bar app with no windows: timers fire minutes late, sign-ins answer
    /// slowly and capture stutters. Held for the app's whole life; it still lets the Mac sleep.
    private var awakeActivity: NSObjectProtocol?
    /// Held while someone is playing, so the system treats capture and encoding as latency critical.
    private var sessionActivity: NSObjectProtocol?

    /// Above this many bytes waiting for the host, video frames are dropped (and a keyframe follows once it
    /// catches up) instead of queueing up seconds of delay.
    static let videoBacklogLimit = 4 << 20

    /// Test runs never change the login item or move the app to the Trash, unless explicitly allowed.
    private var systemChangesAllowed: Bool {
        options.allowSystemChanges ||
            (bundled && !options.noUI && !options.synthetic && ProcessInfo.processInfo.environment["FARPLAY_TEST"] != "1")
    }

    init(options: Options) {
        self.options = options
        capture = CaptureController(synthetic: options.synthetic)
        watch = SystemWatch(synthetic: options.synthetic)
        super.init()
    }

    // MARK: lifecycle

    func applicationDidFinishLaunching(_ notification: Notification) {
        Log.shared.info("launching Farplay \(AppPaths.appVersion) as pid \(getpid()) from \(bundled ? Bundle.main.bundlePath : "a bare binary")"
            + "\(options.synthetic ? " [test pattern]" : "")\(options.noUI ? " [no menu bar]" : "")")
        if !options.ignored.isEmpty { Log.shared.info("unrecognised launch arguments, skipped: \(options.ignored.joined(separator: " "))") }
        awakeActivity = ProcessInfo.processInfo.beginActivity(
            options: [.userInitiatedAllowingIdleSystemSleep], reason: "Ready for a player to sign in and start a game")
        handleSignals()

        capture.onVideo = { [weak self] f in
            _ = self?.send(.video, IPC.videoPayload(keyframe: f.isKeyframe, ptsMicros: f.ptsMicros, annexB: f.annexB))
        }
        capture.onAudio = { [weak self] pts, packet in _ = self?.send(.audio, IPC.audioPayload(ptsMicros: pts, packet: packet)) }
        capture.onEvent = { [weak self] e in self?.sendEvent(e) }
        capture.canSendVideo = { [weak self] in
            guard let self, let w = self.currentLink()?.writer else { return false }
            return w.pendingBytes < Self.videoBacklogLimit
        }
        capture.log = { Log.shared.info($0) }

        watch.onPermissions = { [weak self] p in self?.sendEvent(["e": "permissions"].merging(p.json) { a, _ in a }) }
        watch.onDevices = { [weak self] d in self?.sendEvent(["e": "devices"].merging(d) { a, _ in a }) }
        watch.start()

        if !options.noUI {
            let m = StatusMenu()
            m.onAction = { [weak self] a in self?.sendEvent(["e": "menu", "action": a]) }
            m.onOpenURL = { [weak self] url in self?.open(url) }
            m.onQuit = { [weak self] in self?.shutDown() }
            menu = m
            if bundled { notifier = Notifier() }
        }
        startHost()
    }

    func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
        // Logging out or shutting down: stop the host properly first; shutDown() exits the process itself.
        shutDown()
        return .terminateLater
    }

    // MARK: the host process

    private func currentLink() -> HostProcess? { linkLock.withLock { link } }

    private func send(_ type: FrameType, _ payload: Data) -> Bool {
        currentLink()?.send(type, payload) ?? false
    }

    private func sendEvent(_ event: [String: Any]) {
        _ = send(.event, IPC.json(event))
    }

    private func startHost() {
        restartTimer = nil
        guard !shuttingDown else { return }
        let env = ProcessInfo.processInfo.environment
        guard let node = AppPaths.nodePath(options: options, environment: env) else {
            hostCouldNotStart("Farplay is missing Node.js. Reinstall Farplay to fix it.")
            return
        }
        guard let script = AppPaths.hostScript(options: options) else {
            hostCouldNotStart("Farplay is incomplete\(options.hostPath.map { ": \($0) not found" } ?? ""). Reinstall Farplay to fix it.")
            return
        }
        var environment = env
        environment["FARPLAY_APP_VERSION"] = AppPaths.appVersion
        let h = HostProcess(node: node, script: script)
        h.onFrame = { [weak self] type, payload in self?.received(type, payload) }
        h.onProtocolError = { [weak self, weak h] message in
            DispatchQueue.main.async {
                Log.shared.error("garbled message from the host (\(message)), so it gets a fresh start")
                if let h, self?.host === h { h.terminate() }
            }
        }
        h.onExit = { [weak self, weak h] status, ran in
            guard let self, let h, self.host === h else { return }
            self.hostExited(status: status, ran: ran)
        }
        do {
            try h.launch(environment: environment)
        } catch {
            hostCouldNotStart("Farplay didn't start properly: \(error.localizedDescription)")
            return
        }
        host = h
        linkLock.withLock { link = h }
        Log.shared.info("host is up as pid \(h.pid): \(node) \(script)")
        menu?.setProblem(nil)
        sendHello()
    }

    private func sendHello() {
        let v = ProcessInfo.processInfo.operatingSystemVersion
        let hello: [String: Any] = [
            "app": "Farplay",
            "version": AppPaths.appVersion,
            "ipc": IPC.version,
            "macos": "\(v.majorVersion).\(v.minorVersion).\(v.patchVersion)",
            "synthetic": options.synthetic,
            "permissions": watch.permissions.json,
            "devices": watch.devices,
            "loginItem": LoginItem.current(bundled: bundled),
        ]
        _ = send(.hello, IPC.json(hello))
    }

    private func hostCouldNotStart(_ message: String) {
        Log.shared.error(message)
        menu?.setProblem(message)
        scheduleRestart()
    }

    private func hostExited(status: Int32, ran: TimeInterval) {
        host = nil
        linkLock.withLock { link = nil }
        lastHostStatus = status
        // Everything the host had switched on goes with it; a new host starts from a clean slate and resends.
        capture.stop(reason: "host-exited", notify: false)
        endSession()
        power.setKeepAwake(false)
        if shuttingDown { return }
        if ran > 60 { restarts = 0 }
        menu?.setProblem("Farplay stopped unexpectedly. Starting it again…")
        scheduleRestart()
    }

    /// 1, 2, 4 ... 30 seconds between attempts; back to 1 s once a host has run for a minute.
    private func scheduleRestart() {
        guard !shuttingDown, restartTimer == nil else { return }
        let delay = min(30, pow(2, Double(restarts)))
        restarts += 1
        Log.shared.info("next host start in \(Int(delay)) s")
        let work = DispatchWorkItem { [weak self] in self?.startHost() }
        restartTimer = work
        DispatchQueue.main.asyncAfter(deadline: .now() + delay, execute: work)
    }

    /// Called on the reader thread.
    private func received(_ type: UInt8, _ payload: Data) {
        switch FrameType(rawValue: type) {
        case .command?:
            DispatchQueue.main.async { [weak self] in self?.handleCommand(payload) }
        default:
            Log.shared.warn("dropped unexpected frame type 0x\(String(type, radix: 16)) from the host")
        }
    }

    // MARK: commands

    private func handleCommand(_ payload: Data) {
        guard let cmd = IPC.parseObject(payload), let c = JSONValue.string(cmd["c"]) else {
            warn("command skipped: expected a JSON object with a \"c\" field")
            return
        }
        switch c {
        case "capture":
            // Only an explicit `on: true` starts capture; a malformed command must never switch it on.
            switch JSONValue.bool(cmd["on"]) {
            case true?:
                if let v = JSONValue.number(cmd["volume"]) { capture.setVolume(v) }
                capture.capture(CaptureRequest(command: cmd))
            case false?: capture.stop(reason: "requested")
            case nil: warn("capture command needs \"on\": true or false")
            }
        case "volume":
            if let v = JSONValue.number(cmd["volume"]) { capture.setVolume(v) } else { warn("volume command needs a number in \"volume\"") }
        case "devices":
            sendEvent(["e": "devices"].merging(watch.devices) { a, _ in a })
        case "keyframe":
            capture.keyframe()
        case "bitrate":
            if let kbps = JSONValue.int(cmd["kbps"]) { capture.setBitrate(kbps: kbps) } else { warn("bitrate command needs a number in \"kbps\"") }
        case "session":
            if JSONValue.bool(cmd["active"]) == true {
                startSession(viewer: JSONValue.string(cmd["viewer"]), route: JSONValue.string(cmd["route"]))
            } else {
                endSession()
            }
        case "status":
            menu?.update(status: cmd)
        case "notify":
            let title = JSONValue.string(cmd["title"]) ?? "Farplay"
            notify(title: title, body: JSONValue.string(cmd["body"]) ?? "")
        case "permissions":
            watch.checkPermissions(force: true)
        case "reset-permission":
            // Only the real app, never a test run: this changes what macOS remembers.
            let which = JSONValue.string(cmd["which"]) ?? ""
            guard systemChangesAllowed else {
                sendEvent(["e": "permission-reset", "which": which, "ok": false, "error": "Skipped: this is a test run."])
                return
            }
            let ok = Permissions.reset(which)
            sendEvent(["e": "permission-reset", "which": which, "ok": ok])
            DispatchQueue.main.asyncAfter(deadline: .now() + 1) { [weak self] in self?.watch.checkPermissions() }
        case "relaunch":
            // Quit and open again: macOS only gives a running app a fresh answer about Screen Recording after a restart.
            guard systemChangesAllowed, bundled else {
                sendEvent(["e": "relaunch", "ok": false, "error": "Skipped: this is a test run."])
                return
            }
            // Opens Farplay again once this process has really gone (stopping the host and capture can take a few
            // seconds): `open` while it is still running would only bring the old one forward.
            let p = Process()
            p.executableURL = URL(fileURLWithPath: "/bin/sh")
            p.arguments = ["-c", "i=0; while kill -0 \"$1\" 2>/dev/null && [ $i -lt 150 ]; do sleep 0.2; i=$((i+1)); done; " +
                           "/usr/bin/open \"$0\"", Bundle.main.bundlePath, String(ProcessInfo.processInfo.processIdentifier)]
            do {
                try p.run()
                Log.shared.info("quitting so the reopened copy can take over")
                shutDown()
            } catch {
                sendEvent(["e": "relaunch", "ok": false, "error": "\(error)"])
            }
        case "request-permission":
            // Never from a test run: it shows macOS's prompt or opens System Settings on the Mac running the tests.
            guard !options.synthetic, ProcessInfo.processInfo.environment["FARPLAY_TEST"] != "1" else {
                warn("test run: not asking macOS for a permission")
                return
            }
            Permissions.request(JSONValue.string(cmd["which"]) ?? "")
            // The answer can take a while; look again soon rather than at the next 3 s poll.
            DispatchQueue.main.asyncAfter(deadline: .now() + 1) { [weak self] in self?.watch.checkPermissions() }
        case "open-url":
            if let s = JSONValue.string(cmd["url"]), let url = URL(string: s) { open(url) } else { warn("open-url command has no usable url") }
        case "login-item":
            if let on = JSONValue.bool(cmd["on"]) {
                sendEvent(LoginItem.set(on, allowed: systemChangesAllowed, bundled: bundled))
            } else {
                warn("login-item command needs \"on\": true or false")
            }
        case "keep-awake":
            power.setKeepAwake(JSONValue.bool(cmd["on"]) == true)
        case "uninstall":
            uninstall()
        case "quit":
            shutDown()
        default:
            warn("no such command \"\(c)\"")
        }
    }

    /// A warning in the log, also sent to the host so it shows up in its log next to whatever caused it.
    private func warn(_ message: String) {
        Log.shared.warn(message)
        sendEvent(["e": "log", "level": "warn", "message": message])
    }

    private func startSession(viewer: String?, route: String?) {
        let isNew = !sessionActive || viewer != sessionViewer
        sessionActive = true
        sessionViewer = viewer
        power.setSessionActive(true)
        if sessionActivity == nil {
            sessionActivity = ProcessInfo.processInfo.beginActivity(
                options: [.userInitiatedAllowingIdleSystemSleep, .latencyCritical], reason: "Streaming a game")
        }
        menu?.setSession(viewer: viewer ?? "a device")
        if isNew {
            Log.shared.info("game session open: \(viewer ?? "unnamed device"), signed in by \(route ?? "an unknown route")")
            notify(title: "\(viewer ?? "Someone") started playing",
                   body: "Your Switch is streaming to them. To end it, click Farplay in the menu bar.")
        }
    }

    private func endSession() {
        guard sessionActive else { return }
        sessionActive = false
        sessionViewer = nil
        power.setSessionActive(false)
        if let a = sessionActivity { ProcessInfo.processInfo.endActivity(a); sessionActivity = nil }
        menu?.setSession(viewer: nil)
        Log.shared.info("game session closed")
    }

    private func notify(title: String, body: String) {
        if let notifier { notifier.show(title: title, body: body) } else { Log.shared.info("would notify: \(title) — \(body)") }
    }

    /// Only web pages: the host never needs to open anything else, so nothing else is allowed.
    private func open(_ url: URL) {
        guard let scheme = url.scheme?.lowercased(), scheme == "http" || scheme == "https" else {
            warn("open-url blocked for \(url.scheme ?? "a schemeless") link: web pages only")
            return
        }
        // --no-ui (how the tests run the app): no menu bar item, and no browser tabs either. Every test run starts
        // from an empty home, which the host takes as a first run and asks to open Setup: one dead tab per run in
        // the browser of whoever ran the tests.
        if options.noUI {
            Log.shared.info("--no-ui: leaving \(url.host ?? "the page") closed")
            return
        }
        NSWorkspace.shared.open(url)
    }

    private func uninstall() {
        Log.shared.info("uninstall requested")
        guard systemChangesAllowed && bundled else {
            warn("uninstall skipped, nothing deleted (\(bundled ? "this is a test run" : "only Farplay.app can remove itself"))")
            shutDown()
            return
        }
        _ = LoginItem.set(false, allowed: true, bundled: true)
        NSWorkspace.shared.recycle([Bundle.main.bundleURL]) { [weak self] _, error in
            if let error { Log.shared.error("Farplay.app didn't go to the Trash: \(error.localizedDescription)") }
            DispatchQueue.main.async { self?.shutDown() }
        }
    }

    // MARK: quitting

    /// Stops everything and exits: release power, stop capture, close the host's stdin, wait up to 2 s
    /// for it to exit, then terminate it. "Quit Farplay" in the menu, the `quit` command, logging out and SIGTERM all
    /// end here. Nothing special is sent first: the host treats the end of its input as "quit", and says goodbye to
    /// a connected viewer by itself.
    private func shutDown() {
        guard !shuttingDown else { return }
        shuttingDown = true
        Log.shared.info("shutting down")
        restartTimer?.cancel()
        watch.stop()
        menu?.remove()
        power.releaseAll()
        capture.stop(reason: "quit", notify: false)
        let finish: (Int32?) -> Void = { [weak self] status in
            guard let self else { exit(0) }
            if let status { self.lastHostStatus = status }
            // Give capture a moment to stop cleanly, but never hang on it.
            let done = DispatchSemaphore(value: 0)
            self.capture.whenSettled { done.signal() }
            _ = done.wait(timeout: .now() + 1)
            let code = self.options.exitWithHost ? (self.lastHostStatus ?? 1) : 0
            Log.shared.info("exiting with status \(code)")
            exit(code)
        }
        if let h = host {
            linkLock.withLock { link = nil }
            h.shutdown(timeout: 2, completion: finish)
        } else {
            finish(nil)
        }
    }

    private func handleSignals() {
        signal(SIGPIPE, SIG_IGN) // a dead host's pipe must not kill the app
        for sig in [SIGTERM, SIGINT, SIGHUP] {
            signal(sig, SIG_IGN)
            let s = DispatchSource.makeSignalSource(signal: sig, queue: .main)
            s.setEventHandler { [weak self] in
                Log.shared.info("signal \(sig) received")
                self?.shutDown()
            }
            s.resume()
            signalSources.append(s)
        }
    }
}
