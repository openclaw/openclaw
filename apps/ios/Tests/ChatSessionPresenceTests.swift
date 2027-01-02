import Foundation
import OpenClawKit
import OpenClawProtocol
import XCTest
@testable import OpenClaw
@testable import OpenClawChatUI

@MainActor
final class ChatSessionPresenceTests: XCTestCase {
    private static let roster = #"""
    [{"ts":1,"connectionId":"me","user":{"id":"you","identity":{"type":"profile","id":"you"},"name":"Victor"},"watchedSessions":["agent:main:a"]},
     {"ts":1,"connectionId":"obv-phone","user":{"id":"obviyus","identity":{"type":"profile","id":"obviyus"},"name":"obviyus"},"watchedSessions":["agent:main:a"]},
     {"ts":1,"connectionId":"obv-mac","user":{"id":"obviyus","identity":{"type":"profile","id":"obviyus"},"name":"obviyus"},"watchedSessions":["agent:main:a","agent:main:b"]},
     {"ts":1,"connectionId":"josh","user":{"id":"josh","identity":{"type":"profile","id":"josh"},"name":"josh"},"watchedSessions":["agent:main:b"]},
     {"ts":1,"connectionId":"gone","reason":"disconnect","user":{"id":"mariana","identity":{"type":"profile","id":"mariana"},"name":"Mariana"},"watchedSessions":["agent:main:a"]}]
    """#

    private func model(multiplePeople: Bool) async -> OpenClawChatViewModel {
        let model = OpenClawChatViewModel(
            sessionKey: "agent:main:a",
            transport: LocalFixtureChatTransport(fixture: .appScreenshots))
        model.sessionPresence.routeID = UUID()
        model.sessionPresence.hasMultiplePeople = multiplePeople
        model.sessionPresence.people.receive(connectionID: "me")
        await model.sessionPresence.people.resynchronizePresence { Data(Self.roster.utf8) }
        return model
    }

    func testViewersAreOtherPeopleWithThisChatOpen() async {
        let model = await self.model(multiplePeople: true)
        defer { model.detachTransport() }
        // You, people in another chat, and closed connections are not viewers; two devices are one person.
        XCTAssertEqual(model.sessionViewers.map(\.name), ["obviyus"])
        XCTAssertEqual(model.sessionViewers.first?.profileID, "obviyus")
        XCTAssertTrue(model.gatewayHasMultiplePeople)
    }

    func testASinglePersonGatewayHasNoViewers() async {
        let model = await self.model(multiplePeople: false)
        defer { model.detachTransport() }
        XCTAssertEqual(model.sessionViewers, [])
        XCTAssertFalse(model.gatewayHasMultiplePeople)
    }

    func testAPresenceEventReplacesTheRoster() async throws {
        let model = await self.model(multiplePeople: true)
        defer { model.detachTransport() }
        let frame = try JSONDecoder().decode(EventFrame.self, from: Data(#"""
        {"type":"event","event":"presence","payload":{"presence":[
          {"ts":2,"connectionId":"me","user":{"id":"you","identity":{"type":"profile","id":"you"}},"watchedSessions":["agent:main:a"]},
          {"ts":2,"connectionId":"josh","user":{"id":"josh","identity":{"type":"profile","id":"josh"},"name":"josh"},"watchedSessions":["agent:main:a"]}]}}
        """#.utf8))
        guard let event = OpenClawChatGatewayPayloadCodec.event(from: frame) else {
            return XCTFail("presence should decode")
        }
        _ = model.handleTransportEvent(event)
        XCTAssertEqual(model.sessionViewers.map(\.name), ["josh"])
    }

    func testOpeningAnotherChatKeepsTheConnectionsPeopleAndDropsTheOldChats() async throws {
        let model = await self.model(multiplePeople: true)
        defer { model.detachTransport() }
        model.sessionPresence.typists = [ChatTypist(id: "obviyus", name: "obviyus", retireAt: .distantFuture)]
        model.sessionPresence.members = try JSONDecoder().decode(
            ChatSessionMembers.self,
            from: Data(#"{"members":[],"identities":[],"role":"owner"}"#.utf8))

        model.syncSession(to: "agent:main:b")
        XCTAssertFalse(model.healthOK)
        model.setComposerPresentationActive(true)

        XCTAssertTrue(model.gatewayHasMultiplePeople)
        XCTAssertEqual(Set(model.sessionViewers.map(\.name)), ["obviyus", "josh"])
        XCTAssertEqual(model.sessionPresence.typists.map(\.id), [])
        XCTAssertNil(model.sessionPresence.members)
    }

    func testANewConnectionDropsTheOldRoster() async {
        let model = await self.model(multiplePeople: true)
        defer { model.detachTransport() }
        _ = model.handleTransportEvent(.reconnected)
        XCTAssertEqual(model.sessionViewers, [])
    }

    func testPresentationsOfOneConnectionShareOneDeclaration() {
        let params = IOSChatSessionViewers.params(for: [
            OpenClawChatSessionTarget(sessionKey: "agent:main:b", agentID: nil),
            OpenClawChatSessionTarget(sessionKey: "agent:main:a", agentID: "main"),
            OpenClawChatSessionTarget(sessionKey: "agent:main:a", agentID: nil),
        ])
        XCTAssertEqual(params["sessionKeys"], AnyCodable(["agent:main:a", "agent:main:b"]))
        XCTAssertNil(params["agentId"])
        XCTAssertEqual(IOSChatSessionViewers.params(for: [])["sessionKeys"], AnyCodable([String]()))
    }

    func testABareKeyIsScopedToItsAgent() {
        let params = IOSChatSessionViewers.params(for: [OpenClawChatSessionTarget(
            sessionKey: "global",
            agentID: "ops")])
        XCTAssertEqual(params["agentId"], AnyCodable("ops"))
    }
}
