import Foundation
import Observation

@MainActor
@Observable
final class ChatMessageReactionState {
    struct Target: Equatable {
        let session: OpenClawChatViewModel.SessionSnapshot
        let sessionID: String
    }

    @MainActor
    @Observable
    final class Message {
        var summaries: [OpenClawChatReactionSummary] = []
        var error: String?
        var pendingEmojis: Set<String> = []
        @ObservationIgnored var writeTail: Task<Void, Never>?
        @ObservationIgnored var revision: UInt64 = 0

        func updateSummaries(_ summaries: [OpenClawChatReactionSummary]) {
            guard self.summaries != summaries else { return }
            self.summaries = summaries
        }
    }

    @ObservationIgnored private var messages: [String: Message] = [:]
    var lease: OpenClawChatReactionsRouteLease?
    var target: Target?
    @ObservationIgnored var readUpdates: [String: [OpenClawChatReactionSummary]]?
    let refreshID = UUID()
    @ObservationIgnored var refreshTask: Task<Void, Never>?

    func message(_ id: String) -> Message {
        if let message = self.messages[id] { return message }
        let message = Message()
        self.messages[id] = message
        return message
    }

    func applySnapshot(_ summaries: [String: [OpenClawChatReactionSummary]]) {
        let active = self.messages.compactMap { id, message in
            !message.summaries.isEmpty || !message.pendingEmojis.isEmpty ? id : nil
        }
        for id in Set(active).union(summaries.keys) {
            let message = self.message(id)
            message.revision &+= 1
            message.updateSummaries(summaries[id] ?? [])
        }
    }
}

extension OpenClawChatViewModel {
    public var reactionContextID: UUID {
        self.reactionState.refreshID
    }

    public var viewerReactionUserID: String? {
        self.reactionState.lease?.access.userID
    }

    public func messageReactions(for message: OpenClawChatMessage) -> [OpenClawChatReactionSummary] {
        guard let target = self.reactionState.target,
              let messageID = ChatPayloadDecoding.trimmedNonEmptyString(message.transcriptMessageID)
        else { return [] }
        let summaries = self.reactionState.message(messageID).summaries
        guard !summaries.isEmpty, self.isCurrentReactionTarget(target),
              self.savedReactionMessageID(message) != nil
        else { return [] }
        return summaries
    }

    public func isReactionPending(for message: OpenClawChatMessage, emoji: String) -> Bool {
        message.transcriptMessageID.map {
            self.reactionState.message($0).pendingEmojis.contains(emoji)
        } ?? false
    }

    public func reactionError(for message: OpenClawChatMessage) -> String? {
        guard self.reactionState.target != nil else { return nil }
        return message.transcriptMessageID.flatMap { self.reactionState.message($0).error }
    }

    public func canReact(to message: OpenClawChatMessage) -> Bool {
        self.savedReactionMessageID(message) != nil && self.canOfferMessageReactions
    }

    var canOfferMessageReactions: Bool {
        guard self.hasCurrentSessionMetadata,
              let target = self.reactionState.target,
              self.isCurrentReactionTarget(target)
        else { return false }
        return self.sessionAllowsReactions
    }

    func reactionPill(for message: OpenClawChatMessage) -> (reactions: [OpenClawChatReactionSummary], canReact: Bool)? {
        let reactions = self.messageReactions(for: message)
        guard !reactions.isEmpty else { return nil }
        return (reactions, self.hasCurrentSessionMetadata && self.sessionAllowsReactions)
    }

    private var sessionAllowsReactions: Bool {
        guard let access = self.reactionState.lease?.access,
              let session = self.currentSessionEntry()
        else { return false }
        return access.canReact(
            sharingRole: session.sharingRole?.rawValue,
            visibility: session.visibility?.rawValue,
            archived: session.isArchived,
            catalog: OpenClawChatSessionKey.catalogSource(self.sessionKey) != nil)
    }

    public func toggleMessageReaction(message: OpenClawChatMessage, emoji: String) async {
        guard OpenClawChatReactionEmoji.isValid(emoji),
              self.canReact(to: message),
              let messageID = self.savedReactionMessageID(message),
              let target = self.reactionState.target,
              let lease = self.reactionState.lease
        else { return }
        let state = self.reactionState
        let reactions = state.message(messageID)
        guard !reactions.pendingEmojis.contains(emoji) else { return }
        reactions.pendingEmojis.insert(emoji)
        let remove = reactions.summaries.contains { summary in
            summary.emoji == emoji && summary.identities.contains { $0.id == lease.access.userID }
        }
        let previous = reactions.writeTail
        let task = Task { [weak self] in
            defer {
                reactions.pendingEmojis.remove(emoji)
                if reactions.pendingEmojis.isEmpty {
                    reactions.writeTail = nil
                }
            }
            await previous?.value
            guard let self, await lease.isCurrent(), self.reactionState === state, self.canReact(to: message)
            else { return }
            reactions.error = nil
            let revision = reactions.revision
            do {
                let result = try await lease.set(
                    sessionKey: target.session.key,
                    agentID: target.session.deliveryAgentID,
                    messageID: messageID,
                    emoji: emoji,
                    remove: remove)
                guard self.reactionState === state,
                      self.isCurrentReactionTarget(target),
                      self.savedReactionMessageID(message) != nil,
                      result.messageID == messageID,
                      reactions.revision == revision
                else { return }
                reactions.updateSummaries(result.reactions)
                state.readUpdates?[messageID] = result.reactions
            } catch {
                guard await lease.isCurrent(), self.reactionState === state,
                      self.isCurrentReactionTarget(target), self.savedReactionMessageID(message) != nil
                else { return }
                if let toasts = self.statusStrip.toasts {
                    toasts.post(.failure(String(localized: "Couldn’t save reaction")))
                } else {
                    reactions.error = error.localizedDescription
                }
            }
        }
        reactions.writeTail = task
        await task.value
    }

    func resetSessionReactions() {
        self.reactionState.refreshTask?.cancel()
        // Pending work keeps its old context; it cannot clear a new session's pending state.
        self.reactionState = ChatMessageReactionState()
    }

    func syncSessionReactions(refreshMetadata: Bool = false) {
        self.syncSessionPresence()
        self.syncSessionSuggestions()
        guard !self.usesWebConversation, self.healthOK, !self.isTransportDetached,
              self.hasAppliedLiveHistory,
              OpenClawChatSessionKey.catalogSource(self.sessionKey) == nil,
              let sessionID = self.reactionSessionID
        else {
            self.resetSessionReactions()
            return
        }
        let target = ChatMessageReactionState.Target(session: self.currentSessionSnapshot(), sessionID: sessionID)
        guard self.historyMatchesReactionTarget(target) else {
            self.resetSessionReactions()
            return
        }
        guard self.reactionState.target != target else { return }
        self.resetSessionReactions()
        self.reactionState.target = target
        self.reactionState.readUpdates = [:]
        let state = self.reactionState
        state.refreshTask = Task { [weak self] in
            await self?.loadSessionReactions(target, state: state, refreshMetadata: refreshMetadata)
        }
    }

    func handleSessionReactionEvent(_ event: OpenClawChatReactionEvent) {
        guard self.healthOK,
              self.currentSessionSnapshot().deliveryAgentID.map({
                  $0 == event.agentID.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
              }) ?? true,
              self.matchesCurrentSessionKey(
                  incoming: event.sessionKey, agentId: event.agentID, current: self.sessionKey),
              event.sessionID == self.reactionSessionID,
              OpenClawChatSessionKey.catalogSource(self.sessionKey) == nil
        else { return }
        self.syncSessionReactions()
        guard let target = self.reactionState.target, self.isCurrentReactionTarget(target) else { return }
        let message = self.reactionState.message(event.messageID)
        message.revision &+= 1
        self.reactionState.readUpdates?[event.messageID] = event.reactions
        message.updateSummaries(event.reactions)
    }

    private var reactionSessionID: String? {
        let sessionID = self.hasCurrentSessionMetadata
            ? self.currentSessionEntry()?.sessionId ?? self.sessionId : self.sessionId
        return ChatPayloadDecoding.trimmedNonEmptyString(sessionID)
    }

    private func savedReactionMessageID(_ message: OpenClawChatMessage) -> String? {
        let role = message.role.lowercased()
        guard role == "user" || role == "assistant",
              let messageID = ChatPayloadDecoding.trimmedNonEmptyString(message.transcriptMessageID),
              self.messages.contains(where: { $0.transcriptMessageID == messageID && $0.role.lowercased() == role })
        else { return nil }
        return messageID
    }

    private func isCurrentReactionTarget(_ target: ChatMessageReactionState.Target) -> Bool {
        self.healthOK && self.isCurrentSession(target.session) &&
            self.currentSessionSnapshot().deliveryAgentID == target.session.deliveryAgentID &&
            self.reactionState.target == target && self.reactionSessionID == target.sessionID &&
            self.historyMatchesReactionTarget(target)
    }

    private func historyMatchesReactionTarget(_ target: ChatMessageReactionState.Target) -> Bool {
        self.sessionId.map { $0 == target.sessionID } ?? true
    }

    private func loadSessionReactions(
        _ target: ChatMessageReactionState.Target,
        state: ChatMessageReactionState,
        refreshMetadata: Bool) async
    {
        defer {
            state.readUpdates = nil
            state.refreshTask = nil
        }
        guard let lease = await self.transport.acquireReactionsRouteLease(),
              await lease.isCurrent(),
              self.reactionState === state,
              self.isCurrentReactionTarget(target)
        else { return }
        self.reactionState.lease = lease
        if refreshMetadata, !self.hasCurrentSessionMetadata {
            #if os(iOS)
            await self.fetchSessions(limit: 50, sessionSnapshot: target.session, openChatOnly: true)
            if self.currentSessionEntry() == nil {
                await self.fetchSessions(
                    limit: Self.sessionListFetchLimit, sessionSnapshot: target.session, openChatOnly: true)
            }
            #else
            await self.fetchSessions(limit: Self.sessionListFetchLimit, sessionSnapshot: target.session)
            #endif
        }
        guard self.isCurrentReactionTarget(target), lease.access.canList else { return }
        do {
            let result = try await lease.list(sessionKey: target.session.key, agentID: target.session.deliveryAgentID)
            guard await lease.isCurrent(),
                  self.reactionState === state,
                  self.isCurrentReactionTarget(target),
                  result.sessionID == target.sessionID
            else { return }
            // Events committed after the read began outrank its older snapshot.
            let merged = result.reactions.merging(self.reactionState.readUpdates ?? [:]) { _, new in new }
            state.applySnapshot(merged)
        } catch {
            guard await lease.isCurrent(),
                  self.reactionState === state,
                  self.isCurrentReactionTarget(target)
            else { return }
            // A background load: the messages still show, only their reactions are missing.
            chatUILogger.error("chat reactions load failed: \(error.localizedDescription, privacy: .public)")
        }
    }
}
