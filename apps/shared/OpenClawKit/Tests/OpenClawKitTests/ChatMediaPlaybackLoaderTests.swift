import Foundation
import Testing
@testable import OpenClawChatUI

@MainActor
private final class PlaybackLoadSequence {
    private var responses: [OpenClawChatLoadedMedia?]
    private(set) var requestCount = 0
    private(set) var preparingCount = 0
    private(set) var sleeps: [Duration] = []

    init(_ responses: [OpenClawChatLoadedMedia?]) {
        self.responses = responses
    }

    func request() -> OpenClawChatLoadedMedia? {
        self.requestCount += 1
        return self.responses.isEmpty ? nil : self.responses.removeFirst()
    }

    func notePreparing() {
        self.preparingCount += 1
    }

    func sleep(_ duration: Duration) {
        self.sleeps.append(duration)
    }
}

@MainActor
@Suite("Chat media playback rendition loading")
struct ChatMediaPlaybackLoaderTests {
    @Test func `cancelling playback discards a late rendition`() async {
        let task = Task {
            try await ChatMediaPlaybackLoader.load(
                request: {
                    withUnsafeCurrentTask { $0?.cancel() }
                    return .data(.init(data: Data([1]), mimeType: "video/mp4"))
                },
                onPreparing: {})
        }

        await #expect(throws: CancellationError.self) { try await task.value }
    }

    @Test func `retries preparing responses until rendition bytes are ready`() async throws {
        let expected = OpenClawChatMediaData(data: Data([1, 2, 3]), mimeType: "audio/mp4")
        let sequence = PlaybackLoadSequence([.preparing, .preparing, .data(expected)])

        let loaded = try await ChatMediaPlaybackLoader.load(
            request: { sequence.request() },
            onPreparing: { sequence.notePreparing() },
            sleep: { sequence.sleep($0) })

        guard case let .data(media) = loaded else {
            Issue.record("expected buffered rendition bytes")
            return
        }
        #expect(media.data == expected.data)
        #expect(media.mimeType == expected.mimeType)
        #expect(sequence.requestCount == 3)
        #expect(sequence.preparingCount == 2)
        #expect(sequence.sleeps == [.seconds(1), .seconds(2)])
    }

    @Test func `preparation retries use the full configured wait budget`() async throws {
        let suite = "ChatMediaPlaybackLoaderTests.\(UUID().uuidString)"
        let defaults = try #require(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        let cases: [(Int?, Int, Int)] = [(nil, 120_000, 12), (2500, 2500, 3), (140_000, 140_000, 14)]
        for (setting, budget, requests) in cases {
            defaults.set(setting.map { ["chat.mediaPreparation": $0] } ?? [:], forKey: "timeouts")
            let sequence = PlaybackLoadSequence(Array(repeating: .preparing, count: requests + 1))
            let loaded = try await ChatMediaPlaybackLoader.load(
                request: { sequence.request() }, onPreparing: { sequence.notePreparing() },
                defaults: defaults, sleep: { sequence.sleep($0) })
            #expect(loaded == nil)
            #expect(sequence.requestCount == requests)
            #expect(sequence.preparingCount == requests)
            #expect(sequence.sleeps.reduce(.zero, +) == .milliseconds(budget))
        }
    }
}
