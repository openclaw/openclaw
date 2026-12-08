import OpenClawChatUI
import XCTest
@testable import OpenClaw

@MainActor
final class SessionListApprovalIndexTests: XCTestCase {
    func testApprovalIndexFollowsSelectedAgent() {
        let row = OpenClawChatSessionEntry(key: "notes", updatedAt: 1, label: "Notes")
        let request = OpenClawChatAttentionRequest(
            id: "review",
            kind: .approval,
            sessionKey: "agent:research:notes",
            agentID: "research",
            createdAtMs: 0,
            expiresAtMs: 1,
            preview: "Review notes")
        let index = SessionListApprovalIndex()
        func match(_ agent: String) -> OpenClawChatAttentionRequest? {
            index.resolve(
                [request],
                sessions: [row],
                mainSessionKey: "agent:main:main",
                defaultAgentID: agent,
                routingContract: nil)[row]
        }
        XCTAssertEqual(match("research")?.id, request.id)
        XCTAssertNil(match("main"))
        XCTAssertEqual(match("research")?.id, request.id)
    }
}
