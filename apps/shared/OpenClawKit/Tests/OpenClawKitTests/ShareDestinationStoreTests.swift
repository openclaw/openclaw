import Foundation
import OpenClawKit
import Testing

struct ShareDestinationStoreTests {
    private func makeStore() -> ShareDestinationStore {
        let directory = FileManager.default.temporaryDirectory
            .appendingPathComponent("share-destinations-\(UUID().uuidString)", isDirectory: true)
        return ShareDestinationStore(directoryURL: directory)
    }

    private func destinations(gateway: String = "gw", sessions: [(String, String)]) -> ShareRecentDestinations {
        ShareRecentDestinations(
            gatewayStableID: gateway,
            homeSessionKey: "main",
            agentID: "molty",
            agentName: "Molty",
            agentAvatar: Data([0x89, 0x50, 0x4E, 0x47]),
            agentBadge: nil,
            sessions: sessions.map { ShareRecentSession(sessionKey: $0.0, title: $0.1, updatedAtMs: 1) })
    }

    @Test func `round-trips the agent and sessions in order`() {
        let store = self.makeStore()
        let saved = self.destinations(sessions: [
            ("agent:molty:ios-2", "Balcony garden"),
            ("agent:molty:ios-1", "Lisbon trip"),
        ])
        store.save(saved)
        #expect(store.load(gatewayStableID: "gw") == saved)
        #expect(FileManager.default.fileExists(atPath: store.fileURL.path))
    }

    @Test func `another Gateway's list is not offered`() {
        let store = self.makeStore()
        store.save(self.destinations(sessions: [("agent:molty:ios-1", "Lisbon trip")]))
        #expect(store.load(gatewayStableID: "other") == nil)
    }

    @Test func `a new save replaces the old list instead of adding to it`() {
        let store = self.makeStore()
        store.save(self.destinations(sessions: [("agent:molty:ios-1", "Lisbon trip"), ("agent:molty:ios-2", "Old")]))
        store.save(self.destinations(sessions: [("agent:molty:ios-1", "Porto trip")]))
        #expect(store.load(gatewayStableID: "gw")?.sessions.map(\.title) == ["Porto trip"])
    }

    @Test func `clearing removes the list`() {
        let store = self.makeStore()
        store.save(self.destinations(sessions: [("agent:molty:ios-1", "Lisbon trip")]))
        store.clear()
        #expect(store.load(gatewayStableID: "gw") == nil)
    }

    @Test func `reading before any save finds nothing and creates no file`() {
        let store = self.makeStore()
        #expect(store.load(gatewayStableID: "gw") == nil)
        #expect(!FileManager.default.fileExists(atPath: store.fileURL.path))
    }

    @Test func `saving cleans legacy destinations once and clearing always cleans`() throws {
        let defaults = try #require(UserDefaults(suiteName: OpenClawAppGroup.identifier))
        let legacyKey = "share.gatewayRelay.recentDestinations.v1"
        let marker = Data("{}".utf8)
        let store = self.makeStore()
        defer {
            defaults.removeObject(forKey: legacyKey)
            try? FileManager.default.removeItem(at: store.fileURL.deletingLastPathComponent())
        }
        defaults.set(marker, forKey: legacyKey)
        let initial = self.destinations(sessions: [("agent:molty:ios-1", "First")])
        ShareGatewayRelaySettings.saveRecentDestinations(initial, store: store)
        #expect(defaults.object(forKey: legacyKey) == nil)
        #expect(ShareGatewayRelaySettings.loadRecentDestinations(gatewayStableID: "gw", store: store) == initial)

        defaults.set(marker, forKey: legacyKey)
        for title in ["Second", "Third", "Fourth", "Fifth"] {
            let updated = self.destinations(sessions: [("agent:molty:ios-1", title)])
            ShareGatewayRelaySettings.saveRecentDestinations(updated, store: store)
            #expect(ShareGatewayRelaySettings.loadRecentDestinations(gatewayStableID: "gw", store: store) == updated)
        }
        #expect(defaults.data(forKey: legacyKey) == marker)

        ShareGatewayRelaySettings.saveRecentDestinations(nil, store: store)
        #expect(defaults.object(forKey: legacyKey) == nil)
        #expect(ShareGatewayRelaySettings.loadRecentDestinations(gatewayStableID: "gw", store: store) == nil)

        defaults.set(marker, forKey: legacyKey)
        ShareGatewayRelaySettings.saveRecentDestinations(nil, store: store)
        #expect(defaults.object(forKey: legacyKey) == nil)
    }
}
