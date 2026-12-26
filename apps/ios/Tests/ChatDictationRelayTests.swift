import Foundation
import OpenClawKit
import OpenClawProtocol
import SwiftUI
import Testing
@testable import OpenClaw
@testable import OpenClawChatUI

struct ChatDictationRelayTests {
    private func event(_ json: String) throws -> ChatDictationRelay.Event {
        try JSONDecoder().decode(ChatDictationRelay.Event.self, from: Data(json.utf8))
    }

    private let final =
        #"{"transcriptionSessionId":"a","type":"transcript","final":true,"text":"Hallo","talkEvent":{"seq":3}}"#
    private let completed = #"{"transcriptionSessionId":"a","type":"close","reason":"completed"}"#

    @Test func `source defaults to apple and persists gateway`() throws {
        let suite = UUID().uuidString
        let defaults = try #require(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        #expect(ChatDictationSource.selected(in: defaults) == .system)
        defaults.set("gateway", forKey: ChatDictationSource.key)
        #expect(ChatDictationSource.selected(in: defaults) == .gateway)
        defaults.set("system", forKey: ChatDictationSource.key)
        #expect(ChatDictationSource.selected(in: defaults) == .system)
    }

    @Test func `only the first microphone grant can keep dictation on the same operator route`() throws {
        let url = try #require(URL(string: "wss://gateway.example"))
        let options = GatewayConnectOptions(
            role: "node",
            scopes: [],
            caps: [],
            commands: [],
            permissions: ["microphone": false],
            clientId: "ios",
            clientMode: "node",
            clientDisplayName: nil)
        let current = GatewayConnectConfig(url: url, stableID: "one", nodeOptions: options)
        var granted = current
        granted.nodeOptions.permissions["microphone"] = true
        #expect(GatewayChatDictation.isMicrophoneGrantOnly(from: current, to: granted))
        #expect(!GatewayChatDictation.isMicrophoneGrantOnly(from: granted, to: current))
        let other = GatewayConnectConfig(url: url, stableID: "two", nodeOptions: granted.nodeOptions)
        #expect(!GatewayChatDictation.isMicrophoneGrantOnly(from: current, to: other))
        let renewed = GatewayConnectConfig(
            url: url,
            stableID: "one",
            token: "changed",
            nodeOptions: granted.nodeOptions)
        #expect(!GatewayChatDictation.isMicrophoneGrantOnly(from: current, to: renewed))
        granted.nodeOptions.permissions["camera"] = true
        #expect(!GatewayChatDictation.isMicrophoneGrantOnly(from: current, to: granted))
    }

    @Test func `commits only once after stop`() throws {
        var relay = ChatDictationRelay(id: "a")
        let foreign = #"{"transcriptionSessionId":"b","type":"transcript","final":true,"text":"wrong"}"#
        let partial = #"{"transcriptionSessionId":"a","type":"partial","text":"unfinished"}"#
        let late = #"{"transcriptionSessionId":"a","type":"transcript","final":true,"text":"world"}"#
        for json in [foreign, partial, self.final, self.final] {
            let result = try relay.receive(self.event(json))
            #expect(result == nil)
        }
        relay.close()
        _ = try relay.receive(self.event(late))
        let result = try relay.receive(self.event(self.completed))
        #expect(result == "Hallo world")
        let duplicate = try relay.receive(self.event(self.completed))
        #expect(duplicate == nil)
    }

    @Test func `cancellation rejects late events`() throws {
        var relay = ChatDictationRelay(id: "a")
        relay.close()
        relay.cancel()
        _ = try relay.receive(self.event(self.final))
        let result = try relay.receive(self.event(self.completed))
        #expect(result == nil)
    }

    @Test func `failure never commits earlier speech`() throws {
        for json in [self.completed, #"{"transcriptionSessionId":"a","type":"error"}"#] {
            var relay = ChatDictationRelay(id: "a")
            _ = try relay.receive(self.event(self.final))
            #expect(throws: ChatDictationRelay.Failure.self) {
                try relay.receive(self.event(json))
            }
            relay.close()
            let result = try relay.receive(self.event(self.completed))
            #expect(result == nil)
        }
    }

    @Test func `rejects incompatible audio from the gateway`() {
        typealias Created = ChatDictationRelay.Created
        func supports(_ audio: Created.Audio?) -> Bool {
            Created(sessionId: "a", transcriptionSessionId: nil, audio: audio).supported
        }
        #expect(supports(.init(inputEncoding: "g711_ulaw", inputSampleRateHz: 8000)))
        #expect(!supports(.init(inputEncoding: "pcm16", inputSampleRateHz: 8000)))
        #expect(!supports(.init(inputEncoding: "g711_ulaw", inputSampleRateHz: 24000)))
        #expect(!supports(nil))
    }

    @Test func `empty final cannot be recovered by a late transcript`() throws {
        var relay = ChatDictationRelay(id: "a")
        relay.close()
        let empty = #"{"transcriptionSessionId":"a","type":"transcript","final":true,"text":" "}"#
        _ = try relay.receive(self.event(empty))
        #expect(throws: ChatDictationRelay.Failure.empty) {
            try relay.receive(self.event(self.completed))
        }
        let late = try relay.receive(self.event(self.final))
        #expect(late == nil)
    }

    @Test func `encodes little endian signed PCM`() {
        var encoder = ChatDictationRelay.AudioEncoder()
        let samples: [Int16] = [0, .max, .min, 1000, -1000]
        let pcm = samples.flatMap { [Int16](repeating: $0.littleEndian, count: 6) }
        let bytes = encoder.append(pcm.withUnsafeBytes { Data($0) })
        #expect(bytes == Data([255, 128, 0, 206, 78]))
    }

    @Test func `filters alternating samples across frame boundaries`() {
        var encoder = ChatDictationRelay.AudioEncoder()
        let first = encoder.append(Data([232, 3, 24, 252, 232, 3]))
        let second = encoder.append(Data([24, 252, 232, 3, 24, 252]))
        #expect(first.isEmpty)
        #expect(second == Data([255]))
    }

    @MainActor
    private final class TimedCapture {
        var elapsed = 0.0
        var pcm = Data()
        private var samples = 0

        func next(until seconds: Int) -> RealtimeTalkAudioFrame? {
            let rate = ChatDictationRelay.AudioEncoder.captureRate
            guard self.samples + 2048 <= seconds * rate else {
                self.elapsed = max(self.elapsed, Double(seconds))
                return nil
            }
            let data = Data(repeating: UInt8(truncatingIfNeeded: self.samples / 2048), count: 4096)
            self.pcm.append(data)
            self.samples += 2048
            self.elapsed = max(self.elapsed, Double(self.samples) / Double(rate))
            return RealtimeTalkAudioFrame(data: data, timestampMs: self.elapsed * 1000, rms: 0)
        }
    }

    @Test(arguments: [30, 120, 300])
    @MainActor func `dictation drains in order despite slow acknowledgements`(seconds: Int) async throws {
        #expect(GatewayChatDictation.recordingLimitSeconds == 300)
        let elapsed = try await self.verifyUpload(seconds: seconds, acknowledgement: 0.4)
        #expect(elapsed < Double(seconds) + 1)
    }

    @Test @MainActor func `dictation drains a backlog longer than the final event timeout`() async throws {
        let elapsed = try await self.verifyUpload(seconds: 180, acknowledgement: 1.2)
        #expect(elapsed > 205 && elapsed < 218)
    }

    @MainActor private func verifyUpload(seconds: Int, acknowledgement: Double) async throws -> Double {
        let capture = TimedCapture()
        let frames = AsyncThrowingStream<RealtimeTalkAudioFrame, Error>(unfolding: {
            await capture.next(until: seconds)
        })
        var received = Data()
        var sizes: [Int] = []
        try await GatewayChatDictation().uploadAudio(from: frames) { chunk in
            capture.elapsed += acknowledgement
            sizes.append(chunk.count)
            received.append(chunk)
        }
        var encoder = ChatDictationRelay.AudioEncoder()
        #expect(received == encoder.append(capture.pcm))
        #expect(sizes.count == seconds)
        #expect(sizes.dropLast().allSatisfy { $0 == 8000 })
        #expect(sizes.last == received.count % 8000)
        return capture.elapsed
    }

    @Test @MainActor func `closing dictation allows a full file transcription after upload`() async throws {
        let capture = GatewayChatDictation()
        let events = AsyncStream<EventFrame>.makeStream()
        let transport = RealtimeTalkRelayTransport(
            subscribeServerEvents: { _ in events.stream },
            request: { method, params, timeoutMs in
                if method == "talk.session.create" {
                    return Data(#"""
                    {"sessionId":"s","audio":{"inputEncoding":"g711_ulaw","inputSampleRateHz":8000}}
                    """#.utf8)
                }
                #expect(method == "talk.session.close")
                #expect(params?["discard"] == nil)
                #expect(timeoutMs > 60000)
                for payload: [String: Any] in [
                    ["transcriptionSessionId": "s", "type": "transcript", "final": true, "text": "Bonjour"],
                    ["transcriptionSessionId": "s", "type": "close", "reason": "completed"],
                ] {
                    events.continuation.yield(EventFrame(
                        type: "event", event: "talk.event", payload: AnyCodable(payload), seq: nil, stateversion: nil))
                }
                return Data()
            })
        let text = try await capture.run(transport: transport, key: "main") {
            #expect(capture.blocksPlayback)
            Task { @MainActor in
                #expect(capture.phase == .listening)
                #expect(capture.blocksPlayback)
                capture.finish()
                #expect(!capture.blocksPlayback)
            }
        }
        #expect(text == "Bonjour")
    }

    @Test @MainActor func `cancelling while the gateway transcribes interrupts the pending close`() async {
        let capture = GatewayChatDictation()
        let events = AsyncStream<EventFrame>.makeStream()
        let transport = RealtimeTalkRelayTransport(
            subscribeServerEvents: { _ in events.stream },
            request: { method, params, timeoutMs in
                if method == "talk.session.create" {
                    return Data(#"""
                    {"sessionId":"s","audio":{"inputEncoding":"g711_ulaw","inputSampleRateHz":8000}}
                    """#.utf8)
                }
                #expect(method == "talk.session.close")
                if params?["discard"] != nil { return Data() }
                #expect(timeoutMs == .infinity)
                await capture.cancel()
                try await Task.sleep(for: .seconds(2))
                Issue.record("Cancellation left the close request running")
                return Data()
            })
        await #expect(throws: CancellationError.self) {
            try await capture.run(transport: transport, key: "main") {
                Task { @MainActor in capture.finish() }
            }
        }
    }

    @Test func `streaming finalization timeout hides the provider and discards earlier speech`() throws {
        var relay = ChatDictationRelay(id: "a")
        _ = try relay.receive(self.event(self.final))
        relay.close()
        let failure = try self.event(#"""
        {"transcriptionSessionId":"a","type":"error",
         "message":"Transcription provider test timed out while finalizing dictation."}
        """#)
        #expect(throws: ChatDictationRelay.Failure.timeout) { try relay.receive(failure) }
        #expect(relay.ended)
        #expect(try relay.receive(self.event(self.completed)) == nil)
    }

    @Test func `file limit errors recommend a shorter recording without showing provider details`() throws {
        let message = "Transcription audio exceeds the configured 44000 byte limit"
        #expect(ChatDictationRelay.Failure.relayError("Error: " + message) == .tooLong)
        #expect(ChatDictationRelay.Failure.relayError("upstream unavailable") == .unavailable)
        #expect(ChatDictationRelay.Failure.relayError(nil) == .unavailable)
        var relay = ChatDictationRelay(id: "a")
        _ = try relay.receive(self.event(self.final))
        let rejection = try self.event(#"""
        {"transcriptionSessionId":"a","type":"error","message":"\#(message)"}
        """#)
        #expect(throws: ChatDictationRelay.Failure.tooLong) { try relay.receive(rejection) }
        #expect(relay.ended)
        #expect(try relay.receive(self.event(self.completed)) == nil)
    }

    @Test @MainActor func `retry clears only the previous dictation error in this chat`() {
        let model = OpenClawChatViewModel(sessionKey: "main", transport: ToolResultIngestionTransport())
        defer { model.detachTransport() }
        let error = ChatDictationRelay.Failure.tooLong
        let session = model.currentSessionSnapshot()
        model.setDictationError(error, for: session)
        #expect(model.errorText == error.localizedDescription)
        #expect(model.isCurrentDictationError(error.localizedDescription))
        #expect(model.beginDictation() == session)
        #expect(model.errorText == nil)
        model.setDictationError(error, for: session)
        model.errorText = "Chat disconnected"
        #expect(!model.isCurrentDictationError(model.errorText))
        _ = model.beginDictation()
        #expect(model.errorText == "Chat disconnected")
        model.setDictationError(error, for: session)
        model.switchSession(to: "other")
        model.errorText = error.localizedDescription
        #expect(!model.isCurrentDictationError(model.errorText))
        _ = model.beginDictation()
        #expect(model.errorText == error.localizedDescription)
    }

    @Test @MainActor func `gateway refusal offers local dictation without exposing details`() async {
        let transport = RealtimeTalkRelayTransport(
            subscribeServerEvents: { _ in AsyncStream { $0.finish() } },
            request: { method, _, _ in
                #expect(method == "talk.session.create")
                throw GatewayResponseError(
                    method: method,
                    code: "UNAVAILABLE",
                    message: "private details",
                    details: nil)
            })
        await #expect(throws: ChatDictationRelay.Failure.refused) {
            try await GatewayChatDictation().run(transport: transport, key: "main") {
                Issue.record("Capture started after a refusal")
            }
        }
    }

    @Test @MainActor func `short dictation flushes once without padding`() async throws {
        let frames = AsyncThrowingStream<RealtimeTalkAudioFrame, Error>.makeStream()
        frames.continuation.yield(.init(data: Data(count: 12), timestampMs: 0, rms: 0))
        frames.continuation.finish()
        var chunks: [Data] = []
        try await GatewayChatDictation().uploadAudio(from: frames.stream) { chunks.append($0) }
        #expect(chunks == [Data([255])])
    }

    @Test @MainActor func `cancelling during an upload discards the remaining audio`() async {
        let dictation = GatewayChatDictation()
        let frames = AsyncThrowingStream<RealtimeTalkAudioFrame, Error>.makeStream()
        frames.continuation.yield(.init(data: Data(count: 192_012), timestampMs: 0, rms: 0))
        frames.continuation.finish()
        var sizes: [Int] = []
        await #expect(throws: CancellationError.self) {
            try await dictation.uploadAudio(from: frames.stream) { chunk in
                sizes.append(chunk.count)
                dictation.cancel()
            }
        }
        #expect(sizes == [8000])
    }

    @Test @MainActor func `quiet gateway speech raises real bars and stop rejects late frames`() {
        var meter = GatewayChatDictation.Meter()
        func height(_ level: Double) -> CGFloat {
            ChatDictationWaveformRenderer.barHeight(level: level, serial: 0)
        }
        meter.update(rms: 0.001, at: 0)
        #expect(height(meter.level(at: 0)) == height(0))
        meter.update(rms: 0.01, at: 0.04)
        #expect(height(meter.level(at: 0.04)) > height(0))
        let quiet = meter.level(at: 0.04)
        meter.update(rms: 0.06, at: 0.08)
        let loud = meter.level(at: 0.08)
        #expect(loud > quiet)
        meter.update(rms: 0, at: 0.2)
        #expect(meter.level(at: 0.2) > 0 && meter.level(at: 0.2) < loud)
        for index in 1...6 {
            meter.update(rms: 0, at: 0.2 + Double(index) * 0.04)
        }
        #expect(height(meter.level(at: 0.44)) == height(0))
        meter.update(rms: 0.1, at: 0.5)
        meter.stop()
        meter.update(rms: 0.1, at: 0.54)
        #expect(meter.level(at: 0.54) == 0)
    }

    @Test @MainActor func `gateway peaks survive between history ticks across buffer rates`() {
        for interval in [0.01, 0.04] {
            var meter = GatewayChatDictation.Meter()
            let history = ChatDictationLevelHistory()
            let start = Date(timeIntervalSinceReferenceDate: 0)
            _ = history.advance(to: start, level: 0, isRecording: true)
            var heights: [CGFloat] = []
            for (index, rms) in [Float(0.002), 0.005, 0.0012, 0, 0, 0].enumerated() {
                let time = Double(index) / 11 + 0.005
                meter.update(rms: rms, at: time)
                for offset in stride(from: interval, through: 0.08, by: interval) {
                    meter.update(rms: 0.0002, at: time + offset)
                }
                let tick = time + 0.088
                let frame = history.advance(
                    to: start.addingTimeInterval(tick),
                    level: meter.level(at: tick),
                    isRecording: true)
                heights = frame.levels.enumerated().map {
                    ChatDictationWaveformRenderer.barHeight(level: $0.element, serial: $0.offset)
                }
            }
            #expect(heights.count == 6)
            #expect(heights.prefix(3).allSatisfy { $0 > 5 && $0 < 14 })
            #expect(heights[1] > heights[0])
            #expect(heights.suffix(2).allSatisfy { $0 == ChatDictationFooterMetrics.barWidth })
        }
    }

    @Test @MainActor func `gateway meter settles on room noise and resets between captures`() {
        var meter = GatewayChatDictation.Meter()
        for index in 0...50 {
            meter.update(rms: 0.003, at: Double(index) * 0.04)
        }
        #expect(ChatDictationWaveformRenderer.barHeight(level: meter.level(at: 2), serial: 0)
            == ChatDictationFooterMetrics.barWidth)
        meter.stop()
        meter.update(rms: 0.1, at: 2.01)
        #expect(meter.level(at: 2.01) == 0)
        meter = GatewayChatDictation.Meter()
        #expect(meter.level(at: 0) == 0)
        meter.update(rms: 0.0001, at: 0)
        meter.update(rms: 0.0008, at: 0.04)
        #expect(ChatDictationWaveformRenderer.barHeight(level: meter.level(at: 0.14), serial: 0) > 5)
        #expect(meter.level(at: 0.5) < 0.12)
    }

    @Test @MainActor func `gateway speech has dynamic headroom above a quiet room`() {
        for rms: Float in [0, 0.002, 0.005, 0.01] {
            var meter = GatewayChatDictation.Meter()
            meter.update(rms: 0.0002, at: 0)
            meter.update(rms: rms, at: 0.04)
            let old = TalkAudioLevel.normalized(rms: Double(rms))
            let before = ChatDictationWaveformRenderer.barHeight(level: old, serial: 0)
            let after = ChatDictationWaveformRenderer.barHeight(level: meter.level(at: 0.1), serial: 0)
            if rms == 0 {
                #expect(after == before && after == ChatDictationFooterMetrics.barWidth)
            } else {
                #expect(after > before + 5 && after < ChatDictationFooterMetrics.barMaxHeight)
            }
        }
    }

    @Test @MainActor func `gateway draft or send is decided once after final text`() {
        for send in [true, false] {
            for draft in ["", "Before"] {
                let model = OpenClawChatViewModel(sessionKey: "main", transport: ToolResultIngestionTransport())
                model.input = draft
                let session = model.currentSessionSnapshot()
                var delivery = ChatDictationDelivery()
                let first = delivery.request(send: send, in: model)
                let second = delivery.request(send: true, in: model)
                #expect(first && !second)
                delivery.complete("Hello", for: session, in: model)
                #expect(model.input == (draft.isEmpty ? "Hello" : "Before Hello"))
                let accepted = delivery.consume(for: model)
                let repeated = delivery.consume(for: model)
                #expect(accepted == send && !repeated)
            }
        }
    }

    @Test @MainActor func `edits after dictation send require a fresh tap`() {
        for edit in ["text", "undo", "attachment", "after completion"] {
            let model = OpenClawChatViewModel(sessionKey: "main", transport: ToolResultIngestionTransport())
            defer { model.detachTransport() }
            let session = model.currentSessionSnapshot()
            var delivery = ChatDictationDelivery()
            _ = delivery.request(send: true, in: model)
            if edit == "text" || edit == "undo" { model.input = "Second thought." }
            if edit == "undo" { model.input = "" }
            if edit == "attachment" {
                model.attachments = [OpenClawPendingAttachment(
                    url: nil, data: Data([1]), fileName: "note.txt", mimeType: "text/plain", preview: nil)]
            }
            delivery.complete("Hello", for: session, in: model)
            if edit == "after completion" { model.input += " Later." }
            let send = delivery.consume(for: model)
            #expect(!send, "Unexpected send after \(edit)")
            #expect(model.input.contains("Hello"))
            if edit == "text" { #expect(model.input == "Second thought. Hello") }
            if edit == "after completion" { #expect(model.input == "Hello Later.") }
            if edit == "attachment" { #expect(model.attachments.count == 1) }
        }
    }

    @Test(arguments: ["ready", "late", "failed", "removed", "replaced", "detached"])
    @MainActor func `dictation send follows only the original attachment tile`(outcome: String) async throws {
        let model = OpenClawChatViewModel(sessionKey: "main", transport: ToolResultIngestionTransport())
        defer { model.detachTransport() }
        let session = model.currentSessionSnapshot()
        let tile = try #require(model.beginAttachmentPreparation(fileName: "photo.jpg", mimeType: "image/jpeg"))
        var delivery = ChatDictationDelivery()
        _ = delivery.request(send: true, in: model)
        if outcome == "late" { delivery.complete("Hello", for: session, in: model) }
        switch outcome {
        case "failed":
            model.reportAttachmentFailure("Unreadable", preparation: tile)
        case "removed", "replaced":
            model.removeAttachment(tile)
            if outcome == "replaced" {
                _ = model.beginAttachmentPreparation(fileName: "photo.jpg", mimeType: "image/jpeg")
            }
        default:
            let jpeg = UIGraphicsImageRenderer(size: CGSize(width: 8, height: 8)).jpegData(
                withCompressionQuality: 0.8) { _ in }
            await model.addProcessedCameraImage(jpeg, fileName: "photo.jpg", for: session, preparation: tile)
            #expect(model.composerAttachments.map(\.id) == [tile])
            #expect(model.composerPreparingAttachments.isEmpty)
        }
        if outcome != "late" { delivery.complete("Hello", for: session, in: model) }
        if outcome == "detached" { model.detachTransport() }
        let send = delivery.consume(for: model)
        #expect(send == (outcome == "ready" || outcome == "late"))
        let duplicate = delivery.consume(for: model)
        #expect(!duplicate)
    }

    @Test @MainActor func `empty busy and switched dictation never send old drafts`() {
        for event in ["empty", "busy", "switch", "late switch"] {
            let model = OpenClawChatViewModel(sessionKey: "main", transport: ToolResultIngestionTransport())
            model.input = "Before"
            let session = model.currentSessionSnapshot()
            var delivery = ChatDictationDelivery()
            _ = delivery.request(send: true, in: model)
            if event == "switch" { model.switchSession(to: "other") }
            delivery.complete(event == "empty" ? "  " : "Hello", for: session, in: model)
            if event == "late switch" { model.switchSession(to: "other") }
            if event == "busy" { model.isSending = true }
            let accepted = delivery.consume(for: model)
            #expect(!accepted)
        }
    }

    @Test @MainActor func `gateway completion requires fresh speech even with a pending attachment`() async {
        for outcome in ["error", "cancel", "success"] {
            let model = OpenClawChatViewModel(sessionKey: "main", transport: ToolResultIngestionTransport())
            model.input = "Before"
            let item = OpenClawPendingAttachment(
                url: nil, data: Data([1]), fileName: "note.txt", mimeType: "text/plain", preview: nil)
            model.attachments = [item]
            @Bindable var state = CaptureState()
            let control = OpenClawChatDictationControl(
                phase: .listening,
                isAvailable: true,
                allowsSendWithoutPreview: true,
                partialTranscript: "",
                level: 0,
                start: {
                    if outcome == "error" { throw ChatDictationRelay.Failure.unavailable }
                    return "Hello"
                },
                finish: {},
                cancel: {})
            ChatDictationActions.start(control, task: $state.task, delivery: $state.delivery, viewModel: model)
            _ = state.delivery.request(send: true, in: model)
            if outcome == "cancel" { ChatDictationActions.cancel(task: $state.task, control: control) }
            await state.task?.value
            let send = state.delivery.consume(for: model)
            #expect(send == (outcome == "success"))
            #expect(model.input == (outcome == "success" ? "Before Hello" : "Before"))
            #expect(model.attachments.map(\.id) == [item.id])
        }
    }
}

@MainActor
@Observable
private final class CaptureState {
    var task: Task<Void, Never>?
    var delivery = ChatDictationDelivery()
}
