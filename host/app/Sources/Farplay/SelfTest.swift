// `Farplay --selftest`: in-process checks of the pieces that don't need a host, a screen or permissions. Prints one
// PASS/FAIL line per check and exits non-zero if any failed. (Command Line Tools have no XCTest, so this is the
// unit-test suite.) Nothing here posts input, prompts for anything or touches the network.
import Foundation
import CoreGraphics
import CoreVideo
import AppKit
import VideoToolbox
import FarplayCore
import FarplayMedia

enum SelfTest {
    private static var passed = 0
    private static var failed = 0

    private static func check(_ name: String, _ ok: Bool, _ detail: @autoclosure () -> String = "") {
        if ok { passed += 1; print("PASS \(name)") } else { failed += 1; print("FAIL \(name)\(detail().isEmpty ? "" : ": " + detail())") }
    }

    static func run() -> Int32 {
        setvbuf(stdout, nil, _IOLBF, 0)
        ipcFraming()
        annexBConversion()
        h264Encode()
        opus()
        sizing()
        syntheticPattern()
        menuModel()
        print("selftest: \(passed) passed, \(failed) failed")
        return failed == 0 ? 0 : 1
    }

    // MARK: key map

    // MARK: IPC

    private static func ipcFraming() {
        var rng = SystemRandomNumberGenerator()
        let types: [FrameType] = [.hello, .video, .audio, .event, .command, .input, .mic]
        var sent: [(UInt8, Data)] = []
        var stream = Data()
        for i in 0..<200 {
            let t = types[i % types.count]
            let n = i == 7 ? 0 : Int.random(in: 0..<3000, using: &rng)
            let payload = Data((0..<n).map { _ in UInt8.random(in: 0...255, using: &rng) })
            sent.append((t.rawValue, payload))
            stream.append(IPC.frame(t, payload))
        }
        var parser = FrameParser()
        var got: [(UInt8, Data)] = []
        var off = 0
        do {
            while off < stream.count {
                let n = min(Int.random(in: 1...700, using: &rng), stream.count - off)
                got += try parser.push(stream.subdata(in: off..<(off + n))).map { ($0.type, $0.payload) }
                off += n
            }
        } catch {
            check("ipc framing round trip", false, "\(error)")
            return
        }
        let same = got.count == sent.count && zip(got, sent).allSatisfy { $0.0 == $1.0 && $0.1 == $1.1 }
        check("ipc framing round trip (200 frames, random chunks)", same && parser.buffered == 0, "got \(got.count) frames")

        let f = IPC.frame(.event, Data("{}".utf8))
        check("ipc frame header is u32 BE length of type+payload", [UInt8](f.prefix(5)) == [0, 0, 0, 3, 0x04])
        var tooBig = FrameParser(maxFrame: 100)
        var threw = false
        do { _ = try tooBig.push(Data([0, 0, 0, 200, 0x10])) } catch { threw = true }
        check("ipc parser rejects oversized frames", threw)
        var zero = FrameParser()
        threw = false
        do { _ = try zero.push(Data([0, 0, 0, 0])) } catch { threw = true }
        check("ipc parser rejects a zero-length frame", threw)
        var partial = FrameParser()
        let half = (try? partial.push(f.prefix(4))) ?? []
        let rest = (try? partial.push(f.dropFirst(4))) ?? []
        check("ipc parser waits for the rest of a frame", half.isEmpty && rest.count == 1)

        let v = IPC.videoPayload(keyframe: true, ptsMicros: 0x0102_0304_0506_0708, annexB: Data([0, 0, 0, 1, 0x65]))
        check("video payload: flags, u64 BE pts, Annex-B", [UInt8](v) == [1, 1, 2, 3, 4, 5, 6, 7, 8, 0, 0, 0, 1, 0x65])
        let a = IPC.audioPayload(ptsMicros: 20_000, packet: Data([0xfc, 1]))
        check("audio payload: u64 BE pts, packet", [UInt8](a) == [0, 0, 0, 0, 0, 0, 0x4e, 0x20, 0xfc, 1])
        let obj = IPC.parseObject(IPC.json(["e": "x", "n": 3, "url": "http://a/b"]))
        check("ipc json round trip (slashes unescaped)", JSONValue.string(obj?["e"]) == "x" && JSONValue.int(obj?["n"]) == 3
              && String(decoding: IPC.json(["u": "a/b"]), as: UTF8.self) == "{\"u\":\"a/b\"}")
        check("json booleans are not numbers", JSONValue.number(true as NSNumber) == nil && JSONValue.bool(true as NSNumber) == true
              && JSONValue.bool(1 as NSNumber) == nil)
    }

    // MARK: Annex-B

    private static func annexBConversion() {
        let sps = Data([0x67, 0x42, 0xc0, 0x1f, 0xaa]), pps = Data([0x68, 0xce, 0x3c, 0x80])
        // AVCC with 4-byte lengths: an AUD (dropped), an in-band SPS (dropped on keyframes), an IDR slice.
        var avcc = Data()
        for nal in [Data([0x09, 0xf0]), sps, Data([0x65, 1, 2, 3])] { avcc.appendBigEndian(UInt32(nal.count)); avcc.append(nal) }
        let key = AnnexB.fromAVCC(avcc, parameterSets: [sps, pps], nalLengthSize: 4, isKeyframe: true, ptsMicros: 1)
        check("annexb keyframe = SPS, PPS, IDR with start codes", key.nalTypes == [7, 8, 5]
              && key.annexB == Data([0, 0, 0, 1]) + sps + Data([0, 0, 0, 1]) + pps + Data([0, 0, 0, 1, 0x65, 1, 2, 3]))
        var avcc2 = Data()
        for nal in [Data([0x41, 9, 9]), Data([0x06, 5])] { avcc2.appendBigEndian(UInt16(nal.count)); avcc2.append(nal) }
        let p = AnnexB.fromAVCC(avcc2, parameterSets: [], nalLengthSize: 2, isKeyframe: false, ptsMicros: 2)
        check("annexb delta frame, 2-byte lengths", p.nalTypes == [1, 6] && AnnexB.split(p.annexB) == [Data([0x41, 9, 9]), Data([0x06, 5])])
        let truncated = AnnexB.fromAVCC(Data([0, 0, 0, 9, 0x65]), parameterSets: [], nalLengthSize: 4, isKeyframe: false, ptsMicros: 3)
        check("annexb stops at a truncated NAL unit", truncated.annexB.isEmpty)
    }

    private static func h264Encode() {
        let w = 640, h = 360
        let enc: H264Encoder
        do { enc = try H264Encoder(width: w, height: h, fps: 30, bitsPerSecond: 2_000_000) } catch {
            check("h264 encoder created", false, "\(error)")
            return
        }
        check("h264 encoder uses Constrained Baseline", enc.profile == (kVTProfileLevel_H264_ConstrainedBaseline_AutoLevel as String), enc.profile ?? "none")
        let high = try? H264Encoder(width: w, height: h, fps: 30, bitsPerSecond: 2_000_000, high: true)
        check("h264 encoder makes Constrained High when asked", high?.profile == (kVTProfileLevel_H264_ConstrainedHigh_AutoLevel as String),
              high?.profile ?? "none")
        high?.invalidate()
        let lock = NSLock()
        var frames: [EncodedFrame] = []
        enc.onFrame = { f in lock.withLock { frames.append(f) } }
        let t0 = Date()
        enc.warmUp(ptsMicros: 1)
        let warmMs = Date().timeIntervalSince(t0) * 1000
        check("h264 warm-up output is discarded", lock.withLock { frames.isEmpty })
        let src = SyntheticVideoSource(width: w, height: h)
        for i in 0..<12 {
            guard let pb = src.makeFrame(index: i) else { check("synthetic frame", false); return }
            enc.encode(pb, ptsMicros: UInt64(100_000 + i * 33_333), forceKeyframe: i == 0 || i == 6)
            usleep(5000)
        }
        enc.flush()
        let out = lock.withLock { frames }
        enc.invalidate()
        guard let first = out.first else { check("h264 produced frames", false); return }
        print("     (warm-up \(Int(warmMs)) ms, \(out.count) frames, first \(first.annexB.count) bytes)")
        check("h264 first frame is a keyframe: SPS, PPS, then IDR", first.isKeyframe && Array(first.nalTypes.prefix(3)) == [7, 8, 5], "\(first.nalTypes)")
        let units = AnnexB.split(first.annexB)
        let spsOK = units.first.map { $0.count >= 4 && $0[$0.startIndex + 1] == 66 && ($0[$0.startIndex + 2] & 0x40) != 0 } ?? false
        check("h264 SPS says Constrained Baseline (profile_idc 66, constraint_set1)", spsOK,
              units.first.map { [UInt8]($0.prefix(4)).map { String(format: "%02x", $0) }.joined() } ?? "no SPS")
        check("h264 Annex-B splits back into the reported NAL units", units.map { $0.first! & 0x1f } == first.nalTypes)
        let keyIdx = out.enumerated().filter { $0.element.isKeyframe }.map(\.offset)
        let forced = out.first { $0.ptsMicros == UInt64(100_000 + 6 * 33_333) }
        check("h264 forced keyframe honoured", forced?.isKeyframe == true && forced.map { Array($0.nalTypes.prefix(2)) == [7, 8] } == true, "keyframes at \(keyIdx)")
        let deltas = out.filter { !$0.isKeyframe }
        check("h264 delta frames carry no SPS/PPS", !deltas.isEmpty && deltas.allSatisfy { !$0.nalTypes.contains(7) && !$0.nalTypes.contains(8) && $0.nalTypes.contains(1) })
        check("h264 pts preserved and increasing", zip(out, out.dropFirst()).allSatisfy { $0.ptsMicros < $1.ptsMicros })
    }

    // MARK: Opus

    /// The viewer's microphone: packets in order are decoded and counted, late and repeated ones are dropped, and a
    /// dry run (every test) never opens a sound output.
    private static func opus() {
        let enc: OpusEncoder, dec: OpusDecoder
        do { enc = try OpusEncoder(); dec = try OpusDecoder() } catch { check("opus codec created", false, "\(error)"); return }
        let tone = ToneGenerator(frequency: 440, amplitude: 0.2)
        var packets: [Data] = []
        for _ in 0..<100 { packets += enc.encode(tone.next(frames: 480)) } // 10 ms pieces, like an uneven source
        check("opus: 1 s of audio gives 50 packets", packets.count == 50 && enc.lastStatus == 0, "\(packets.count) packets, status \(enc.lastStatus)")
        let tocs = packets.compactMap(OpusTOC.init)
        check("opus TOC: 20 ms, stereo, one frame per packet", tocs.count == packets.count && tocs.allSatisfy { $0.packetDurationTenthsMs == 200 && $0.stereo && $0.frameCountCode == 0 },
              tocs.prefix(3).map { "config \($0.config) \($0.mode) stereo \($0.stereo) code \($0.frameCountCode)" }.joined(separator: "; "))
        let sizes = packets.map(\.count)
        let bps = Double(sizes.dropFirst().reduce(0, +)) * 8 / (Double(sizes.count - 1) * 0.02)
        check("opus packet sizes and bitrate sane", sizes.allSatisfy { $0 > 10 && $0 < 1500 } && bps > 32_000 && bps < 96_000,
              "sizes \(sizes.min() ?? 0)-\(sizes.max() ?? 0), \(Int(bps)) bit/s")
        var pcm: [Float] = []
        for p in packets { pcm += dec.decode(p) }
        let left = stride(from: 9600, to: pcm.count, by: 2).map { pcm[$0] } // skip the first 100 ms (encoder delay)
        var crossings = 0
        for i in 1..<max(left.count, 1) where (left[i - 1] < 0) != (left[i] < 0) { crossings += 1 }
        let hz = Double(crossings) / 2 / (Double(left.count) / 48_000)
        let rms = (left.reduce(0) { $0 + Double($1 * $1) } / Double(max(left.count, 1))).squareRoot()
        // AudioToolbox's decoder trims a little of its own start-up delay, so allow up to one packet less.
        let frames = pcm.count / 2
        check("opus decodes back to the 440 Hz tone", frames <= 50 * 960 && frames >= 49 * 960 && abs(hz - 440) < 5 && abs(rms - 0.1414) < 0.035,
              "\(pcm.count / 2) frames, \(String(format: "%.1f", hz)) Hz, rms \(String(format: "%.3f", rms))")
    }

    // MARK: input

    // MARK: sizing and the synthetic source

    private static func sizing() {
        let cases: [((Int, Int, Int), (Int, Int))] = [
            ((2940, 1912, 1920), (1920, 1248)), ((2940, 1912, 4096), (2940, 1912)), ((1366, 768, 1280), (1280, 718)),
            ((3840, 2160, 2880), (2880, 1620)), ((1080, 1920, 1280), (720, 1280)), ((1, 1, 1280), (2, 2)),
        ]
        let wrong = cases.filter { CaptureSizing.outputSize(pixelWidth: $0.0.0, pixelHeight: $0.0.1, maxEdge: $0.0.2) != $0.1 }
        check("capture size: longest edge, aspect, even, never upscaled", wrong.isEmpty, "\(wrong)")
        let r = CaptureRequest(command: ["c": "capture", "on": true, "maxEdge": 99999, "fps": 0, "kbps": 0, "audio": false, "device": "abc"])
        check("capture request is clamped", r.maxEdge == 4096 && r.fps == 1 && r.kbps == 100 && !r.audio && r.device == "abc")
        check("capture request: a device id, or none", CaptureRequest(command: ["on": true]).device == nil
            && CaptureRequest(command: ["on": true, "device": ""]).device == nil
            && CaptureRequest(command: ["on": true, "device": 7]).device == nil)
        check("capture cards are told apart from cameras",
              CaptureDevices.looksLikeCard("USB3.0 Capture") && CaptureDevices.looksLikeCard("Hagibis UHC07 Video")
              && CaptureDevices.looksLikeCard("MS2130") && CaptureDevices.looksLikeCard("Cam Link 4K")
              && !CaptureDevices.looksLikeCard("FaceTime HD Camera") && !CaptureDevices.looksLikeCard("MacBook Pro Microphone")
              && !CaptureDevices.looksLikeCard("Faaris's iPhone Camera") && !CaptureDevices.looksLikeCard("OBS Virtual Camera"))
        // Sound levels: clamped, partly given commands keep the rest, junk is ignored.
        let lv = AudioLevels(command: ["speakers": 0, "stream": 9])
        check("sound levels: clamped to 0–1 (speakers) and 0–1.5 (sent)", lv.speakers == 0 && lv.stream == 1.5 && lv.quietSpeakers,
              "\(lv)")
        let kept = AudioLevels(command: ["stream": 0.5], base: AudioLevels(speakers: 0.3, stream: 1))
        check("sound levels: what a command leaves out is kept", kept.speakers == 0.3 && kept.stream == 0.5 && kept.quietSpeakers)
        check("sound levels: junk and full speakers", AudioLevels(command: ["speakers": "loud", "stream": -1]) == AudioLevels(speakers: 1, stream: 0)
              && !AudioLevels.normal.quietSpeakers)
        var stage = GainStage()
        var samples: [Float] = [0.5, -0.5, 0.5, -0.5]
        stage.apply(&samples)
        check("gain: 100% leaves the sound untouched", samples == [0.5, -0.5, 0.5, -0.5])
        stage.target = 0
        samples = [Float](repeating: 0.5, count: 8)
        stage.apply(&samples)
        check("gain: a new level glides in across the buffer, no click",
              samples.first! > 0.4 && samples.last! == 0 && zip(samples, samples.dropFirst()).allSatisfy { $0 >= $1 }, "\(samples)")
        stage.target = 1.5
        samples = [Float](repeating: 0.9, count: 64)
        stage.apply(&samples)
        let loud = samples.last!
        check("gain: louder than 100% bends towards full scale instead of clipping", loud > 0.9 && loud < 1 && GainStage.limit(-5) >= -1 && GainStage.limit(50) <= 1
              && GainStage.limit(0.5) == 0.5, "\(loud)")
    }

    private static func syntheticPattern() {
        let src = SyntheticVideoSource(width: 640, height: 360)
        guard let pb = src.makeFrame(index: 0x00A5_0F3C) else { check("synthetic frame", false); return }
        CVPixelBufferLockBaseAddress(pb, .readOnly)
        defer { CVPixelBufferUnlockBaseAddress(pb, .readOnly) }
        let y = CVPixelBufferGetBaseAddressOfPlane(pb, 0)!.assumingMemoryBound(to: UInt8.self)
        let block = SyntheticVideoSource.counterBlock(width: 640)
        var value: UInt32 = 0
        for bit in 0..<32 where y[8 * CVPixelBufferGetBytesPerRowOfPlane(pb, 0) + bit * block + block / 2] > 128 { value |= 1 << UInt32(bit) }
        check("synthetic pattern: 420v with a readable frame counter",
              CVPixelBufferGetPixelFormatType(pb) == kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange && value == 0x00A5_0F3C,
              String(format: "read 0x%08x", value))
        var stamp: UInt32 = 0
        for bit in 0..<32 where y[24 * CVPixelBufferGetBytesPerRowOfPlane(pb, 0) + bit * block + block / 2] > 128 { stamp |= 1 << UInt32(bit) }
        let now = UInt32(truncatingIfNeeded: Int64(Date().timeIntervalSince1970 * 1000))
        check("synthetic pattern: when it was made, in wall-clock milliseconds", now &- stamp < 1000, "\(now &- stamp) ms ago")
    }

    // MARK: the menu

    private static func menuModel() {
        typealias M = MenuModel
        func items(_ m: M) -> [String: (command: M.Command, enabled: Bool, checked: Bool?)] {
            var out: [String: (M.Command, Bool, Bool?)] = [:]
            for case let .item(title, command, enabled, checked, _, _) in m.entries { out[title] = (command, enabled, checked) }
            return out
        }
        let setup = "http://127.0.0.1:52100/?k=abc"
        let ready: [String: Any] = ["state": "ready", "text": "Ready: open faarisaahmed.github.io/farplay to connect",
                                    "macName": "amber-otter-4821", "setupUrl": setup,
                                    "settings": ["paused": false, "backupOn": false, "keepAwake": false, "loginItem": false]]
        var m = M(status: ready, viewer: nil, problem: nil)
        var i = items(m)
        check("menu: status line, Mac name, then the items in order",
              m.entries.prefix(3) == [.header("Ready: open faarisaahmed.github.io/farplay to connect"), .detail("This Mac is amber-otter-4821"), .separator]
              && m.entries.compactMap { if case let .item(t, _, _, _, _, _) = $0 { return t }; return nil }
                == ["Open Setup…", "Pause Farplay", "Start at Login", "Keep Mac Awake", "Backup Sign-in", "Check for Updates…", "Quit Farplay"],
              "\(m.entries)")
        check("menu: Open Setup opens the host's Setup link", i["Open Setup…"]?.command == .openSetup(URL(string: setup)!) && i["Open Setup…"]?.enabled == true)
        check("menu: no Disconnect and a plain icon while nobody is connected", !m.connected && !m.dimmed && i.keys.allSatisfy { !$0.hasPrefix("Disconnect") })
        check("menu: checkboxes off send the -on actions", i["Start at Login"]?.command == .event("login-item-on") && i["Start at Login"]?.checked == false
              && i["Keep Mac Awake"]?.command == .event("keep-awake-on") && i["Keep Mac Awake"]?.checked == false)
        check("menu: Backup Sign-in disabled until a backup password is set", i["Backup Sign-in"]?.enabled == false && i["Backup Sign-in"]?.command == .event("backup-on"))
        check("menu: Pause and Check for Updates send their actions", i["Pause Farplay"]?.command == .event("pause") && i["Check for Updates…"]?.command == .event("check-updates")
              && i["Quit Farplay"]?.command == .quit && i["Quit Farplay"]?.enabled == true)

        var s = ready
        s["backupSet"] = true
        s["settings"] = ["paused": false, "backupOn": false, "keepAwake": true, "loginItem": true]
        i = items(M(status: s, viewer: nil, problem: nil))
        check("menu: backupSet enables Backup Sign-in", i["Backup Sign-in"]?.enabled == true && i["Backup Sign-in"]?.checked == false)
        check("menu: checkboxes on show ticks and send the -off actions", i["Start at Login"]?.checked == true && i["Start at Login"]?.command == .event("login-item-off")
              && i["Keep Mac Awake"]?.checked == true && i["Keep Mac Awake"]?.command == .event("keep-awake-off"))
        s = ready
        s["settings"] = ["backupOn": true]
        i = items(M(status: s, viewer: nil, problem: nil))
        check("menu: backup on can always be switched off", i["Backup Sign-in"]?.enabled == true && i["Backup Sign-in"]?.checked == true
              && i["Backup Sign-in"]?.command == .event("backup-off"))

        s = ready
        s["state"] = "connected"; s["text"] = "Safari on iPhone is connected"
        m = M(status: s, viewer: "Safari on iPhone", problem: nil)
        i = items(m)
        check("menu: Disconnect <viewer> and a lit icon while connected", m.connected && i["Disconnect Safari on iPhone"]?.command == .event("disconnect")
              && m.entries.first == .header("Safari on iPhone is connected"))
        m = M(status: ready, viewer: "Chrome on Pixel", problem: nil)
        check("menu: a session command alone also counts as connected", m.connected && items(m)["Disconnect Chrome on Pixel"] != nil)

        s = ready
        s["state"] = "paused"; s["text"] = "Paused: nobody can connect"; s["settings"] = ["paused": true]
        m = M(status: s, viewer: nil, problem: nil)
        check("menu: paused shows Resume and a dimmed icon", m.dimmed && items(m)["Resume Farplay"]?.command == .event("resume") && items(m)["Pause Farplay"] == nil)

        s = ready
        s["update"] = ["version": "0.2.0", "url": "https://example.invalid"]
        check("menu: an available update adds Update to x.y.z…", items(M(status: s, viewer: nil, problem: nil))["Update to 0.2.0…"]?.command == .event("update"))
        check("menu: no update item without an update", items(M(status: ready, viewer: nil, problem: nil)).keys.allSatisfy { !$0.hasPrefix("Update to") })
        s["restart"] = ["version": "0.2.0"]
        i = items(M(status: s, viewer: nil, problem: nil))
        check("menu: a newer copy on disk offers Restart to Finish Updating instead of Update",
              i["Restart to Finish Updating to 0.2.0"]?.command == .event("restart") && i.keys.allSatisfy { !$0.hasPrefix("Update to") })
        check("menu: no restart item without one waiting", items(M(status: ready, viewer: nil, problem: nil)).keys.allSatisfy { !$0.hasPrefix("Restart") })

        s = ready
        s["setupUrl"] = "file:///etc/hosts"
        check("menu: a Setup link that isn't http(s) is not offered", items(M(status: s, viewer: nil, problem: nil))["Open Setup…"]?.enabled == false)
        m = M(status: [:], viewer: nil, problem: nil)
        check("menu: before any status it says Starting… and Setup is disabled", m.entries.first == .header("Starting…") && items(m)["Open Setup…"]?.enabled == false)

        m = M(status: ready, viewer: nil, problem: "Farplay's helper stopped. Restarting…")
        let enabled = items(m).filter { $0.value.enabled }.map(\.key)
        check("menu: while the helper is down only Quit works", m.dimmed && m.entries.first == .header("Farplay's helper stopped. Restarting…") && enabled == ["Quit Farplay"], "\(enabled)")
    }
}
