import Foundation
import Observation
import OpenClawKit
import OpenClawProtocol

/// Your own turn waiting for the session creator, and the suggestions waiting for the owner.
@MainActor
@Observable
final class ChatSessionParticipationState {
    var approval: OpenClawSessionParticipantApproval?
    @ObservationIgnored var approvalExpiry: Task<Void, Never>?
    var suggestions = ChatSessionSuggestionsState()
    @ObservationIgnored var suggestionsTask: Task<Void, Never>?
}

/// What other people do in a shared chat that the chat itself shows: your turn waiting for the
/// creator's approval, and suggestions waiting for the owner.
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

    func handleSessionSuggestionEvent(_ event: OpenClawSessionSuggestionEvent) {
        guard self.healthOK, let target = self.sessionParticipation.suggestions.target,
              target == self.currentSessionTarget,
              self.matchesCurrentSessionKey(
                  incoming: event.suggestion.sessionKey,
                  agentId: event.suggestion.agentId,
                  current: self.sessionKey)
        else { return }
        self.sessionParticipation.suggestions.apply(event.suggestion)
    }

    /// Reads the session's pending suggestions once per chat; events keep them current.
    func syncSessionSuggestions() {
        let target = self.currentSessionTarget
        guard !self.usesWebConversation, self.healthOK, !self.isTransportDetached,
              OpenClawChatSessionKey.catalogSource(self.sessionKey) == nil
        else {
            self.resetSessionSuggestions()
            return
        }
        guard self.sessionParticipation.suggestions.target != target else { return }
        self.resetSessionSuggestions()
        self.sessionParticipation.suggestions.target = target
        let session = self.currentSessionSnapshot()
        self.sessionParticipation.suggestionsTask = Task { [weak self] in
            guard let self, let lease = await self.transport.acquireCollaborationRouteLease(),
                  lease.supports("session.suggestions.list") else { return }
            var params = ["sessionKey": AnyCodable(session.key)]
            if let agentID = session.deliveryAgentID { params["agentId"] = AnyCodable(agentID) }
            let request = OpenClawChatGatewayRequest(
                method: "session.suggestions.list",
                params: params,
                timeoutMs: 10000)
            do {
                let result = try await lease.request(request, as: OpenClawSessionSuggestionsList.self)
                guard !Task.isCancelled, self.sessionParticipation.suggestions.target == target else { return }
                self.sessionParticipation.suggestions.role = result.role
                for suggestion in result.suggestions where suggestion.isPending {
                    self.sessionParticipation.suggestions.apply(suggestion)
                }
            } catch {
                // Suggestions are optional chrome: the chat itself still works without them.
                chatUILogger.error("session suggestions load failed: \(error.localizedDescription, privacy: .public)")
            }
        }
    }

    /// Sends, queues, hands to the composer, or dismisses a suggestion. The Gateway's answer, not
    /// this tap, decides what happened; a failure keeps the suggestion and says so.
    @discardableResult
    func resolveSessionSuggestion(_ suggestion: OpenClawSessionSuggestion, resolution: String) async -> Bool {
        let target = self.currentSessionTarget
        guard self.sessionParticipation.suggestions.target == target, self.sessionParticipation.suggestions.canResolve,
              self.sessionParticipation.suggestions.resolving.insert(suggestion.id).inserted
        else { return false }
        defer { self.sessionParticipation.suggestions.resolving.remove(suggestion.id) }
        let params = [
            "sessionKey": AnyCodable(suggestion.sessionKey),
            "agentId": AnyCodable(suggestion.agentId),
            "id": AnyCodable(suggestion.id),
            "resolution": AnyCodable(resolution),
        ]
        let request = OpenClawChatGatewayRequest(
            method: "session.suggestions.resolve",
            params: params,
            timeoutMs: 15000)
        do {
            guard let lease = await self.transport.acquireCollaborationRouteLease(),
                  lease.supports("session.suggestions.resolve") else { throw CancellationError() }
            struct Resolved: Decodable { let suggestion: OpenClawSessionSuggestion }
            let resolved = try await lease.request(request, as: Resolved.self)
            guard self.sessionParticipation.suggestions.target == target else { return false }
            self.sessionParticipation.suggestions.apply(resolved.suggestion)
            if resolution == "edit" { self.input = suggestion.text }
            return true
        } catch {
            guard self.sessionParticipation.suggestions.target == target else { return false }
            self.errorText = String(localized: "Couldn’t update the suggestion. Try again.")
            return false
        }
    }

    func resetSessionSuggestions() {
        self.sessionParticipation.suggestionsTask?.cancel()
        self.sessionParticipation.suggestionsTask = nil
        self.sessionParticipation.suggestions = ChatSessionSuggestionsState()
    }

    /// A route change drops everything read from the previous connection.
    func resetSessionParticipation() {
        self.clearParticipantApproval()
        self.resetSessionSuggestions()
    }
}
