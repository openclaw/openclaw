import Foundation
import OpenClawChatUI

/// `--openclaw-participant-approval-fixture`: your turn waits for the creator. Screenshots only.
extension LocalFixtureChatStore {
    static var participantApprovalFixture: Bool {
        ProcessInfo.processInfo.arguments.contains("--openclaw-participant-approval-fixture")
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
}
