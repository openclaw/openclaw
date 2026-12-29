import Foundation
import Testing

struct WatchTimeoutKeysTests {
    @Test func `watch settings include local and shared operations but not phone operations`() throws {
        let url = try #require(Bundle.main.url(forResource: "operation-timeout-keys", withExtension: "json"))
        let keys = try JSONDecoder().decode(Set<String>.self, from: Data(contentsOf: url))
        #expect(Set(["ios.watch.spokenReply", "ios.watch.activation", "gateway.connect", "talk.systemSpeech"])
            .isSubset(of: keys))
        #expect(keys.isDisjoint(with: ["ios.gateway.foregroundHealth", "ios.watch.operatorConnect", "chat.rpc.chat.history"]))
    }
}
