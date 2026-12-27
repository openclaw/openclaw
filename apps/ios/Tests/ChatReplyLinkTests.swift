import Foundation
import Testing
@testable import OpenClawChatUI

struct ChatReplyLinkTests {
    @Test func `a reply to a recorded message is sent linked to it`() {
        let request = OpenClawChatGatewayRequests.sendMessage(
            sessionKey: "agent:main:a",
            agentID: nil,
            expectedSessionRoutingContract: nil,
            message: "Check the cache key first",
            thinking: nil,
            idempotencyKey: "k",
            attachments: [],
            replyToId: "shared-1")
        #expect(request.params["replyToId"]?.value as? String == "shared-1")
        #expect(request.params["message"]?.value as? String == "Check the cache key first")
    }

    @Test func `a send that isn't a reply carries no link`() {
        let request = OpenClawChatGatewayRequests.sendMessage(
            sessionKey: "agent:main:a",
            agentID: nil,
            expectedSessionRoutingContract: nil,
            message: "hi",
            thinking: nil,
            idempotencyKey: "k",
            attachments: [])
        #expect(request.params["replyToId"] == nil)
    }

    @Test func `the reply target keeps the original's transcript ID`() {
        let target = OpenClawChatReplyTarget(
            messageID: UUID(), text: "Why does it fail?", senderLabel: "obviyus", sourceMessageID: " shared-1 ")
        #expect(target.sourceMessageID == "shared-1")
        let synthetic = OpenClawChatReplyTarget(messageID: UUID(), text: "x", senderLabel: "y")
        #expect(synthetic.sourceMessageID == nil)
    }
}
