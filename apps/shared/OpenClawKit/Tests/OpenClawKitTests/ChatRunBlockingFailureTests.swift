import Foundation
import OpenClawProtocol
import Testing
@testable import OpenClawChatUI

@MainActor
struct ChatRunBlockingFailureTests {
    private func event(_ fields: String) throws -> OpenClawChatEventPayload {
        try JSONDecoder().decode(
            OpenClawChatEventPayload.self,
            from: Data(#"{"runId":"r-1","sessionKey":"main","state":"error",\#(fields)}"#.utf8))
    }

    @Test func `a held conversation is busy`() throws {
        let chat = try self.event(#""errorKind":"state_contention","errorMessage":"Session is busy""#)
        #expect(ChatRunBlockingFailure(chat) == .conversationBusy)
    }

    @Test func `the Gateway's refresh guidance means the conversation changed`() throws {
        let message = ChatRunBlockingFailure.sessionRefreshGuidance
        let chat = try self.event(#""errorMessage":"\#(message)""#)
        #expect(ChatRunBlockingFailure(chat) == .conversationChanged)
    }

    @Test func `ChatGPT usage limits tell a personal plan from a workspace`() throws {
        func chat(_ code: String, provider: String = "openai", status: Int = 429) throws -> OpenClawChatEventPayload {
            try self.event(
                #""errorDetail":{"provider":"\#(provider)","httpStatus":\#(status),"providerErrorCode":"\#(code)","#
                    + #""model":"gpt-5"}"#)
        }
        let personal = try chat("subscription_sharing_usage_limit_exceeded")
        let workspace = try chat("subscription_sharing_workplace_individual_usage_limit_exceeded")
        let otherProvider = try chat("subscription_sharing_usage_limit_exceeded", provider: "anthropic")
        let otherStatus = try chat("subscription_sharing_usage_limit_exceeded", status: 500)
        let otherCode = try chat("rate_limit_exceeded")
        #expect(ChatRunBlockingFailure(personal) == .chatGPTUsageLimit(business: false))
        #expect(ChatRunBlockingFailure(workspace) == .chatGPTUsageLimit(business: true))
        #expect(ChatRunBlockingFailure(otherProvider) == nil)
        #expect(ChatRunBlockingFailure(otherStatus) == nil)
        #expect(ChatRunBlockingFailure(otherCode) == nil)
    }

    @Test func `other failures and other states stay out of the strip`() throws {
        let timeout = try self.event(#""errorKind":"timeout","errorMessage":"Timed out""#)
        #expect(ChatRunBlockingFailure(timeout) == nil)
        let final = try JSONDecoder().decode(
            OpenClawChatEventPayload.self,
            from: Data(#"{"runId":"r-1","sessionKey":"main","state":"final","errorKind":"state_contention"}"#.utf8))
        #expect(ChatRunBlockingFailure(final) == nil)
    }

    @Test func `each cause is one fixed sentence with one action that leaves with the next send`() {
        let refresh: @MainActor @Sendable () async -> Void = {}
        let changed = ChatRunBlockingFailure.conversationChanged.status(refresh: refresh)
        #expect(changed.text == "The conversation changed")
        #expect(changed.action?.title == "Refresh")
        let busy = ChatRunBlockingFailure.conversationBusy.status(refresh: refresh)
        #expect(busy.text == "The conversation is busy")
        #expect(busy.action?.title == "Check status")
        let personal = ChatRunBlockingFailure.chatGPTUsageLimit(business: false).status(refresh: refresh)
        #expect(personal.text == "ChatGPT limit reached")
        #expect(personal.action?.title == "Manage usage")
        #expect(personal.providerMark == "openai")
        let workspace = ChatRunBlockingFailure.chatGPTUsageLimit(business: true).status(refresh: refresh)
        #expect(workspace.action?.title == "Ask admin")
        for status in [changed, busy, personal, workspace] {
            #expect(status.id == ChatRunBlockingFailure.stripID)
            #expect(status.isWide)
            #expect(status.clearing == .onSend)
            #expect(status.priority < OpenClawChatStatusPriority.reconnecting)
        }
    }

    @Test func `a chat error that arrives after its lifecycle failure still names the cause`() throws {
        let viewModel = OpenClawChatViewModel(
            sessionKey: "main",
            transport: TestChatTransport(historyResponses: []))
        viewModel.pendingRuns.insert("r-1")
        viewModel.handleTransportEvent(.agent(OpenClawAgentEventPayload(
            runId: "r-1",
            seq: nil,
            stream: "lifecycle",
            ts: 1,
            data: ["phase": AnyCodable("error")])))
        #expect(viewModel.pendingRuns.isEmpty)
        #expect(viewModel.lifecycleFailedLocalRunIDs == ["r-1"])

        let chat = try self.event(#""errorKind":"state_contention","errorMessage":"Session is busy""#)
        viewModel.handleTransportEvent(.chat(chat))
        #expect(viewModel.lifecycleFailedLocalRunIDs.isEmpty)
        #if os(iOS)
        #expect(viewModel.statusStrip.current?.id == ChatRunBlockingFailure.stripID)
        #expect(viewModel.errorText == nil)
        #endif
    }

    @Test func `a stopped reply that could not be saved is its own cause`() throws {
        let chat = try self.event(#""stopReason":"aborted-partial-persistence-failed","errorMessage":"Not saved""#)
        #expect(ChatRunBlockingFailure(chat) == .replyNotSaved)
    }

    @Test func `another client's chat error is not taken for this client's failed run`() throws {
        let viewModel = OpenClawChatViewModel(
            sessionKey: "main",
            transport: TestChatTransport(historyResponses: []))
        let chat = try self.event(#""errorKind":"state_contention","errorMessage":"Session is busy""#)
        viewModel.handleTransportEvent(.chat(chat))
        #expect(viewModel.lifecycleFailedLocalRunIDs.isEmpty)
        #if os(iOS)
        #expect(viewModel.statusStrip.current?.id != ChatRunBlockingFailure.stripID)
        #endif
    }
}
