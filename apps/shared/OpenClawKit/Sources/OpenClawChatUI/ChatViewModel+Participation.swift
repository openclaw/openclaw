import Foundation
import Observation
import OpenClawKit
import OpenClawProtocol

/// Your own turn waiting for the session creator.
@MainActor
@Observable
final class ChatSessionParticipationState {
    var approval: OpenClawSessionParticipantApproval?
    @ObservationIgnored var approvalExpiry: Task<Void, Never>?
}

/// What other people do in a shared chat that the chat itself shows: your turn waiting for the
/// creator's approval.
extension OpenClawChatViewModel {
    var sessionParticipation: ChatSessionParticipationState {
        self.sessionPresence.participation
    }

    func handleParticipantApproval(_ approval: OpenClawSessionParticipantApproval) {
        guard self.healthOK,
              self.matchesCurrentSessionKey(
                  incoming: approval.sessionKey,
                  agentId: self.currentSessionSnapshot().deliveryAgentID,
                  current: self.sessionKey)
        else { return }
        // A newer record for another approval or a terminal one replaces the notice.
        if let current = self.sessionParticipation.approval, current.approvalId == approval.approvalId,
           current.updatedAtMs > approval.updatedAtMs { return }
        let now = Date().timeIntervalSince1970 * 1000
        guard approval.isPending, approval.expiresAtMs > now else {
            if self.sessionParticipation.approval?.approvalId == approval.approvalId { self.clearParticipantApproval() }
            return
        }
        self.sessionParticipation.approval = approval
        self.sessionParticipation.approvalExpiry?.cancel()
        let id = approval.approvalId
        let wait = UInt64(max(0, approval.expiresAtMs - now) * 1_000_000)
        self.sessionParticipation.approvalExpiry = Task { [weak self] in
            try? await Task.sleep(nanoseconds: wait)
            guard !Task.isCancelled, self?.sessionParticipation.approval?.approvalId == id else { return }
            self?.clearParticipantApproval()
        }
    }

    func clearParticipantApproval() {
        self.sessionParticipation.approvalExpiry?.cancel()
        self.sessionParticipation.approvalExpiry = nil
        self.sessionParticipation.approval = nil
    }

    /// The notice for this chat only; a stale one from the previous chat never shows.
    var currentParticipantApproval: OpenClawSessionParticipantApproval? {
        guard let approval = self.sessionParticipation.approval,
              self.matchesCurrentSessionKey(
                  incoming: approval.sessionKey,
                  agentId: self.currentSessionSnapshot().deliveryAgentID,
                  current: self.sessionKey)
        else { return nil }
        return approval
    }

    /// A route change drops everything read from the previous connection.
    func resetSessionParticipation() {
        self.clearParticipantApproval()
    }
}
