import Foundation
import Testing
@testable import OpenClawWatchApp

struct WatchTimeoutKeysTests {
    @MainActor
    @Test func `direct HTTP uses saved edits on the next request`() throws {
        let suite = "watch-http-\(UUID().uuidString)"
        let defaults = try #require(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        let http = WatchDirectHTTPTransport()
        let url = try #require(URL(string: "https://gateway.example.test/"))
        var previous: URLSession?
        for ms in [nil, 1250, 90000, nil] as [Int?] {
            if let ms {
                defaults.set(["ios.watch.directHTTP": ms], forKey: "timeouts")
            } else {
                defaults.removeObject(forKey: "timeouts")
            }
            let seconds = ms.map { Double($0) / 1000 }
            var poll = URLRequest(url: url)
            let session = http.prepare(&poll, path: "poll", defaults: defaults)
            #expect(session !== previous)
            #expect(poll.timeoutInterval == (seconds ?? 25))
            #expect(session.configuration.timeoutIntervalForRequest == (seconds ?? 30))
            #expect(session.configuration.timeoutIntervalForResource == (seconds ?? 35))
            var command = URLRequest(url: url)
            #expect(http.prepare(&command, path: "result", defaults: defaults) === session)
            #expect(command.timeoutInterval == (seconds ?? 8))
            previous = session
        }
        previous?.finishTasksAndInvalidate()
    }

    @Test func `watch settings include local and shared operations but not phone operations`() throws {
        let url = try #require(Bundle.main.url(forResource: "operation-timeout-keys", withExtension: "json"))
        let keys = try JSONDecoder().decode(Set<String>.self, from: Data(contentsOf: url))
        #expect(Set(["ios.watch.spokenReply", "ios.watch.activation", "gateway.connect", "talk.systemSpeech"])
            .isSubset(of: keys))
        #expect(keys.isDisjoint(with: [
            "ios.gateway.foregroundHealth",
            "ios.watch.operatorConnect",
            "chat.rpc.chat.history",
        ]))
    }
}
