import Foundation
import OpenClawChatUI

/// `--openclaw-participant-approval-fixture` (your turn waits for the creator) and
/// `--openclaw-suggestion-fixture` (obviyus's suggestion waits for you; add
/// `--openclaw-long-suggestion-fixture` for a long one). Screenshots only.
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

    /// With `--openclaw-long-suggestion-fixture`, a suggestion long enough to scroll.
    private static var suggestionText: String {
        guard ProcessInfo.processInfo.arguments.contains("--openclaw-long-suggestion-fixture") else {
            return "Clear the cache, rerun the build, and post the log link here."
        }
        return "Before you merge, clear the CI cache for the iOS job and rerun the build on main. "
            + "If it passes, post the log link here and tag me so I can check the cache key. "
            + "If it fails again on the toolchain step, pin ios-build-v13 in the workflow and open a "
            + "draft PR with that change only. Leave the flaky snapshot test alone for now; I will "
            + "look at it after lunch. Also update the README section on the build cache, since the "
            + "old instructions still say to delete DerivedData by hand."
    }

    /// obviyus's suggestion, in the given state.
    private static func suggestion(sessionKey: String, state: String) -> String {
        #"{"id":"fixture-suggestion","sessionKey":"\#(sessionKey)","agentId":"main","#
            + #""author":{"type":"human","id":"mock-user-obviyus","label":"obviyus"},"#
            + #""text":"\#(self.suggestionText)","#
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
