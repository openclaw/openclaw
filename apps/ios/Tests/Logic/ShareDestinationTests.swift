import Foundation
import OpenClawKit
import Testing

struct ShareDestinationTests {
    private let home = "agent:molty:main"

    private func recent(
        agentID: String? = "molty",
        home: String? = nil,
        avatar: Data? = nil,
        badge: String? = nil,
        _ sessions: [(String, String)]) -> ShareRecentDestinations
    {
        ShareRecentDestinations(
            gatewayStableID: "gw",
            homeSessionKey: home,
            agentID: agentID,
            agentName: "Molty",
            agentAvatar: avatar,
            agentBadge: badge,
            sessions: sessions.map { ShareRecentSession(sessionKey: $0.0, title: $0.1, updatedAtMs: nil) })
    }

    @Test func `offers Home first, then recent sessions in the saved order`() {
        let choices = ShareDestinationPlan.choices(homeKey: self.home, recent: self.recent([
            ("agent:molty:ios-1", "Balcony garden"),
            (self.home, "Main chat"),
            ("agent:molty:ios-2", "Lisbon trip"),
        ]))
        #expect(choices.map(\.title) == ["Main chat", "Balcony garden", "Lisbon trip"])
        #expect(choices.first?.sessionKey == self.home)
    }

    @Test func `keeps Home when the app has not saved any session`() {
        let choices = ShareDestinationPlan.choices(homeKey: self.home, recent: nil)
        #expect(choices == [ShareDestinationChoice(sessionKey: self.home, title: "Main chat")])
    }

    @Test func `does not offer another agent's sessions`() {
        let choices = ShareDestinationPlan.choices(
            homeKey: self.home,
            recent: self.recent(agentID: "pacino", [("agent:pacino:ios-1", "Taxes")]))
        #expect(choices.map(\.sessionKey) == [self.home])
    }

    @Test func `caps the recent sessions and skips blank titles`() {
        let sessions = (1...9).map { ("agent:molty:ios-\($0)", $0 == 2 ? "  " : "Chat \($0)") }
        let choices = ShareDestinationPlan.choices(homeKey: self.home, recent: self.recent(sessions), limit: 3)
        #expect(choices.map(\.title) == ["Main chat", "Chat 1", "Chat 3"])
    }

    @Test func `shows at most five conversations, the main chat included`() {
        let sessions = (1...9).map { ("agent:molty:ios-\($0)", "Chat \($0)") }
        let choices = ShareDestinationPlan.choices(homeKey: self.home, recent: self.recent(sessions))
        #expect(choices.map(\.title) == ["Main chat", "Chat 1", "Chat 2", "Chat 3", "Chat 4"])
    }

    @Test func `a bare main Home uses the list the app saved for it`() {
        let recent = self.recent(agentID: "molty", home: "main", [("main", "Main chat"), ("agent:molty:ios-1", "Trip")])
        let choices = ShareDestinationPlan.choices(homeKey: "main", recent: recent)
        #expect(choices.map(\.title) == ["Main chat", "Trip"])
        #expect(ShareDestinationPlan.homeAgentID(homeKey: "main", recent: recent) == "molty")
        #expect(ShareDestinationPlan.homeAgentID(homeKey: "main", recent: nil) == nil)
    }

    @Test func `new session keys stay with the Home agent`() throws {
        let id = try #require(UUID(uuidString: "6F0E1C2A-0000-4000-8000-000000000001"))
        #expect(ShareDestinationPlan.newSessionKey(agentID: "Molty", id: id) ==
            "agent:molty:ios-6f0e1c2a-0000-4000-8000-000000000001")
        #expect(ShareDestinationPlan.newSessionKey(agentID: nil, id: id) ==
            "ios-6f0e1c2a-0000-4000-8000-000000000001")
    }

    @Test func `the title shows the agent only with its own avatar`() {
        let image = Data([1, 2, 3])
        #expect(ShareRecipientLook.resolve(contactName: nil, contactAvatar: nil, recent: self.recent(avatar: image, []))
            == .avatar(name: "Molty", image: image))
        #expect(ShareRecipientLook.resolve(contactName: nil, contactAvatar: nil, recent: self.recent(badge: "🦞", []))
            == .badge(name: "Molty", text: "🦞"))
        // A known name without an avatar names the app, never the agent next to the app's icon.
        #expect(ShareRecipientLook.resolve(contactName: "Molty", contactAvatar: nil, recent: nil) == .app)
        #expect(ShareRecipientLook.resolve(contactName: nil, contactAvatar: nil, recent: self.recent([])) == .app)
        #expect(ShareRecipientLook.resolve(contactName: "Pacino", contactAvatar: image, recent: nil)
            == .avatar(name: "Pacino", image: image))
    }

    @Test func `delivers to the saved route only from Home`() {
        #expect(ShareDestinationPlan.deliversToSavedRoute(
            selectedKey: self.home, routeSessionKey: self.home, isAddressed: false))
        #expect(!ShareDestinationPlan.deliversToSavedRoute(
            selectedKey: "agent:molty:ios-1", routeSessionKey: self.home, isAddressed: false))
        #expect(!ShareDestinationPlan.deliversToSavedRoute(
            selectedKey: self.home, routeSessionKey: self.home, isAddressed: true))
    }
}
