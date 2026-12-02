import Foundation
import OpenClawProtocol
import XCTest
@testable import OpenClaw
@testable import OpenClawChatUI

@MainActor
final class ChatSessionTypingTests: XCTestCase {
    private func model(multiplePeople: Bool = true) -> OpenClawChatViewModel {
        let model = OpenClawChatViewModel(
            sessionKey: "agent:main:a",
            transport: LocalFixtureChatTransport(fixture: .appScreenshots))
        model.sessionId = "s-1"
        model.sessionPresence.routeID = UUID()
        model.sessionPresence.hasMultiplePeople = multiplePeople
        model.sessionPresence.viewerProfileID = "you"
        return model
    }

    private func event(
        _ actor: String,
        typing: Bool = true,
        session: String = "s-1") throws -> OpenClawChatTransportEvent
    {
        let wire = #"{"type":"event","event":"session.typing","payload":{"sessionKey":"agent:main:a","#
            + #""sessionId":"\#(session)","agentId":"main","actor":{"type":"profile","id":"\#(actor)","#
            + #""label":"\#(actor)"},"typing":\#(typing),"ts":1}}"#
        let frame = try JSONDecoder().decode(EventFrame.self, from: Data(wire.utf8))
        return try XCTUnwrap(OpenClawChatGatewayPayloadCodec.event(from: frame))
    }

    func testOtherPeopleTypingShowInTheOrderTheyStarted() throws {
        let model = self.model()
        defer { model.detachTransport() }
        _ = try model.handleTransportEvent(self.event("obviyus"))
        _ = try model.handleTransportEvent(self.event("josh"))
        _ = try model.handleTransportEvent(self.event("obviyus"))
        XCTAssertEqual(model.sessionTypists.map(\.name), ["obviyus", "josh"])
        _ = try model.handleTransportEvent(self.event("obviyus", typing: false))
        XCTAssertEqual(model.sessionTypists.map(\.name), ["josh"])
    }

    func testYouAnotherChatAndASinglePersonGatewayShowNoOne() throws {
        let model = self.model()
        defer { model.detachTransport() }
        _ = try model.handleTransportEvent(self.event("you"))
        _ = try model.handleTransportEvent(self.event("josh", session: "s-old"))
        XCTAssertEqual(model.sessionTypists, [])
        let single = self.model(multiplePeople: false)
        defer { single.detachTransport() }
        _ = try single.handleTransportEvent(self.event("josh"))
        XCTAssertEqual(single.sessionTypists, [])
    }

    func testANewConnectionClearsWhoIsTyping() throws {
        let model = self.model()
        defer { model.detachTransport() }
        _ = try model.handleTransportEvent(self.event("josh"))
        _ = model.handleTransportEvent(.reconnected)
        XCTAssertEqual(model.sessionTypists, [])
    }

    func testTheTypingSignalNeverCarriesTheDraft() {
        let request = OpenClawChatViewModel.typingRequest(
            sessionKey: "agent:main:a", agentID: "main", sessionID: "s-1", typing: true)
        XCTAssertEqual(request.method, "session.typing")
        XCTAssertEqual(Set(request.params.keys), ["sessionKey", "sessionId", "typing"])
        let bare = OpenClawChatViewModel.typingRequest(
            sessionKey: "global",
            agentID: "ops",
            sessionID: "s-1",
            typing: false)
        XCTAssertEqual(Set(bare.params.keys), ["sessionKey", "sessionId", "typing", "agentId"])
    }

    func testTheLineNamesTwoPeopleAtMost() {
        XCTAssertEqual(ChatTypingRow.label(["obviyus"]), "obviyus is typing…")
        XCTAssertEqual(ChatTypingRow.label(["obviyus", "josh"]), "obviyus and josh are typing…")
        XCTAssertEqual(ChatTypingRow.label(["obviyus", "josh", "Mariana"]), "Several people are typing…")
    }
}
