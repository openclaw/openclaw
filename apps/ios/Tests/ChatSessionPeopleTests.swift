import Foundation
import XCTest
@testable import OpenClaw
@testable import OpenClawChatUI

@MainActor
final class ChatSessionPeopleTests: XCTestCase {
    private static let roster = #"""
    [{"ts":1,"connectionId":"me","user":{"id":"you","identity":{"type":"profile","id":"you"},"name":"Victor"},
      "watchedSessions":["agent:main:a"]},
     {"ts":1,"connectionId":"obv","user":{"id":"obviyus","identity":{"type":"profile","id":"obviyus"},"name":"obviyus"},
      "watchedSessions":["agent:main:a"]}]
    """#

    private static let members = #"""
    {"owner":{"type":"human","id":"you","label":"Victor"},
     "members":[{"identityId":"obviyus","addedAt":1,"access":"send"},{"identityId":"josh","addedAt":1,"access":"read"}],
     "identities":[{"id":"obviyus","label":"obviyus"},{"id":"josh","label":"josh"}],
     "permissions":[{"identityId":"josh","level":"suggest","options":["read","suggest"]}]}
    """#

    private func model(multiplePeople: Bool = true) async throws -> OpenClawChatViewModel {
        let model = OpenClawChatViewModel(
            sessionKey: "agent:main:a",
            transport: LocalFixtureChatTransport(fixture: .appScreenshots))
        let presence = model.sessionPresence
        presence.routeID = UUID()
        presence.hasMultiplePeople = multiplePeople
        presence.viewerProfileID = "you"
        presence.people.receive(connectionID: "me")
        await presence.people.resynchronizePresence { Data(Self.roster.utf8) }
        presence.members = try JSONDecoder().decode(ChatSessionMembers.self, from: Data(Self.members.utf8))
        return model
    }

    func testOnlineFirstThenAccessWithWhatEachMayDo() async throws {
        let model = try await self.model()
        defer { model.detachTransport() }
        let people = model.sessionPeople
        XCTAssertEqual(people.map(\.name), ["Victor", "obviyus", "josh"])
        XCTAssertEqual(people.map(\.isOnline), [true, true, false])
        XCTAssertEqual(people.first?.isYou, true)
        // The owner is the owner; a current permission outranks the stored access.
        XCTAssertEqual(people.map(\.access), [.owner, .send, .suggest])
    }

    func testASinglePersonGatewayHasNoPeopleSheet() async throws {
        let model = try await self.model(multiplePeople: false)
        defer { model.detachTransport() }
        XCTAssertEqual(model.sessionPeople, [])
    }
}
