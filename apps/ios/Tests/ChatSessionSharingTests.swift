import Foundation
import XCTest
@testable import OpenClaw
@testable import OpenClawChatUI

@MainActor
final class ChatSessionSharingTests: XCTestCase {
    private static let members = #"""
    {"role":"owner","owner":{"type":"human","id":"you","label":"Victor"},
     "members":[{"identityId":"obviyus","addedAt":1,"access":"send"}],
     "identities":[{"id":"you","label":"Victor"},{"id":"obviyus","label":"obviyus"},
      {"id":"sam","label":"Sam Okafor"},{"id":"sasha","label":"Sasha"},{"id":"josh","label":"josh"}],
     "permissions":[{"identityId":"obviyus","level":"send","options":["read","send"]}]}
    """#

    private func model(role: String = "owner") throws -> OpenClawChatViewModel {
        let model = OpenClawChatViewModel(
            sessionKey: "agent:main:a",
            transport: LocalFixtureChatTransport(fixture: .appScreenshots))
        model.sessionPresence.routeID = UUID()
        model.sessionPresence.hasMultiplePeople = true
        model.sessionPresence.viewerProfileID = "you"
        let json = Self.members.replacingOccurrences(of: #""role":"owner""#, with: #""role":"\#(role)""#)
        model.sessionPresence.members = try JSONDecoder().decode(ChatSessionMembers.self, from: Data(json.utf8))
        return model
    }

    func testOnlyPeopleWithoutAccessCanBeInvited() throws {
        let model = try self.model()
        defer { model.detachTransport() }
        XCTAssertEqual(model.sessionShareCandidates(matching: "").map(\.name), ["Sam Okafor", "Sasha", "josh"])
        XCTAssertEqual(model.sessionShareCandidates(matching: "sa").map(\.name), ["Sam Okafor", "Sasha"])
        XCTAssertTrue(model.canManageSessionSharing)
    }

    func testAMemberCannotManageAccess() throws {
        let model = try self.model(role: "member")
        defer { model.detachTransport() }
        XCTAssertFalse(model.canManageSessionSharing)
    }

    func testAccessLevelsFollowTheGatewaysOptions() throws {
        let model = try self.model()
        defer { model.detachTransport() }
        XCTAssertEqual(model.sessionAccessOptions(for: "obviyus"), [.read, .send])
        XCTAssertEqual(model.sessionAccessOptions(for: "sam"), [.read, .suggest, .send])
    }

    func testShareSitsUnderNewChatOnlyForASavedChat() {
        let sections = ChatActionsMenu.sections(
            isMainChat: false, isSaved: true, hasInfoPage: true, hasContextUsage: false,
            offersArchive: true, canShare: true)
        XCTAssertEqual(sections.first, [.newChat, .share])
        let draft = ChatActionsMenu.sections(
            isMainChat: false, isSaved: false, hasInfoPage: false, hasContextUsage: false,
            offersArchive: false, canShare: true)
        XCTAssertEqual(draft.first, [.newChat])
    }

    func testChangingAccessNeverOffersRemoval() throws {
        let model = try self.model()
        defer { model.detachTransport() }
        // The levels a person may be given are the only choices; removal is not one of them.
        XCTAssertFalse(model.sessionAccessOptions(for: "obviyus").contains(.owner))
        XCTAssertEqual(Set(model.sessionAccessOptions(for: "sam").map(\.rawValue)), ["read", "suggest", "send"])
    }
}
