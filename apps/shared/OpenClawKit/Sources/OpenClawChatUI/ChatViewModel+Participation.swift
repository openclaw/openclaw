import Foundation
import Observation
import OpenClawKit
import OpenClawProtocol

/// Your own turn waiting for the session creator, and the suggestions waiting for the owner.
@MainActor
@Observable
final class ChatSessionParticipationState {
    @MainActor
    final class DraftEdit {
        let target: OpenClawChatSessionTarget
        let key: String
        let routeID: UUID
        let userID: String
        var leftSource = false
        var acceptedText: String?

        init(target: OpenClawChatSessionTarget, key: String, routeID: UUID, userID: String) {
            self.target = target
            self.key = key
            self.routeID = routeID
            self.userID = userID
        }
    }

    @ObservationIgnored var draftEdits: [DraftEdit] = []
    @ObservationIgnored var draftAccess: (
        session: OpenClawChatViewModel.SessionSnapshot,
        lease: OpenClawChatCollaborationRouteLease)?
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

    nonisolated static let participantApprovalStripID = "participant-approval"

    /// The status strip's line while your turn waits for the session creator. Only the creator decides, so it
    /// has no button; it leaves when the approval ends or expires. The chat's strip owner clears it, so it
    /// does not depend on the order of a chat switch.
    nonisolated static func participantApprovalStatus() -> OpenClawChatStatus {
        OpenClawChatStatus(
            id: self.participantApprovalStripID,
            priority: OpenClawChatStatusPriority.participantApproval,
            text: String(localized: "Waiting for the creator’s approval"),
            tone: .info,
            systemImage: "hourglass",
            scope: .app)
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
            guard let self else { return }
            let route = await self.transport.acquireCollaborationRouteLease()
            guard !Task.isCancelled, self.isCurrentSession(session),
                  self.sessionParticipation.suggestions.target == target else { return }
            guard let lease = route else { return }
            self.sessionParticipation.draftEdits.removeAll {
                !lease.hasOperatorWriteAccess || !lease.supports("session.suggestions.resolve") ||
                    $0.routeID != lease.routeID || $0.userID != lease.userID
            }
            guard lease.supports("session.suggestions.list") else {
                self.discardSuggestionDraftEdits(for: target)
                return
            }
            if lease.supports("session.suggestions.add") { self.sessionParticipation.suggestions.addLease = lease }
            let request = self.suggestionListRequest(for: session)
            do {
                let result = try await lease.request(request, as: OpenClawSessionSuggestionsList.self)
                guard !Task.isCancelled, self.isCurrentSession(session),
                      self.sessionParticipation.suggestions.target == target else { return }
                self.sessionParticipation.suggestions.role = result.role
                for suggestion in result.suggestions where suggestion.isPending {
                    self.sessionParticipation.suggestions.apply(suggestion)
                }
                if self.sessionParticipation.suggestions.canResolve, lease.hasOperatorWriteAccess,
                   lease.supports("session.suggestions.resolve"), lease.userID != nil
                {
                    self.sessionParticipation.draftAccess = (session, lease)
                    await self.deliverAcceptedSuggestionDrafts(justListed: true)
                } else {
                    self.discardSuggestionDraftEdits(for: target)
                }
            } catch {
                guard !Task.isCancelled, self.isCurrentSession(session),
                      self.sessionParticipation.suggestions.target == target else { return }
                self.discardSuggestionDraftEditsIfDenied(error, for: target)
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
              self.sessionParticipation.suggestions.pending.contains(suggestion),
              self.sessionParticipation.suggestions.resolving.insert(suggestion.id).inserted
        else { return false }
        let session = self.currentSessionSnapshot()
        let listing = self.sessionParticipation.suggestionsTask
        func ownsResolution() -> Bool {
            self.sessionParticipation.suggestions.target == target &&
                self.sessionParticipation.suggestionsTask == listing
        }
        var draftEdit: ChatSessionParticipationState.DraftEdit?
        defer {
            if let draftEdit, draftEdit.acceptedText == nil {
                self.sessionParticipation.draftEdits.removeAll { $0 === draftEdit }
            }
            if ownsResolution() {
                self.sessionParticipation.suggestions.resolving.remove(suggestion.id)
            }
        }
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
                  lease.supports("session.suggestions.resolve"), self.isCurrentSession(session), ownsResolution()
            else { throw CancellationError() }
            if resolution == "edit", let userID = lease.userID, !userID.isEmpty,
               lease.hasOperatorWriteAccess, let access = self.sessionParticipation.draftAccess,
               access.session == session, access.lease.routeID == lease.routeID, access.lease.userID == userID
            {
                let edit = ChatSessionParticipationState.DraftEdit(
                    target: target, key: self.visibleComposerKey, routeID: lease.routeID, userID: userID)
                self.sessionParticipation.draftEdits.append(edit)
                draftEdit = edit
            }
            let resolved = try await lease.request(request, as: OpenClawSessionSuggestionResult.self)
            guard self.isCurrentSession(session), ownsResolution() else {
                if !self.isTransportDetached, let draftEdit, draftEdit.leftSource,
                   self.sessionParticipation.draftEdits.contains(where: { $0 === draftEdit }),
                   resolved.suggestion.state == "accepted", resolved.suggestion.id == suggestion.id,
                   resolved.suggestion.sessionKey == suggestion.sessionKey,
                   resolved.suggestion.agentId == suggestion.agentId
                {
                    draftEdit.acceptedText = resolved.suggestion.text
                    await self.deliverAcceptedSuggestionDrafts()
                }
                return false
            }
            self.sessionParticipation.suggestions.apply(resolved.suggestion)
            if resolution == "edit" {
                self.appendAcceptedSuggestion(suggestion.text)
            }
            return true
        } catch {
            guard self.isCurrentSession(session), ownsResolution() else { return false }
            self.errorText = String(localized: "Couldn’t update the suggestion. Try again.")
            return false
        }
    }

    private func suggestionListRequest(for session: SessionSnapshot) -> OpenClawChatGatewayRequest {
        var params = ["sessionKey": AnyCodable(session.key)]
        if let agentID = session.deliveryAgentID { params["agentId"] = AnyCodable(agentID) }
        return OpenClawChatGatewayRequest(method: "session.suggestions.list", params: params, timeoutMs: 10000)
    }

    private func appendAcceptedSuggestion(_ text: String) {
        self.editComposerDraft { current in
            current.utf8.elementsEqual(text.utf8) ? current : OpenClawChatComposerDraft.appending(text, to: current)
        }
    }

    func leaveSuggestionDraftSource(_ key: String) {
        let state = self.sessionParticipation
        guard !state.draftEdits.isEmpty else { return }
        for edit in state.draftEdits where edit.key == key {
            edit.leftSource = true
        }
        self.resetSessionSuggestions()
    }

    private func discardSuggestionDraftEditsIfDenied(_ error: Error, for target: OpenClawChatSessionTarget) {
        if let error = error as? GatewayResponseError,
           ["FORBIDDEN", "INVALID_REQUEST", "UNAUTHORIZED", "NOT_PAIRED"].contains(error.code)
        {
            self.discardSuggestionDraftEdits(for: target)
        }
    }

    private func discardSuggestionDraftEdits(for target: OpenClawChatSessionTarget) {
        self.sessionParticipation.draftEdits.removeAll { $0.target == target }
    }

    func deliverAcceptedSuggestionDrafts(justListed: Bool = false) async {
        let state = self.sessionParticipation
        guard !state.draftEdits.isEmpty else { return }
        let target = self.currentSessionTarget
        let key = self.visibleComposerKey
        guard state.draftEdits.contains(where: { $0.target == target && $0.acceptedText != nil }),
              let access = state.draftAccess, self.isCurrentSession(access.session),
              self.composerDraftStore == nil || self.composerDraftKey == key else { return }
        let listing = state.suggestionsTask
        func stillVisible() -> Bool {
            !Task.isCancelled && self.isCurrentSession(access.session) && state.suggestionsTask == listing &&
                state.suggestions.target == target && state.suggestions.canResolve && self.healthOK &&
                !self.usesWebConversation && self.visibleComposerKey == key &&
                (self.composerDraftStore == nil || self.composerDraftKey == key)
        }
        guard stillVisible() else { return }
        let lease = access.lease
        if !justListed {
            let live = await self.transport.acquireCollaborationRouteLease()
            guard stillVisible() else { return }
            guard let live, live.routeID == lease.routeID, live.userID == lease.userID,
                  live.hasOperatorWriteAccess, live.supports("session.suggestions.resolve"),
                  live.supports("session.suggestions.list")
            else {
                self.discardSuggestionDraftEdits(for: target)
                return
            }
            do {
                let result = try await live.request(
                    self.suggestionListRequest(for: access.session), as: OpenClawSessionSuggestionsList.self)
                guard stillVisible() else { return }
                guard ChatSessionSuggestionsState.canResolve(role: result.role) else {
                    self.discardSuggestionDraftEdits(for: target)
                    return
                }
            } catch {
                if stillVisible() { self.discardSuggestionDraftEditsIfDenied(error, for: target) }
                return
            }
        }
        guard self.activeSessionEntry()?.isArchived != true else {
            self.discardSuggestionDraftEdits(for: target)
            return
        }
        for edit in state.draftEdits where edit.target == target && edit.key == key {
            guard let text = edit.acceptedText, edit.routeID == lease.routeID, edit.userID == lease.userID
            else { continue }
            state.draftEdits.removeAll { $0 === edit }
            self.appendAcceptedSuggestion(text)
        }
    }

    var usesSuggestionComposer: Bool {
        self.activeSessionEntry()?.usesSuggestionComposer == true && !self.usesWebConversation
    }

    var canSubmitSuggestion: Bool {
        self.canAcceptSuggestion && !self.input.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    var canAcceptSuggestion: Bool {
        let state = self.sessionParticipation.suggestions
        guard self.healthOK, !self.isTransportDetached, !self.isSwitchingSessionBranch,
              let row = self.activeSessionEntry(), row.usesSuggestionComposer, !row.isArchived,
              state.target == self.currentSessionTarget, let lease = state.addLease, !state.isAdding,
              row.invitedAccess == .suggest || (lease.hasMultiplePeople == true && lease.hasOperatorWriteAccess)
        else { return false }
        return self.composerAttachments.isEmpty && self.composerPreparingAttachments.isEmpty &&
            self.composerMentionPicks.isEmpty && self.replyTarget == nil
    }

    func submitSuggestion() -> Task<Void, Never>? {
        guard self.canSubmitSuggestion, let lease = self.sessionParticipation.suggestions.addLease else { return nil }
        let session = self.currentSessionSnapshot()
        let text = self.input
        let key = self.visibleComposerKey
        let revision = self.composerRevision(for: session.key)
        let stored = self.composerDraftKey == key
        let recalled = self.inputHistoriesBySession[key]?.isRecalling == true
        self.sessionParticipation.suggestions.isAdding = true
        self.errorText = nil
        return Task {
            var params = ["sessionKey": AnyCodable(session.key), "text": AnyCodable(text)]
            if let agentID = session.deliveryAgentID { params["agentId"] = AnyCodable(agentID) }
            let request = OpenClawChatGatewayRequest(
                method: "session.suggestions.add",
                params: params,
                timeoutMs: 15000)
            let isCurrent = {
                self.isCurrentSession(session) && self.sessionParticipation.suggestions.addLease?.routeID == lease
                    .routeID
            }
            defer { if isCurrent() { self.sessionParticipation.suggestions.isAdding = false } }
            do {
                let result = try await lease.request(request, as: OpenClawSessionSuggestionResult.self)
                if isCurrent() { self.sessionParticipation.suggestions.apply(result.suggestion) }
                await self.retireSubmittedSuggestionDraft(
                    text, key: key, revision: revision, stored: stored, recalled: recalled)
            } catch {
                guard isCurrent() else { return }
                self.errorText = String(localized: "Couldn’t send the suggestion. Try again.")
            }
        }
    }

    func resetSessionSuggestions() {
        if let target = self.sessionParticipation.suggestions.target {
            self.sessionParticipation.draftEdits.removeAll { $0.target == target && !$0.leftSource }
        }
        self.sessionParticipation.draftAccess = nil
        self.sessionParticipation.suggestionsTask?.cancel()
        self.sessionParticipation.suggestionsTask = nil
        self.sessionParticipation.suggestions = ChatSessionSuggestionsState()
    }

    /// A route change drops everything read from the previous connection.
    func resetSessionParticipation() {
        self.sessionParticipation.draftEdits.removeAll()
        self.clearParticipantApproval()
        self.resetSessionSuggestions()
    }
}
