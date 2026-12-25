import Foundation
import Testing
@testable import OpenClaw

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
}
