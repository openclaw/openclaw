import Foundation
import Observation
import OpenClawKit
import OSLog

struct SlashFilterCache {
    let query: String
    let filter: OpenClawChatCommandFilter
    let result: [OpenClawChatCommandChoice]
}

private let chatSendingLogger = Logger(subsystem: "ai.openclaw", category: "OpenClawChatUI")
let localSessionCommands: Set<String> = ["/new", "/reset", "/clear", "/compact"]

extension OpenClawChatViewModel {
    /// The text older builds sent with an attachment-only message. Attachment-only sends now carry
    /// empty text, as the Control UI does; history from older builds still hides this exact text.
    nonisolated static let legacyAttachmentOnlyMessageText = "See attached."

    /// Whether `text` is the legacy attachment-only fallback on a message that has attachments.
    nonisolated static func isLegacyAttachmentOnlyText(_ text: String, in message: OpenClawChatMessage) -> Bool {
        text.trimmingCharacters(in: .whitespacesAndNewlines) == self.legacyAttachmentOnlyMessageText &&
            message.content.contains(where: \.isInlineAttachment)
    }

    public var canSend: Bool {
        if self.usesSuggestionComposer { return self.canSubmitSuggestion }
        return !self.usesWebConversation &&
            !isSubmittingDraft &&
            !isSending &&
            self.composerPreparationAllowsSend &&
            !self.isSwitchingSessionBranch &&
            (!self.hasBlockingRunActivity || self.canSendDuringRun) &&
            self.composerModelAvailabilityMessage == nil &&
            (self.hasDraftToSend || !self.composerPreparingAttachments.isEmpty)
    }

    /// Text and attachments go out during a reply through the outbox, which carries the queue mode
    /// and the attachment bytes, as the Control UI does. Local session commands wait for the reply.
    var canSendDuringRun: Bool {
        let command = Self.slashCommandName(from: self.input).map { "/\($0)" } ?? ""
        return self.outbox != nil && !localSessionCommands.contains(command)
    }

    var canChooseSendMode: Bool {
        !self.usesSuggestionComposer && self.sendsFollowUp && self.canSend &&
            !Self.isSlashCommandDraft(self.input.trimmingCharacters(in: .whitespacesAndNewlines))
    }

    var effectiveFollowUpMode: String? {
        self.defaultFollowUpMode?.rawValue ?? self.activeSessionEntry()?.effectiveQueueMode
    }

    var sendModeChoices: [OpenClawChatQueueMode] {
        guard self.canChooseSendMode else { return [] }
        switch self.effectiveFollowUpMode {
        case "steer": return [.followup]
        case "followup": return [.steer]
        // Other Gateway modes and older Gateways do not have a single opposite.
        default: return [.steer, .followup]
        }
    }

    public var hasDraftToSend: Bool {
        let trimmed = input.trimmingCharacters(in: .whitespacesAndNewlines)
        return !trimmed.isEmpty || !self.composerAttachments.isEmpty
    }

    var sendsFollowUp: Bool {
        self.hasBlockingRunActivity || self.outbox != nil && self.awaitsPromisedResult
    }

    var hasBlockingRunActivity: Bool {
        self.hasPendingRunActivity && !self.hasOnlyHeldRuns
    }

    var hasPendingRunActivity: Bool {
        pendingRunCount > 0 || !self.liveAdvertisedRunIDs.isEmpty ||
            hasActiveSessionRunWithoutChatSnapshot || isSwitchingSessionBranch
    }

    /// Runs Stop can cancel by ID: this client's own sends, plus runs the Gateway advertises for
    /// this chat (a Talk consult starts its run outside the composer, so only the advertisement
    /// names it). Own runs come first; order is stable within each group.
    var abortableRunIDs: [String] {
        var seen = Set<String>()
        return (pendingRuns.sorted() + self.liveAdvertisedRunIDs).filter { seen.insert($0).inserted }
    }

    var hasAbortableRun: Bool {
        !self.abortableRunIDs.isEmpty && !self.hasOnlyHeldRuns
    }

    /// Runs known to be replying. Nil when queued inputs may be advertised too and nothing seen here
    /// tells them apart.
    var replyingRunIDs: [String]? {
        let runIDs = self.abortableRunIDs
        let held = self.gatewayHeldInputRunIDs
        let unconfirmed = self.runsHeldAcrossGap.map { $0.runIDs.subtracting($0.resumedRunIDs) } ?? []
        let replying = runIDs.filter {
            !unconfirmed.contains($0) &&
                (self.pendingRuns.contains($0) && !held.contains($0) || self.runStarted($0))
        }
        return replying.isEmpty ? nil : replying
    }

    var workingIndicatorIdentity: String {
        let run = self.liveUsageRunID
        let selectedRunIDs = run.map { Set([$0]) } ?? []
        var inputs = pendingLocalUserEchoMessageIDsByRunID
        // Adopting the Gateway's copy of the input ends its echo entry but keeps its ID. Without this the
        // line was rebuilt mid-turn: its claw restarted and its label went blank.
        if let run, inputs[run] == nil,
           let input = self.messages.last(where: { $0.role == "user" && $0.workRunID == run })
        {
            inputs[run] = input.id
        }
        return ChatWorkingIdentity.resolve(
            sessionKey: sessionKey,
            pendingRunIDs: selectedRunIDs,
            localUserMessageIDsByRunID: inputs,
            fallbackGeneration: self.runOwnershipGeneration)
    }

    @discardableResult
    public func send(queueMode: OpenClawChatQueueMode? = nil) -> Task<Void, Never>? {
        self.send(queueMode: queueMode, onLocalAcceptance: nil)
    }

    @discardableResult
    func send(queueMode: OpenClawChatQueueMode?, onLocalAcceptance: (@MainActor () -> Void)?) -> Task<Void, Never>? {
        guard !self.usesWebConversation else { return nil }
        if self.usesSuggestionComposer { return self.submitSuggestion() }
        // Reserve the accepted draft before scheduling work so initial route
        // hydration cannot retire its owner before asynchronous validation starts.
        guard let draft = captureSendDraft(queueMode: queueMode, onLocalAcceptance: onLocalAcceptance) else {
            return nil
        }
        isSubmittingDraft = true
        isSendingAttachmentDraft = !draft.attachments.isEmpty || !draft.preparationIDs.isEmpty
        self.statusStrip.didSend()
        self.showOptimisticSend(draft)
        let task = Task {
            guard case let .accepted(response, attempt) = await self.performSend(draft) else { return }
            await self.settleAcceptedLiveSend(response, attempt: attempt)
        }
        self.composerDraftSync.send = task
        return task
    }

    /// The viewer owns this text and attachment. Sending it must never consume or restore the chat composer.
    func sendImageComment(
        _ text: String,
        attachment: OpenClawPendingAttachment,
        replyingTo sourceID: String?,
        in session: SessionSnapshot)
        async -> Bool
    {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty,
              let attachment = await self.imageAttachmentForComment(attachment, in: session),
              !self.hasBlockingRunActivity || self.canSendDuringRun else { return false }
        return await self.sendSeparately(attachment, text: text, replyingTo: sourceID, in: session)
    }

    func sendSeparately(
        _ attachment: OpenClawPendingAttachment?,
        text: String = "",
        replyingTo sourceID: String? = nil,
        in session: SessionSnapshot) async -> Bool
    {
        guard self.isCurrentSession(session), self.canSendSeparately else { return false }
        var draft = SendDraft(
            input: text,
            attachments: attachment.map { [$0] } ?? [],
            preparationIDs: [],
            trimmed: text.trimmingCharacters(in: .whitespacesAndNewlines),
            session: session,
            replyTarget: nil,
            queueMode: self.sendsFollowUp ? self.defaultFollowUpMode : nil,
            composerSessionKey: self.visibleComposerKey,
            composerRevision: self.composerRevision(for: session.key),
            optimisticMessageID: nil,
            isDraftStored: false,
            sessionID: self.composedSessionID,
            isOffline: !self.healthOK)
        draft.isSeparate = true
        draft.attachmentSourceMessageID = sourceID
        self.isSubmittingDraft = true
        self.isSendingAttachmentDraft = attachment != nil
        switch await self.performSend(draft) {
        case let .finished(accepted):
            return accepted
        case let .accepted(response, attempt):
            await self.settleAcceptedLiveSend(response, attempt: attempt)
            return true
        }
    }

    var canSendSeparately: Bool {
        !self.usesWebConversation && !self.usesSuggestionComposer && !self.isSubmittingDraft && !self.isSending &&
            !self.isSwitchingSessionBranch && (!self.hasBlockingRunActivity || self.outbox != nil) &&
            self.composerModelAvailabilityMessage == nil
    }

    public func loadSlashCommandsIfNeeded() {
        guard transport.supportsSlashCommandCatalog, !hasLoadedSlashCommands, !isLoadingSlashCommands else { return }
        Task { await self.loadSlashCommands(force: false) }
    }

    public func refreshSlashCommands() {
        guard transport.supportsSlashCommandCatalog else { return }
        Task { await self.loadSlashCommands(force: true) }
    }

    func retrySlashCommands() async {
        await self.loadSlashCommands(force: true)
    }

    public func slashCommandMatches(
        query: String,
        filter: OpenClawChatCommandFilter) -> [OpenClawChatCommandChoice]
    {
        if let cache = slashFilterCache, cache.query == query, cache.filter == filter {
            return cache.result
        }
        let result = Self.filteredSlashCommands(slashCommands, query: query, filter: filter)
        slashFilterCache = SlashFilterCache(query: query, filter: filter, result: result)
        return result
    }

    public func applySlashCommandSelection(_ command: OpenClawChatCommandChoice) {
        let invocation = command.preferredInvocation.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !invocation.isEmpty else { return }
        input = command.acceptsArgs ? "\(invocation) " : invocation
        errorText = nil
    }

    private func loadSlashCommands(force: Bool) async {
        guard transport.supportsSlashCommandCatalog else { return }
        guard force || !hasLoadedSlashCommands else { return }
        guard !isLoadingSlashCommands else { return }
        let sessionSnapshot = currentSessionSnapshot()
        isLoadingSlashCommands = true
        defer { self.isLoadingSlashCommands = false }

        do {
            let commands = try await transport.listCommands(sessionKey: sessionSnapshot.key)
            guard isCurrentSession(sessionSnapshot) else { return }
            slashCommands = commands
            slashFilterCache = nil
            slashCommandsErrorText = nil
            hasLoadedSlashCommands = true
        } catch {
            guard isCurrentSession(sessionSnapshot) else { return }
            slashCommandsErrorText = error.localizedDescription
        }
    }

    private func waitForSendPreparation(while pending: () -> Bool) async -> Bool {
        while !Task.isCancelled, pending() {
            let (changes, signal) = AsyncStream<Void>.makeStream()
            withObservationTracking {
                _ = pending()
            } onChange: {
                signal.finish()
            }
            var iterator = changes.makeAsyncIterator()
            _ = await iterator.next()
        }
        return !Task.isCancelled
    }

    private func validateSlashCommandDraftForSend(trimmed: String, hasAttachments: Bool) async -> Bool {
        guard let slashName = Self.slashCommandName(from: trimmed) else {
            return true
        }
        guard !slashName.isEmpty else {
            errorText = String(localized: "Choose a command.")
            return false
        }

        guard hasAttachments else { return true }
        await self.loadSlashCommands(force: false)
        guard await self.waitForSendPreparation(while: { self.isLoadingSlashCommands }) else { return false }

        if hasLoadedSlashCommands,
           Self.knownSlashCommandPrefix(in: trimmed[...], commands: slashCommands) != nil,
           hasAttachments
        {
            errorText = String(localized: "Commands can’t include attachments.")
            return false
        }
        return true
    }

    func resetSlashCommandCatalog() {
        slashCommands = []
        slashFilterCache = nil
        slashCommandsErrorText = nil
        hasLoadedSlashCommands = false
    }

    private static func slashCommandName(from text: String) -> String? {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard trimmed.hasPrefix("/"), !trimmed.hasPrefix("//") else { return nil }
        let body = trimmed.dropFirst()
        guard let rawName = body.split(whereSeparator: { $0.isWhitespace }).first else {
            return ""
        }
        let name = rawName.split(separator: "@", maxSplits: 1, omittingEmptySubsequences: true).first ?? ""
        return String(name).trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    }

    static func knownSlashCommandPrefix(
        in text: Substring,
        commands: [OpenClawChatCommandChoice]) -> Substring?
    {
        let token = text.prefix { !$0.isWhitespace }
        guard let name = self.slashCommandName(from: String(token)), !name.isEmpty else { return nil }
        if name == "skill" {
            let skill = text[token.endIndex...].drop(while: \.isWhitespace).prefix { !$0.isWhitespace }
            if !skill.isEmpty, commands.contains(where: {
                $0.source == .skill && self.command($0, matchesInvocationName: skill.lowercased())
            }) {
                return text[..<skill.endIndex]
            }
        }
        return commands.contains { self.command($0, matchesInvocationName: name) } ? token : nil
    }

    private static func command(
        _ command: OpenClawChatCommandChoice,
        matchesInvocationName name: String) -> Bool
    {
        if command.name.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() == name {
            return true
        }
        return command.textAliases.contains { alias in
            self.slashCommandName(from: alias) == name
        }
    }

    private static func filteredSlashCommands(
        _ commands: [OpenClawChatCommandChoice],
        query rawQuery: String,
        filter: OpenClawChatCommandFilter) -> [OpenClawChatCommandChoice]
    {
        let trimmed = rawQuery.trimmingCharacters(in: .whitespacesAndNewlines)
        let withoutSlash = trimmed.hasPrefix("/") ? String(trimmed.dropFirst()) : trimmed
        let normalized = withoutSlash.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let targetsSkills = normalized == "skill" || normalized.hasPrefix("skill ")
        let query = targetsSkills
            ? String(normalized.dropFirst("skill".count)).trimmingCharacters(in: .whitespacesAndNewlines)
            : normalized
        let effectiveFilter: OpenClawChatCommandFilter = targetsSkills && filter == .all ? .skills : filter
        return commands.enumerated()
            .compactMap { index, command -> (Int, Int, OpenClawChatCommandChoice)? in
                switch effectiveFilter {
                case .commands where command.source == .skill, .skills where command.source != .skill:
                    return nil
                default:
                    break
                }
                guard let rank = self.commandSearchRank(command, query: query) else { return nil }
                return (rank, index, command)
            }
            .sorted {
                if $0.0 != $1.0 {
                    return $0.0 < $1.0
                }
                return $0.1 < $1.1
            }
            .map(\.2)
    }

    private static func commandSearchRank(
        _ command: OpenClawChatCommandChoice,
        query: String) -> Int?
    {
        guard !query.isEmpty else { return 0 }
        let names = ([command.name, command.preferredInvocation] + command.textAliases)
            .map { candidate in
                let trimmed = candidate.trimmingCharacters(in: .whitespacesAndNewlines)
                let withoutSlash = trimmed.hasPrefix("/") ? String(trimmed.dropFirst()) : trimmed
                return withoutSlash.lowercased()
            }
            .filter { !$0.isEmpty }
        if names.contains(where: { $0.hasPrefix(query) }) {
            return 0
        }
        if names.contains(where: { $0.contains(query) }) {
            return 1
        }
        if command.description.lowercased().contains(query) {
            return 2
        }
        if command.source.rawValue.contains(query) {
            return 3
        }
        return nil
    }

    private struct SendDraft {
        let input: String
        /// Ready at the tap; the tiles in `preparationIDs` join once staged.
        var attachments: [OpenClawPendingAttachment]
        var preparationIDs: [UUID]
        let trimmed: String
        let session: SessionSnapshot
        let replyTarget: OpenClawChatReplyTarget?
        let queueMode: OpenClawChatQueueMode?
        let composerSessionKey: String
        let composerRevision: UInt64
        /// The send's run or outbox command ID, so the row shown at the tap is the one that is sent.
        let sendID = UUID().uuidString
        /// The row shown at the tap. Nil for a local session command, which is not a chat message.
        let optimisticMessageID: UUID?
        /// The composer had a stored draft at the tap; without one its text lives only in memory.
        let isDraftStored: Bool
        let sessionID: String?
        var isOffline: Bool
        var onLocalAcceptance: (@MainActor () -> Void)?
        var isRecalled = false
        var isSeparate = false
        var attachmentSourceMessageID: String?
        var mentionPicks: [ChatMentionPick] = []

        var outgoingMentions: [OpenClawChatHumanMention] {
            guard !self.mentionPicks.isEmpty else { return [] }
            let leading = self.input.prefix(while: \.isWhitespace).utf16.count
            let text = self.outgoingMessageText
            let offset = text.utf16.count - self.trimmed.utf16.count - leading
            return ChatMentionPick.mentions(in: text, picks: self.mentionPicks, offset: offset)
        }

        /// An attachment-only send carries empty text, as the Control UI sends it. A reply to a recorded
        /// message is sent linked to it, with its own text only (web `chat-send-submit.ts`).
        var outgoingMessageText: String {
            guard let replyTarget, self.replyToID == nil else { return self.trimmed }
            if let question = ChatReplyQuote.sideQuestion(in: self.trimmed) {
                return "/btw\n" + ChatReplyQuote.prepend(message: question, replyTarget: replyTarget)
            }
            return ChatReplyQuote.prepend(message: self.trimmed, replyTarget: replyTarget)
        }

        var replyToID: String? {
            self.attachmentSourceMessageID ?? self.replyTarget?.sourceMessageID
        }
    }

    private struct LiveSendAttempt {
        let draft: SendDraft
        let runId: String
        let storedThinkingLevel: String
        let encodedAttachments: [OpenClawChatAttachmentPayload]
        let userMessageTimestamp: Double
        let userMessageID: UUID
        let acceptedComposerRevision: UInt64?
    }

    private enum AttachmentPersistenceDecision {
        case stop
        case persistIfAvailable
        case liveOnly
    }

    private enum SendOutcome {
        case finished(Bool)
        /// The Gateway took the message. Its history still has to be read, and the next message does not wait.
        case accepted(OpenClawChatSendResponse, LiveSendAttempt)
    }

    private func performSend(_ captured: SendDraft) async -> SendOutcome {
        // Admission covers every validation/probe; local /compact uses the separate isSending flag.
        defer {
            // Whatever stopped the send before it was sent or queued gives the message back.
            self.giveBackOptimisticSend(captured)
            self.isSendingAttachmentDraft = false
            self.isSubmittingDraft = false
        }

        guard let draft = await self.stagedSendDraft(captured) else { return .finished(false) }
        if !draft.isSeparate, await !(self.validateSendDraft(draft)) { return .finished(false) }

        isSending = true
        defer {
            self.isSendingAttachmentDraft = false
            self.isSending = false
            self.giveBackOptimisticSend(captured)
            self.applyDeferredExternalStateIfReady()
        }

        guard await self.validateAttachmentBudgetForSend(draft.attachments, session: draft.session)
        else { return .finished(false) }
        if let opener = self.sessionOpener, opener.key == draft.session.key {
            guard self.isCurrentSession(draft.session), self.isAwaitingSessionOpen else { return .finished(false) }
            return await self.deliverOpeningSend(self.beginLiveSend(draft, tracksRun: false), open: opener.open)
        }
        guard await self.prepareNewChatDraftSettings(for: draft.session) else { return .finished(false) }
        if case let .finished(accepted) = await self.prepareLiveRoute(for: draft) { return .finished(accepted) }
        guard self.composerModelAvailabilityMessage == nil else { return .finished(false) }
        let attempt = self.beginLiveSend(draft)
        return await self.deliverLiveSend(attempt)
    }

    /// Shows the message in the transcript at the tap and empties the composer for the next one. The stored
    /// draft keeps the text and attachments until the send consumes them, so a crash meanwhile loses nothing.
    private func showOptimisticSend(_ draft: SendDraft) {
        guard let messageID = draft.optimisticMessageID else { return }
        self.flushComposerDraftText()
        // Not an edit: the stored draft and its revision stay as they are until the send settles.
        self.isApplyingRecalledInput = true
        self.input = ""
        self.isApplyingRecalledInput = false
        self.clearComposerNotice()
        self.heldAttachmentIDs = Set(draft.attachments.map(\.id) + draft.preparationIDs)
        #if os(iOS)
        inlineVideos.remember(draft.attachments, messageKey: Self.outboxUserIdempotencyKey(draft.sendID))
        #endif
        // A tile still preparing has no bytes yet; its kind comes from the MIME type and the bubble draws
        // it as pending.
        let pending = draft.preparationIDs.compactMap { id in self.preparingAttachments.first { $0.id == id } }
            .map { tile in
                OpenClawChatMessageContent(
                    type: "file",
                    mimeType: tile.mimeType,
                    fileName: tile.fileName,
                    durationSeconds: tile.durationSeconds)
            }
        self.optimisticSendMessageID = messageID
        let mode = draft.queueMode?.rawValue ?? self.activeSessionEntry()?.effectiveQueueMode
        let outboxBacklog = mode != "steer" && mode != "interrupt" &&
            self.outboxStatesByMessageID.values.contains { !$0.isFailed }
        self.optimisticSendQueueMode = draft.queueMode
        // An opening send never queues, and its chat has no health of its own yet.
        self.optimisticSendWaitsForReply = outbox != nil && !self.isAwaitingSessionOpen &&
            (!healthOK || outboxBacklog || self.sendWaitsForReply(runID: draft.sendID, queueMode: draft.queueMode))
        appendMessage(OpenClawChatMessage(
            id: messageID,
            role: "user",
            content: self.optimisticContent(draft) + pending,
            timestamp: Date().timeIntervalSince1970 * 1000,
            idempotencyKey: Self.outboxUserIdempotencyKey(draft.sendID)))
        self.localSendRevision &+= 1
    }

    private func optimisticContent(_ draft: SendDraft) -> [OpenClawChatMessageContent] {
        self.userContent(
            messageText: draft.outgoingMessageText,
            attachments: draft.attachments,
            sessionKey: draft.session.key)
    }

    /// Waits for the tiles the send took to be staged, then shows their bytes in the message. A tile that
    /// fails or is removed ends the send; the tile shows why once the message is back in the composer.
    private func stagedSendDraft(_ captured: SendDraft) async -> SendDraft? {
        guard !captured.preparationIDs.isEmpty else { return captured }
        let ids = Set(captured.preparationIDs)
        guard await self.waitForSendPreparation(while: {
            self.preparingAttachments.contains { ids.contains($0.id) && $0.failure == nil }
        }) else { return nil }
        let staged = captured.preparationIDs.compactMap { id in self.attachments.first { $0.id == id } }
        guard self.isCurrentSession(captured.session), staged.count == ids.count else { return nil }
        var draft = captured
        draft.attachments += staged
        draft.preparationIDs = []
        #if os(iOS)
        inlineVideos.remember(draft.attachments, messageKey: Self.outboxUserIdempotencyKey(draft.sendID))
        #endif
        if let messageID = draft.optimisticMessageID, let index = messages.firstIndex(where: { $0.id == messageID }) {
            var message = messages[index]
            message.content = self.optimisticContent(draft)
            messages[index] = message
            markTimelineChanged()
        }
        return draft
    }

    /// The send took the message: its run or outbox row now owns the transcript row and the attachments.
    private func settleOptimisticSend(_ draft: SendDraft) {
        guard draft.optimisticMessageID != nil, self.optimisticSendMessageID == draft.optimisticMessageID else {
            return
        }
        self.optimisticSendMessageID = nil
        self.optimisticSendWaitsForReply = false
        self.heldAttachmentIDs = []
    }

    private func notifyComposerOfAcceptance(_ draft: SendDraft, revision: UInt64?) {
        guard let notify = draft.onLocalAcceptance, let revision,
              self.isCurrentSession(draft.session), self.visibleComposerKey == draft.composerSessionKey,
              self.composerRevision(for: draft.session.key) == revision else { return }
        notify()
    }

    /// A send stopped before it was sent or queued: the row leaves the transcript and the message goes back to
    /// the composer, above anything typed since. The failing step already said why. Accepted: a chat switch
    /// before this leaves the text in that chat's stored draft, saved at the tap, unless text typed there
    /// after the tap replaced it.
    private func giveBackOptimisticSend(_ draft: SendDraft) {
        guard let messageID = draft.optimisticMessageID, self.optimisticSendMessageID == messageID else { return }
        self.optimisticSendMessageID = nil
        self.optimisticSendWaitsForReply = false
        self.heldAttachmentIDs = []
        self.removeMessage(id: messageID)
        if !draft.isDraftStored, self.visibleComposerKey == draft.composerSessionKey,
           let composer = self.composerDraftSync.replacementComposer?()
        {
            composer.restorePickedDraft(draft)
            return
        }
        guard self.isCurrentSession(draft.session), self.visibleComposerKey == draft.composerSessionKey else {
            if !draft.isDraftStored {
                self.draftsBySession[draft.composerSessionKey] = OpenClawChatComposerDraft.appending(
                    self.draftsBySession[draft.composerSessionKey] ?? "",
                    to: draft.input)
            }
            return
        }
        if self.input.isEmpty, self.composerRevision(for: self.sessionKey) == draft.composerRevision {
            // Nothing typed since the tap, so the stored draft still matches.
            self.isApplyingRecalledInput = true
            self.restorePickedDraft(draft)
            self.isApplyingRecalledInput = false
        } else if !draft.input.isEmpty {
            self.restorePickedDraft(draft)
        }
    }

    private func restorePickedDraft(_ draft: SendDraft) {
        let history = self.inputHistoriesBySession[self.visibleComposerKey]
        let picks = if let history, history.isRecalling {
            history.stashedPicks
        } else {
            self.composerMentionPicks
        }
        var restoredPicks = picks
        self.editComposerDraft { current in
            if current.utf8.elementsEqual(draft.input.utf8), picks == draft.mentionPicks {
                return current
            }
            let combined = OpenClawChatComposerDraft.appending(current, to: draft.input)
            let offset = combined.utf16.count - current.utf16.count
            restoredPicks = draft.mentionPicks + picks.map { $0.shifted(by: offset) }
            return combined
        }
        self.sessionPresence.mentionPicks = restoredPicks
    }

    var composedSessionID: String? {
        self.sessionId ?? (self.hasAppliedLiveHistory ? nil : self.currentSessionEntry()?.sessionId)
    }

    private func captureSendDraft(
        queueMode: OpenClawChatQueueMode?,
        onLocalAcceptance: (@MainActor () -> Void)?) -> SendDraft?
    {
        guard !isSubmittingDraft, !isSending else {
            return nil
        }
        guard self.composerPreparationAllowsSend else {
            // File reads and image processing suspend before publishing the attachment. A send takes the
            // tiles still preparing and waits for them; without a tile it cannot claim that read.
            return nil
        }
        guard !self.isSwitchingSessionBranch,
              !self.hasBlockingRunActivity || self.canSendDuringRun
        else {
            return nil
        }
        let input = self.input
        let attachments = self.composerAttachments
        let preparationIDs = self.composerPreparingAttachments.map(\.id)
        let trimmed = input.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty || !attachments.isEmpty || !preparationIDs.isEmpty else {
            return nil
        }
        // A menu choice belongs to this message. Slash commands own their
        // intent, and a transport without an outbox cannot preserve the choice.
        if queueMode != nil {
            guard self.canSendDuringRun, !Self.isSlashCommandDraft(trimmed) else { return nil }
        }
        var draft = SendDraft(
            input: input,
            attachments: attachments,
            preparationIDs: preparationIDs,
            trimmed: trimmed,
            session: currentSessionSnapshot(),
            replyTarget: Self.isSlashCommandDraft(trimmed) && ChatReplyQuote.sideQuestion(in: trimmed) == nil
                ? nil : replyTarget,
            queueMode: queueMode ?? (
                self.sendsFollowUp && self.canSendDuringRun && !Self.isSlashCommandDraft(trimmed)
                    ? defaultFollowUpMode : nil),
            composerSessionKey: visibleComposerKey,
            composerRevision: composerRevision(for: sessionKey),
            optimisticMessageID: !self.isAwaitingSessionOpen &&
                (localSessionCommands.contains(trimmed.lowercased()) || self.newChatMessage(in: trimmed) != nil)
                ? nil : UUID(),
            isDraftStored: composerDraftKey != nil,
            sessionID: self.composedSessionID,
            isOffline: !self.healthOK)
        let workingDraft = self.inputHistoriesBySession[draft.composerSessionKey]?.stashedDraft
        draft.isRecalled = workingDraft != nil
        draft.onLocalAcceptance = (workingDraft ?? "").isEmpty ? onLocalAcceptance : nil
        draft.mentionPicks = Self.isSlashCommandDraft(trimmed) ? [] : self.composerMentionPicks
        return draft
    }

    private func newChatMessage(in trimmed: String) -> String? {
        guard self.openNewChat != nil, let command = trimmed.range(
            of: #"^/new(?=$|[:\s]):?\s*"#,
            options: [.regularExpression, .caseInsensitive]) else { return nil }
        return String(trimmed[command.upperBound...])
    }

    private func validateSendDraft(_ draft: SendDraft) async -> Bool {
        let command = draft.trimmed.lowercased()
        // A chat that doesn't exist yet sends its first command with the request that creates it.
        if self.isAwaitingSessionOpen { return true }
        if let openNewChat, let message = self.newChatMessage(in: draft.trimmed) {
            guard message.isEmpty || draft.attachments.isEmpty else {
                errorText = String(localized: "Commands can’t include attachments.")
                return false
            }
            guard message.isEmpty || !self.isCreatingSession && self.canCreateSessionForImmediateSwitch()
            else { return false }
            self.openingNewChatMessage = message
            if !message.isEmpty, !Self.isSlashCommandDraft(message), let target = self.replyTarget {
                self.openingNewChatMessage = ChatReplyQuote.prepend(message: message, replyTarget: target)
                self.consumeReplyTarget(target, sessionKey: draft.composerSessionKey)
            }
            if input == draft.input { input = "" }
            self.flushComposerDraftText()
            self.recordSuccessfulInput(
                draft.trimmed,
                submittedRevision: draft.composerRevision,
                sessionKey: draft.composerSessionKey)
            if !message.isEmpty { draft.onLocalAcceptance?() }
            openNewChat()
            return false
        }
        if localSessionCommands.contains(command) {
            // Preserved presentations can retain healthy state after a silent disconnect.
            await pollHealthIfNeeded(force: true, sessionSnapshot: draft.session)
            guard isCurrentSession(draft.session) else { return false }
            guard healthOK else {
                errorText = String(localized: "Connect to run this command.")
                return false
            }
            if input == draft.input { input = "" }
            self.flushComposerDraftText()
            switch command {
            case "/new": await performStartNewSession(inheritCurrentSession: true, worktree: false)
            case "/compact": await performCompact()
            default: await performReset()
            }
            self.recordSuccessfulInput(
                draft.trimmed,
                submittedRevision: draft.composerRevision,
                sessionKey: draft.composerSessionKey)
            return false
        }
        return await self.validateSlashCommandDraftForSend(
            trimmed: draft.trimmed,
            hasAttachments: !draft.attachments.isEmpty)
    }

    private enum SendRoute {
        case live
        case finished(Bool)
    }

    private func prepareLiveRoute(for draft: SendDraft) async -> SendRoute {
        if !healthOK {
            await pollHealthIfNeeded(force: true, sessionSnapshot: draft.session)
            guard isCurrentSession(draft.session) else { return .finished(false) }
            // Offline capture: queue the full draft durably instead of
            // dropping user text or attachment bytes.
            if !healthOK, outbox != nil {
                return await .finished(self.enqueueOutboxDraft(draft))
            }
        }

        let mustPreserveOutboxOrder = self.hasPendingOutboxCommandsForCurrentSession
        let attachmentDecision = await attachmentPersistenceDecision(
            draft,
            mustPreserveOutboxOrder: mustPreserveOutboxOrder)
        let shouldPersistAttachmentDraft: Bool
        switch attachmentDecision {
        case .stop:
            return .finished(false)
        case .persistIfAvailable:
            shouldPersistAttachmentDraft = true
        case .liveOnly:
            shouldPersistAttachmentDraft = false
        }

        // FIFO across the reconnect boundary: while this session still has
        // queued/sending outbox rows — or restore has not yet adopted rows
        // persisted by an earlier process, so we must assume a backlog — a
        // live send would race ahead of them. Route it through the outbox so
        // the queue stays the single ordering authority; it flushes
        // immediately while healthy, so the turn still sends right away.
        // Failed rows are parked user decisions and do not hold new sends
        // hostage. Outbox-backed attachments always take this persist-first
        // path so a crash cannot erase their only remaining bytes. Deliberately
        // session-scoped: other sessions are separate conversations with no
        // ordering contract.
        if outbox != nil,
           draft.queueMode != nil || self.sendsFollowUp ||
           self.unappliedNewChatDraft(for: draft.session)?.settings ?? .init() != .init() ||
           shouldPersistAttachmentDraft || mustPreserveOutboxOrder
        {
            // Busy sends reuse durable delivery without replacing the active
            // run's stream or tools. A menu choice also takes this path if the
            // original run completed while the menu was open.
            return await .finished(self.enqueueOutboxDraft(draft))
        }
        if outbox != nil, draft.attachments.isEmpty, draft.mentionPicks.isEmpty,
           draft.isOffline || !Self.isSlashCommandDraft(draft.trimmed), await transport.supportsLocalOutboxCapture()
        {
            guard isCurrentSession(draft.session), self.composerModelAvailabilityMessage == nil else {
                return .finished(false)
            }
            return await .finished(self.enqueueOutboxDraft(draft))
        }
        if outbox != nil, await self.transport.hasLiveConnection() == false {
            var draft = draft
            draft.isOffline = true
            return await .finished(self.enqueueOutboxDraft(draft))
        }
        return .live
    }

    private func enqueueOutboxDraft(_ draft: SendDraft) async -> Bool {
        let accepted = await self.enqueueOutboxCommand(
            id: draft.sendID,
            text: draft.outgoingMessageText,
            draftInput: draft.isSeparate ? nil : draft.input,
            draftRevision: draft.isRecalled ? nil : draft.composerRevision,
            draftComposerKey: draft.composerSessionKey,
            draftAttachments: draft.attachments,
            queueMode: draft.queueMode,
            replyToId: draft.replyToID,
            expectedSessionID: draft.isOffline ? draft.sessionID : nil,
            mentions: draft.outgoingMentions,
            session: draft.session)
        if accepted {
            self.settleOptimisticSend(draft)
            self.notifyComposerOfAcceptance(draft, revision: draft.composerRevision)
            if !draft.isSeparate, self.isCurrentSession(draft.session), self.input.isEmpty,
               self.visibleComposerKey == draft.composerSessionKey,
               self.composerRevision(for: self.sessionKey) == draft.composerRevision, self.cancelInputRecall()
            {
                self.flushComposerDraftText()
            }
            self.finishAcceptedComposerSend(draft, isQueued: true)
        }
        return accepted
    }

    private func attachmentPersistenceDecision(
        _ draft: SendDraft,
        mustPreserveOutboxOrder: Bool) async -> AttachmentPersistenceDecision
    {
        guard !draft.attachments.isEmpty,
              healthOK,
              outbox != nil
        else {
            return draft.attachments.isEmpty ? .liveOnly : .persistIfAvailable
        }
        if await transport.supportsLocalOutboxCapture() {
            return isCurrentSession(draft.session) ? .persistIfAvailable : .stop
        }
        let routeResult = await transport.acquireOutboxRouteLease()
        guard isCurrentSession(draft.session) else { return .stop }
        guard case let .unavailable(reason, allowsLiveSend) = routeResult else {
            return .persistIfAvailable
        }
        guard allowsLiveSend else {
            errorText = String(localized: "Couldn’t send this attachment. Reconnect, then try again.")
            return .stop
        }
        guard hasRestoredOutboxMessages else {
            errorText = String(localized: "Restoring queued messages. Try again in a moment.")
            return .stop
        }
        guard !mustPreserveOutboxOrder else {
            // A legacy gateway cannot drain the existing durable rows, so keep
            // this new attachment in the composer behind them.
            if let reason { chatSendingLogger.error("attachment send held: \(reason, privacy: .public)") }
            errorText = OpenClawChatTransportUpgradeMessage.routingContract
            return .stop
        }
        // Older healthy gateways can send attachments live but cannot safely
        // replay them. Preserve that shipped live-only path.
        return .liveOnly
    }

    /// `tracksRun`: false while the Gateway hasn't named the run yet, so Stop has nothing to offer.
    private func beginLiveSend(_ draft: SendDraft, tracksRun: Bool = true) -> LiveSendAttempt {
        errorText = nil
        let runId = draft.sendID
        let storedThinkingLevel = preferredThinkingLevel
        if tracksRun { pendingRuns.insert(runId) }
        self.clearStreamingActivity()

        // Production attachment sends enter the durable outbox above. Fixture,
        // preview, and embedded transports may intentionally have no outbox;
        // keep their established live-only attachment path available.
        let encodedAttachments = draft.attachments.map { attachment in
            OpenClawChatAttachmentPayload(
                type: attachment.type,
                mimeType: attachment.mimeType,
                fileName: attachment.fileName,
                content: attachment.data.base64EncodedString())
        }
        #if os(iOS)
        inlineVideos.remember(draft.attachments, messageKey: Self.outboxUserIdempotencyKey(runId))
        #endif
        let userContent = self.userContent(
            messageText: draft.outgoingMessageText,
            attachments: draft.attachments,
            sessionKey: draft.session.key,
            encodedAttachments: encodedAttachments)
        let userMessageTimestamp = Date().timeIntervalSince1970 * 1000
        // The row shown at the tap becomes the sent message in place.
        let userMessageID = draft.optimisticMessageID ?? UUID()
        // History requested before this send cannot replace its optimistic row.
        invalidateHistorySnapshots()
        let userMessage = OpenClawChatMessage(
            id: userMessageID,
            role: "user",
            content: userContent,
            timestamp: userMessageTimestamp,
            idempotencyKey: "\(runId):user")
        if let index = messages.firstIndex(where: { $0.id == userMessageID }) {
            messages[index] = userMessage
            markTimelineChanged()
        } else {
            appendMessage(userMessage)
            self.localSendRevision &+= 1
        }
        pendingLocalUserEchoMessageIDsByRunID[runId] = userMessageID
        runMessageScopesByRunID[runId] = currentRunMessageScope()

        self.settleOptimisticSend(draft)

        // A recalled message borrowed the editor. Bring back its working draft before waiting for the
        // response. Only a regular send turns the empty editor into an edit to save.
        var acceptedComposerRevision: UInt64?
        if !draft.isSeparate, input.isEmpty, visibleComposerKey == draft.composerSessionKey,
           composerRevision(for: sessionKey) == draft.composerRevision
        {
            if !self.cancelInputRecall() { self.noteComposerInputChanged() }
            acceptedComposerRevision = self.composerRevision(for: sessionKey)
        }
        let sentAttachmentIDs = Set(draft.attachments.map(\.id))
        attachments.removeAll { sentAttachmentIDs.contains($0.id) }
        // A live send has no outbox insert to clear its draft, so save the resulting composer now.
        if !draft.isSeparate { self.flushComposerDraftText() }

        return LiveSendAttempt(
            draft: draft,
            runId: runId,
            storedThinkingLevel: storedThinkingLevel,
            encodedAttachments: encodedAttachments,
            userMessageTimestamp: userMessageTimestamp,
            userMessageID: userMessageID,
            acceptedComposerRevision: acceptedComposerRevision)
    }

    private func userContent(
        messageText: String,
        attachments: [OpenClawPendingAttachment],
        sessionKey: String,
        encodedAttachments: [OpenClawChatAttachmentPayload]? = nil) -> [OpenClawChatMessageContent]
    {
        var content: [OpenClawChatMessageContent] = [
            OpenClawChatMessageContent(type: "text", text: messageText),
        ]
        #if os(iOS)
        let scope = attachments.isEmpty ? nil : (self.transport as? any OpenClawChatImageTransport)?
            .imageScope(sessionKey: sessionKey)
        #endif
        content.append(contentsOf: attachments.enumerated().map { index, attachment in
            let item = OpenClawChatMessageContent.sentAttachment(
                type: attachment.type,
                mimeType: attachment.mimeType,
                fileName: attachment.fileName,
                data: attachment.data,
                durationSeconds: attachment.durationSeconds,
                encoded: encodedAttachments?[index].content,
                attachmentID: attachment.id)
            #if os(iOS)
            if let preview = attachment.preview, let id = ChatUserImageSource.pageID(item) {
                scope?.tile(id).store(preview, isPreview: true)
            }
            #endif
            return item
        })
        return content
    }

    private func deliverLiveSend(_ attempt: LiveSendAttempt) async -> SendOutcome {
        let sessionKey = attempt.draft.session.key
        var preparedDelivery: (settings: OpenClawChatSessionSettingsExpectation, thinking: String)?
        do {
            if let settingsError = await waitForCapabilitySettingsBarrier(
                in: sessionKey,
                preferenceWaitLimit: Self.settingsFlushBeforeSend)
            {
                await self.handleLiveSendFailure(
                    NSError(
                        domain: "OpenClawChatCapabilitySettings",
                        code: 1,
                        userInfo: [NSLocalizedDescriptionKey: settingsError]),
                    attempt: attempt)
                return .finished(false)
            }
            guard isCurrentSession(attempt.draft.session) else { return .finished(false) }
            let sendSessionSettingsExpectation = self.composerSessionSettingsExpectation()
            let thinkingLevel = effectiveThinkingLevelForSend(attempt.storedThinkingLevel)
            preparedDelivery = (self.durableSessionSettingsExpectation(), thinkingLevel)
            var target = OpenClawChatSendTarget(
                agentID: attempt.draft.session.deliveryAgentID,
                expectedSessionRoutingContract: attempt.draft.session.sessionRoutingContract,
                expectedSessionSettings: sendSessionSettingsExpectation)
            target.replyToId = attempt.draft.replyToID
            target.mentions = attempt.draft.outgoingMentions
            self.notifyComposerOfAcceptance(attempt.draft, revision: attempt.acceptedComposerRevision)
            let response = try await transport.sendMessage(
                sessionKey: sessionKey,
                target: target,
                message: attempt.draft.outgoingMessageText,
                thinking: thinkingLevel,
                idempotencyKey: attempt.runId,
                attachments: attempt.encodedAttachments)
            let accepted = response.status != "error" && response.status != "timeout"
            if accepted { self.finishAcceptedComposerSend(attempt.draft) }
            guard isCurrentSession(attempt.draft.session) else { return .finished(accepted) }
            if accepted { haptics.perform(.messageSent) }
            return self.adoptLiveSendResponse(response, attempt: attempt)
                ? .accepted(response, attempt)
                : .finished(accepted)
        } catch {
            await self.handleLiveSendFailure(
                error,
                attempt: attempt,
                preparedDelivery: preparedDelivery)
            return .finished(false)
        }
    }

    /// Creates the session with this first message instead of sending it to a session that doesn't exist. A
    /// refused message comes back to the composer of the created chat; a failed create keeps the chat local. The
    /// host's opener tells the person why, so neither leaves the chat's own error.
    private func deliverOpeningSend(_ attempt: LiveSendAttempt, open: OpenClawChatSessionOpener) async -> SendOutcome {
        let turn = OpenClawChatOpeningTurn(
            message: attempt.draft.outgoingMessageText,
            mentions: attempt.draft.outgoingMentions,
            attachments: attempt.encodedAttachments,
            idempotencyKey: attempt.runId)
        // Accepted locally: the editor that sent it lets go of the keyboard, as a regular send does.
        self.notifyComposerOfAcceptance(attempt.draft, revision: attempt.acceptedComposerRevision)
        do {
            let response = try await open(turn)
            haptics.perform(.messageSent)
            self.finishAcceptedComposerSend(attempt.draft)
            // Loading the created chat starts from no pending runs; the reply the Gateway just started stays
            // Stop's target, and the sent message takes its ID so the loaded history doesn't show it twice.
            let echo = self.pendingLocalUserEchoMessageIDsByRunID[attempt.runId]
            self.finishSessionOpen()
            if response.status == "started", response.runId != attempt.runId {
                self.pendingLocalUserEchoMessageIDsByRunID[attempt.runId] = echo
                _ = self.adoptRemoteRunID(response.runId, replacing: attempt.runId)
            }
            return .finished(true)
        } catch let rejected as OpenClawChatOpeningTurnRejected {
            await self.handleLiveSendFailure(rejected, attempt: attempt)
            self.errorText = nil
            self.finishSessionOpen()
            if let runID = rejected.runID {
                pendingRuns.insert(runID)
                armPendingRunOwner(runId: runID, sessionSnapshot: attempt.draft.session, userMessageTimestamp: nil)
            }
            return .finished(false)
        } catch {
            await self.handleLiveSendFailure(error, attempt: attempt)
            self.errorText = nil
            return .finished(false)
        }
    }

    /// False when the run already ended, so there is no reply left to follow.
    private func adoptLiveSendResponse(_ response: OpenClawChatSendResponse, attempt: LiveSendAttempt) -> Bool {
        let reusedRunAlreadyFinal = response.runId == attempt.runId
            ? false
            : self.adoptRemoteRunID(response.runId, replacing: attempt.runId)

        return response.status == "ok" || (!finishPendingRunIfTerminalSendAck(response) && !reusedRunAlreadyFinal)
    }

    /// Runs after the composer is free: a long chat takes seconds to read over a slow connection.
    private func settleAcceptedLiveSend(_ response: OpenClawChatSendResponse, attempt: LiveSendAttempt) async {
        guard isCurrentSession(attempt.draft.session) else { return }
        let historyContext = beginHistoryRequest(for: attempt.draft.session)
        let refresh = await refreshHistoryAfterRun(historyRequest: historyContext)
        guard isCurrentSession(attempt.draft.session) else { return }
        if response.status == "ok" {
            finishPendingRunAfterTerminalOkSendAck(response)
            return
        }
        if refresh.hasInFlightRun || (refresh.applied && !refresh.runSnapshotApplied) ||
            !clearPendingRunIfAssistantMessagePresent(
                runId: response.runId,
                after: attempt.userMessageTimestamp)
        {
            armPendingRunOwner(
                runId: response.runId,
                sessionSnapshot: attempt.draft.session,
                userMessageTimestamp: attempt.userMessageTimestamp)
        }
    }

    private func adoptRemoteRunID(_ remoteRunId: String, replacing localRunId: String) -> Bool {
        let pendingUserMessageID = pendingLocalUserEchoMessageIDsByRunID.removeValue(forKey: localRunId)
        let localRunScope = runMessageScopesByRunID.removeValue(forKey: localRunId)
        clearPendingRun(localRunId)
        pendingRuns.insert(remoteRunId)
        // The gateway can reuse an identical active run without writing this
        // second turn. Move the optimistic row onto that durable identity,
        // collapsing it if the canonical row is already here.
        let rekeyedUserEcho = rekeyLocalUserEcho(
            messageID: pendingUserMessageID,
            runId: remoteRunId)
        pendingLocalUserEchoMessageIDsByRunID[remoteRunId] = rekeyedUserEcho?.pendingMessageID
        let remoteRunScope = rekeyedUserEcho?.scope ?? localRunScope ?? currentRunMessageScope()
        runMessageScopesByRunID[remoteRunId] = remoteRunScope
        rescopeProvisionalFinalMessages(runId: remoteRunId, scope: remoteRunScope)
        let reusedRunAlreadyFinal = hasRecordedFinalMessage(runId: remoteRunId)
        if reusedRunAlreadyFinal {
            clearPendingRun(remoteRunId, hapticEvent: .runCompleted)
            self.clearStreamingActivity()
        } else {
            armPendingRunOwner(
                runId: remoteRunId,
                sessionSnapshot: remoteRunScope.session,
                userMessageTimestamp: remoteRunScope.latestUserTurn?.timestamp)
        }
        return reusedRunAlreadyFinal
    }

    private func handleLiveSendFailure(
        _ error: Error,
        attempt: LiveSendAttempt,
        preparedDelivery: (settings: OpenClawChatSessionSettingsExpectation, thinking: String)? = nil) async
    {
        let admissionRejected = Self.isRetryableAdmissionRejection(error)
        // Known-unsent work still belongs to its captured session after navigation.
        guard isCurrentSession(attempt.draft.session) || admissionRejected else { return }
        if let preparedDelivery,
           attempt.encodedAttachments.isEmpty,
           !(error is GatewayResponseError) || admissionRejected,
           !(error is OpenClawChatSendOwnershipError)
        {
            runMessageScopesByRunID.removeValue(forKey: attempt.runId)
            clearPendingRun(attempt.runId)
            let deliveryIsAmbiguous = !(error is OpenClawChatTransportSendError) && !admissionRejected
            if admissionRejected {
                applyTransportHealth(false)
            }
            let preserved = await preserveFailedLiveSend(
                runId: attempt.runId,
                text: attempt.draft.outgoingMessageText,
                replyToId: attempt.draft.replyToID,
                mentions: attempt.draft.outgoingMentions,
                thinking: preparedDelivery.thinking,
                messageID: attempt.userMessageID,
                session: attempt.draft.session,
                expectedSessionSettings: preparedDelivery.settings,
                deliveryIsAmbiguous: deliveryIsAmbiguous,
                needsExplicitRetry: deliveryIsAmbiguous && !attempt.draft.outgoingMentions.isEmpty)
            if preserved {
                self.finishAcceptedComposerSend(attempt.draft)
                guard isCurrentSession(attempt.draft.session) else { return }
                applyTransportHealth(false)
                let outcome = deliveryIsAmbiguous ? "delivery unconfirmed" : "queued after route change"
                logDiagnostic(
                    "chat.ui send \(outcome) sessionKey=\(attempt.draft.session.key) "
                        + "localRunId=\(attempt.runId) error=\(error.localizedDescription)")
                return
            }
            guard isCurrentSession(attempt.draft.session) else { return }
        }
        if !attempt.draft.isSeparate { self.restoreDraftAfterLiveSendFailure(attempt) }
        removePendingLocalUserEcho(for: attempt.runId)
        runMessageScopesByRunID.removeValue(forKey: attempt.runId)
        // The message is back in the composer, so no line under a message says it failed.
        errorText = String(localized: "Couldn’t send your message.")
        clearPendingRun(attempt.runId, hapticEvent: .runFailed)
        logDiagnostic(
            "chat.ui send failed sessionKey=\(attempt.draft.session.key) "
                + "localRunId=\(attempt.runId) error=\(error.localizedDescription)")
        chatSendingLogger.error("chat transport send failed \(error.localizedDescription, privacy: .public)")
    }

    private func restoreDraftAfterLiveSendFailure(_ attempt: LiveSendAttempt) {
        if !attempt.draft.input.isEmpty {
            self.restorePickedDraft(attempt.draft)
        }
        if !attempt.encodedAttachments.isEmpty {
            let currentAttachmentIDs = Set(attachments.map(\.id))
            let removedDraftAttachments = attempt.draft.attachments.filter {
                !currentAttachmentIDs.contains($0.id)
            }
            attachments.insert(contentsOf: removedDraftAttachments, at: 0)
        }
    }

    private static func isSlashCommandDraft(_ text: String) -> Bool {
        text.hasPrefix("/") && !text.hasPrefix("//")
    }

    private func finishAcceptedComposerSend(_ draft: SendDraft, isQueued: Bool = false) {
        if !isQueued, self.newChatDraft?.key == draft.session.key { self.newChatDraft = nil }
        guard !draft.isSeparate else { return }
        self.recordSuccessfulInput(
            draft.trimmed,
            transcriptEcho: draft.outgoingMessageText,
            submittedRevision: draft.isRecalled ? nil : draft.composerRevision,
            sessionKey: draft.composerSessionKey)
        self.consumeReplyTarget(draft.replyTarget, sessionKey: draft.composerSessionKey)
    }
}
