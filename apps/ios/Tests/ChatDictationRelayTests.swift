import Foundation
import OpenClawKit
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

    @Test @MainActor func `quiet gateway speech raises real bars and stop rejects late frames`() {
        var meter = GatewayChatDictation.Meter()
        func height(_ level: Double) -> CGFloat {
            ChatDictationWaveformRenderer.barHeight(level: level, serial: 0)
        }
        meter.update(rms: 0.001)
        #expect(height(meter.level) == height(0))
        meter.update(rms: 0.01)
        #expect(height(meter.level) > height(0))
        let quiet = meter.level
        meter.update(rms: 0.06)
        let loud = meter.level
        #expect(loud > quiet)
        meter.update(rms: 0)
        #expect(meter.level > 0 && meter.level < loud)
        for _ in 0..<6 {
            meter.update(rms: 0)
        }
        #expect(height(meter.level) == height(0))
        meter.update(rms: 0.1)
        meter.stop()
        meter.update(rms: 0.1)
        #expect(meter.level == 0)
    }

    @Test @MainActor func `gateway draft or send is decided once after final text`() {
        for send in [true, false] {
            for draft in ["", "Before"] {
                let model = OpenClawChatViewModel(sessionKey: "main", transport: ToolResultIngestionTransport())
                model.input = draft
                let session = model.currentSessionSnapshot()
                var delivery = ChatDictationDelivery()
                let first = delivery.request(send: send)
                let second = delivery.request(send: true)
                #expect(first && !second)
                delivery.complete("Hello", for: session, in: model)
                #expect(model.input == (draft.isEmpty ? "Hello" : "Before Hello"))
                let accepted = delivery.consume(for: model)
                let repeated = delivery.consume(for: model)
                #expect(accepted == send && !repeated)
            }
        }
    }

    @Test @MainActor func `empty busy and switched dictation never send old drafts`() {
        for event in ["empty", "busy", "switch", "late switch"] {
            let model = OpenClawChatViewModel(sessionKey: "main", transport: ToolResultIngestionTransport())
            model.input = "Before"
            let session = model.currentSessionSnapshot()
            var delivery = ChatDictationDelivery()
            _ = delivery.request(send: true)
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
                finish: {}, cancel: {})
            ChatDictationActions.start(control, task: $state.task, delivery: $state.delivery, viewModel: model)
            _ = state.delivery.request(send: true)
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
