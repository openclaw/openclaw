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
            canArchive: true, canShare: true)
        XCTAssertEqual(sections.first, [.newChat, .share])
        let draft = ChatActionsMenu.sections(
            isMainChat: false, isSaved: false, hasInfoPage: false, hasContextUsage: false,
            canArchive: false, canShare: true)
        XCTAssertEqual(draft.first, [.newChat])
    }

    func testRemovalRequiresManageableMemberAndWritableGatewayMethod() throws {
        let model = try self.model(role: "admin")
        defer { model.detachTransport() }
        let presence = model.sessionPresence
        let guestID = "obviyus"
        func bind(_ methods: Set<String>, canWrite: Bool, userID: String = "you") {
            presence.membersRoute = (model.currentSessionTarget, .init(
                routeID: UUID(),
                methods: methods,
                userID: userID,
                canWrite: canWrite,
                isCurrent: { true },
                send: { _ in throw CancellationError() }))
        }
        bind([], canWrite: true)
        XCTAssertFalse(model.canRemoveSessionMember(guestID))
        bind(["session.members.remove"], canWrite: false)
        XCTAssertFalse(model.canRemoveSessionMember(guestID))
        bind(["session.members.remove"], canWrite: true, userID: guestID)
        XCTAssertFalse(model.canRemoveSessionMember(guestID))
        bind(["session.members.remove"], canWrite: true)
        XCTAssertTrue(model.canRemoveSessionMember(guestID))
        XCTAssertFalse(model.canRemoveSessionMember("you"))
        XCTAssertFalse(model.canRemoveSessionMember("sam"))
        presence.members?.role = "member"
        XCTAssertFalse(model.canRemoveSessionMember(guestID))
    }

    func testRemovalOnlyDropsMembershipAfterGatewayConfirmation() async throws {
        let model = try self.model()
        defer { model.detachTransport() }
        for accepted in [false, true] {
            let sent = self.expectation(description: "Bound removal request")
            model.sessionPresence.membersRoute = (model.currentSessionTarget, .init(
                routeID: UUID(),
                methods: ["session.members.remove"],
                userID: "you",
                canWrite: true,
                isCurrent: { true },
                send: { request in
                    XCTAssertEqual(request.method, "session.members.remove")
                    XCTAssertEqual(request.params.mapValues { $0.value as? String }, [
                        "identityId": "obviyus", "sessionKey": "agent:main:a", "agentId": "main",
                    ])
                    sent.fulfill()
                    guard accepted else { throw URLError(.userAuthenticationRequired) }
                    return Data(#"{"ok":true,"sessionKey":"agent:main:a","identityId":"obviyus"}"#.utf8)
                }))
            let removed = await model.removeSessionMember("obviyus")
            await self.fulfillment(of: [sent], timeout: 1)
            XCTAssertEqual(removed, accepted)
            XCTAssertNil(model.errorText)
            XCTAssertEqual(model.sessionShareCandidates(matching: "obviyus").isEmpty, !accepted)
        }
    }
}
