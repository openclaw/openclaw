import Foundation
import OpenClawChatUI

/// `--openclaw-participant-approval-fixture` (your turn waits for the creator) and
/// `--openclaw-suggestion-fixture` (obviyus's suggestion waits for you). Screenshots only.
extension LocalFixtureChatStore {
    static var participantApprovalFixture: Bool {
        ProcessInfo.processInfo.arguments.contains("--openclaw-participant-approval-fixture")
    }

    static var suggestionFixture: Bool {
        ProcessInfo.processInfo.arguments.contains("--openclaw-suggestion-fixture")
    }

    func publishParticipationFixture(sessionKey: String) {
        guard Self.participantApprovalFixture else { return }
        let now = Int(Date().timeIntervalSince1970 * 1000)
        let wire = #"{"sessionKey":"\#(sessionKey)","approvalId":"fixture-approval","runId":"fixture-run","#
            + #""participantId":"fixture-you","status":"pending","expiresAtMs":\#(now + 600_000),"#
            + #""updatedAtMs":\#(now)}"#
        if let approval = try? JSONDecoder().decode(OpenClawSessionParticipantApproval.self, from: Data(wire.utf8)) {
            self.publish(.sessionParticipantApproval(approval))
        }
    }

    /// The chat's history; with the approval fixture, your turn starts waiting just after it loads.
    func historyWithParticipation(sessionKey: String) throws -> OpenClawChatHistoryPayload {
        let history = try self.history(sessionKey: sessionKey)
        if Self.participantApprovalFixture {
            Task {
                try? await Task.sleep(nanoseconds: 600_000_000)
                self.publishParticipationFixture(sessionKey: history.sessionKey)
            }
        }
        return history
    }

    /// obviyus's suggestion, in the given state.
    private static func suggestion(sessionKey: String, state: String) -> String {
        #"{"id":"fixture-suggestion","sessionKey":"\#(sessionKey)","agentId":"main","#
            + #""author":{"type":"human","id":"mock-user-obviyus","label":"obviyus"},"#
            + #""text":"Clear the cache, rerun the build, and post the log link here.","#
            + #""createdAt":1,"state":"\#(state)"}"#
    }

    static func suggestionsList(_ request: OpenClawChatGatewayRequest) throws -> Data {
        let sessionKey = request.params["sessionKey"]?.value as? String ?? "main"
        let pending = self.suggestion(sessionKey: sessionKey, state: "pending")
        let suggestions = Self.suggestionFixture ? "[" + pending + "]" : "[]"
        return Data(#"{"suggestions":\#(suggestions),"role":"owner"}"#.utf8)
    }

    static func resolveSuggestion(_ request: OpenClawChatGatewayRequest) throws -> Data {
        let sessionKey = request.params["sessionKey"]?.value as? String ?? "main"
        let state = request.params["resolution"]?.value as? String == "dismiss" ? "dismissed" : "accepted"
        return Data(#"{"suggestion":\#(self.suggestion(sessionKey: sessionKey, state: state))}"#.utf8)
    }
}
