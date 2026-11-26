import Foundation

/// One session's in-memory composer recall state. Native history deliberately
/// stays process-local; unlike the web UI, it is not persisted across launches.
struct ChatInputHistory: Equatable, Sendable {
    static let limit = 100

    /// Newest entry first, matching the order traversed by Up.
    private(set) var entries: [String] = []
    private(set) var cursor: Int?
    private(set) var stashedDraft: String?
    private var stashedDraftRevision: UInt64?
    private var hasSeededTranscript = false
    private var transcriptSnapshot: [String] = []
    private var pendingTranscriptEchoes: [String] = []

    var isRecalling: Bool {
        self.cursor != nil
    }

    mutating func record(_ input: String, transcriptEcho: String? = nil, submittedRevision: UInt64? = nil) {
        let recall = self.recallMarker()
        let text = Self.normalized(input)
        if !text.isEmpty, self.entries.first != text {
            self.entries.insert(text, at: 0)
            self.enforceLimit()
        }
        if let transcriptEcho {
            let echo = Self.normalized(transcriptEcho)
            if !echo.isEmpty, echo != text, self.transcriptSnapshot.contains(echo) {
                if let index = self.entries.firstIndex(of: echo) {
                    self.entries.remove(at: index)
                }
            } else if !echo.isEmpty,
                      !self.transcriptSnapshot.contains(echo),
                      self.pendingTranscriptEchoes.last != echo
            {
                self.pendingTranscriptEchoes.append(echo)
                if self.pendingTranscriptEchoes.count > Self.limit {
                    self.pendingTranscriptEchoes.removeFirst(self.pendingTranscriptEchoes.count - Self.limit)
                }
            }
        }
        if let recall {
            // Identical text may be a newer edit. Retire only the submitted draft.
            if let stash = self.stashedDraft,
               self.stashedDraftRevision == submittedRevision,
               Self.normalized(stash) == text
            {
                self.stashedDraft = ""
            }
            self.restoreRecall(recall)
        } else {
            self.resetNavigation()
        }
    }

    /// Reconciles canonical user messages with locally captured inputs. Inputs
    /// absent from the transcript (notably local slash commands) remain recallable.
    /// Fresh launches use visible transcript text by contract; without web-style
    /// persistence, generated quote markup cannot be safely reverse-engineered.
    mutating func seed(transcriptInputs: [String]) {
        var transcript: [String] = []
        for input in transcriptInputs {
            let text = Self.normalized(input)
            guard !text.isEmpty, transcript.last != text else { continue }
            transcript.append(text)
        }

        let recall = self.recallMarker()
        let delta = self.hasSeededTranscript
            ? Self.transcriptDelta(previous: self.transcriptSnapshot, current: transcript)
            : TranscriptDelta(older: transcript, newer: [])
        let olderAdditions = self.removePendingEchoes(from: delta.older)
        let newerAdditions = self.removePendingEchoes(from: delta.newer)
        for entry in olderAdditions.reversed() where self.entries.last != entry {
            self.entries.append(entry)
        }
        for entry in newerAdditions where self.entries.first != entry {
            // A newer transcript addition that already exists in history is a
            // restore after transient rollback (cache vs live pagination) or a
            // resend; move it to the front instead of duplicating the entry.
            if let existing = self.entries.firstIndex(of: entry) {
                self.entries.remove(at: existing)
            }
            self.entries.insert(entry, at: 0)
        }
        self.enforceLimit()
        self.transcriptSnapshot = transcript
        self.hasSeededTranscript = true

        if let recall {
            self.restoreRecall(recall)
        }
    }

    mutating func previous(draft: String, revision: UInt64? = nil) -> String? {
        guard !self.entries.isEmpty else { return nil }
        if self.cursor == nil {
            self.stashedDraft = draft
            self.stashedDraftRevision = revision
            self.cursor = 0
            return self.entries[0]
        }
        guard let cursor, cursor + 1 < self.entries.count else { return nil }
        self.cursor = cursor + 1
        return self.entries[cursor + 1]
    }

    mutating func next() -> String? {
        guard let cursor else { return nil }
        if cursor == 0 {
            return self.cancel()
        }
        self.cursor = cursor - 1
        return self.entries[cursor - 1]
    }

    mutating func cancel() -> String? {
        guard self.cursor != nil else { return nil }
        let draft = self.stashedDraft ?? ""
        self.resetNavigation()
        return draft
    }

    mutating func draftChanged(to draft: String) {
        guard let cursor, self.entries.indices.contains(cursor), self.entries[cursor] != draft else { return }
        self.resetNavigation()
    }

    func draftForSessionSwitch(currentDraft: String) -> String {
        self.cursor == nil ? currentDraft : (self.stashedDraft ?? "")
    }

    mutating func resetNavigation() {
        self.cursor = nil
        self.stashedDraft = nil
        self.stashedDraftRevision = nil
    }

    private mutating func enforceLimit() {
        // Accepted tradeoff: if the actively recalled entry is the evicted
        // oldest one, restoreRecall resets navigation and the stashed draft is
        // dropped. Guarding that corner is not worth extra recall state.
        if self.entries.count > Self.limit {
            self.entries.removeLast(self.entries.count - Self.limit)
        }
    }

    private struct RecallMarker {
        let value: String
        let occurrence: Int
    }

    private struct TranscriptDelta {
        let older: [String]
        let newer: [String]
    }

    private func recallMarker() -> RecallMarker? {
        guard let cursor, self.entries.indices.contains(cursor) else { return nil }
        let value = self.entries[cursor]
        // Count occurrences from the oldest end: accepted sends prepend at the
        // newest end, so newest-relative occurrence numbers would silently
        // re-point the cursor at a different duplicate after a late accept.
        let occurrence = self.entries[cursor...].filter { $0 == value }.count
        return RecallMarker(value: value, occurrence: occurrence)
    }

    private mutating func restoreRecall(_ marker: RecallMarker) {
        let entries = self.entries
        self.cursor = entries.indices.reversed().lazy
            .filter { entries[$0] == marker.value }
            .dropFirst(marker.occurrence - 1).first
        if self.cursor == nil {
            self.resetNavigation()
        }
    }

    private mutating func removePendingEchoes(from entries: [String]) -> [String] {
        var visible: [String] = []
        for entry in entries {
            if let index = self.pendingTranscriptEchoes.firstIndex(of: entry) {
                self.pendingTranscriptEchoes.remove(at: index)
            } else {
                visible.append(entry)
            }
        }
        return visible
    }

    private static func transcriptDelta(previous: [String], current: [String]) -> TranscriptDelta {
        if let range = subrange(of: previous, in: current) {
            return TranscriptDelta(
                older: Array(current[..<range.lowerBound]),
                newer: Array(current[range.upperBound...]))
        }
        if Self.subrange(of: current, in: previous) != nil {
            return TranscriptDelta(older: [], newer: [])
        }
        for overlap in stride(from: min(previous.count, current.count), through: 1, by: -1)
            where previous.suffix(overlap).elementsEqual(current.prefix(overlap))
        {
            return TranscriptDelta(older: [], newer: Array(current.dropFirst(overlap)))
        }

        var previousCounts = Dictionary(previous.map { ($0, 1) }, uniquingKeysWith: +)
        let additions = current.filter { entry in
            guard let count = previousCounts[entry], count > 0 else { return true }
            previousCounts[entry] = count - 1
            return false
        }
        return TranscriptDelta(older: [], newer: additions)
    }

    private static func subrange(of needle: [String], in haystack: [String]) -> Range<Int>? {
        guard !needle.isEmpty else { return haystack.startIndex..<haystack.startIndex }
        guard needle.count <= haystack.count else { return nil }
        for start in 0...(haystack.count - needle.count)
            where haystack[start..<(start + needle.count)].elementsEqual(needle)
        {
            return start..<(start + needle.count)
        }
        return nil
    }

    private static func normalized(_ input: String) -> String {
        input.trimmingCharacters(in: .whitespacesAndNewlines)
    }
}

extension OpenClawChatViewModel {
    /// Captures the admitted route for synchronous editor callbacks without invalidating them on refresh.
    public func composerModelResolver() -> @MainActor () -> OpenClawChatViewModel? {
        let session = self.currentSessionSnapshot()
        return { [weak self] in
            guard let self, !self.isTransportDetached,
                  self.sessionKey == session.key,
                  self.currentSessionSnapshot().deliveryAgentID == session.deliveryAgentID
            else { return nil }
            let contractSensitive = self.usesMutableContractRouting(
                sessionKey: self.sessionKey,
                contract: session.sessionRoutingContract) ||
                self.usesMutableContractRouting(sessionKey: self.sessionKey, contract: self.sessionRoutingContract)
            guard !contractSensitive || self.sessionRoutingContract == session.sessionRoutingContract
            else { return nil }
            return self
        }
    }

    func composerSessionKey(for sessionKey: String, agentID: String? = nil) -> String {
        let qualifiedOwner = OpenClawChatSessionKey.agentID(from: sessionKey)
        guard let agentID = qualifiedOwner ?? agentID ??
            self.explicitSessionAgentID ?? self.activeAgentId ?? self.agentCatalog?.defaultId
        else { return sessionKey }
        let routing = OpenClawChatSessionRoutingContract.parse(
            self.agentCatalog?.sessionRoutingContract ?? self.sessionRoutingContract)
        if qualifiedOwner != nil {
            return ChatSessionNavigation.comparisonKey(
                sessionKey, agentID: agentID, scope: routing?.scope, mainKey: routing?.mainKey)
        }
        if sessionKey.lowercased() == "main" {
            return self.mainSessionKey(forAgent: agentID)
        }
        if sessionKey.lowercased() == "global" {
            return routing?.scope == "global"
                ? self.mainSessionKey(forAgent: agentID)
                : "\(agentID)\u{0}global"
        }
        return "agent:\(agentID.lowercased()):\(sessionKey)"
    }

    func recallPreviousInput(caretOnFirstLine: Bool) -> Bool {
        self.recallInput { history in
            guard history.isRecalling || caretOnFirstLine || self.input.isEmpty else { return nil }
            return history.previous(draft: self.input, revision: self.composerRevision(for: self.sessionKey))
        }
    }

    func recallNextInput() -> Bool {
        self.recallInput { $0.next() }
    }

    func cancelInputRecall() -> Bool {
        self.recallInput { $0.cancel() }
    }

    private func recallInput(_ navigate: (inout ChatInputHistory) -> String?) -> Bool {
        let key = self.visibleComposerKey
        var history = self.inputHistoriesBySession[key] ?? ChatInputHistory()
        guard let draft = navigate(&history) else { return false }
        self.inputHistoriesBySession[key] = history
        self.applyRecalledInput(draft, advancesRevision: true)
        return true
    }

    func recordSuccessfulInput(
        _ input: String,
        transcriptEcho: String? = nil,
        submittedRevision: UInt64? = nil,
        sessionKey: String)
    {
        self.inputHistoriesBySession[sessionKey, default: ChatInputHistory()].record(
            input,
            transcriptEcho: transcriptEcho,
            submittedRevision: submittedRevision)
        if let submittedRevision, self.savedDraftRevisionsBySession[sessionKey] == submittedRevision {
            self.draftsBySession.removeValue(forKey: sessionKey)
            self.savedDraftRevisionsBySession.removeValue(forKey: sessionKey)
        }
    }

    func seedInputHistory(from messages: [OpenClawChatMessage]) {
        let transcriptInputs = messages.compactMap { message -> String? in
            guard message.role.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() == "user" else {
                return nil
            }
            let text = ChatMessageVisibleText.visibleText(in: message)
            return text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? nil : text
        }
        let key = self.visibleComposerKey
        self.inputHistoriesBySession[key, default: ChatInputHistory()].seed(transcriptInputs: transcriptInputs)
    }

    func noteComposerInputChanged() {
        guard !self.isApplyingRecalledInput else { return }
        let key = self.visibleComposerKey
        self.composerRevisionsBySession[key, default: 0] &+= 1
        self.clearComposerNotice()
        self.inputHistoriesBySession[key, default: ChatInputHistory()].draftChanged(to: self.input)
        self.scheduleComposerDraftSave()
    }

    func prepareComposerForSessionSwitch(to nextSessionKey: String, agentID: String? = nil) {
        let currentKey = self.visibleComposerKey
        let nextKey = self.composerSessionKey(for: nextSessionKey, agentID: agentID)
        if self.composerDraftKey != nil {
            self.unbindComposerDraft()
        } else {
            // Text with no stored draft yet stays in memory for this launch.
            self.cancelComposerDraftLoad()
            if self.composerDraftSync.replacesStoredDraftKey == currentKey {
                // Restored after a failed save and not yet stored; it still replaces the row.
                self.composerDraftSync.replacesStoredDraftKey = nil
                self.composerDraftSync.unsavedDraftRevisions[currentKey] = self.composerRevisionsBySession[
                    currentKey,
                    default: 0,
                ]
            }
            let currentHistory = self.inputHistoriesBySession[currentKey] ?? ChatInputHistory()
            let draft = currentHistory.draftForSessionSwitch(currentDraft: self.input)
            if draft.isEmpty {
                self.draftsBySession.removeValue(forKey: currentKey)
                self.savedDraftRevisionsBySession.removeValue(forKey: currentKey)
            } else {
                self.draftsBySession[currentKey] = draft
                self.savedDraftRevisionsBySession[currentKey] = self.composerRevisionsBySession[
                    currentKey,
                    default: 0,
                ]
            }
        }
        self.inputHistoriesBySession[currentKey, default: ChatInputHistory()].resetNavigation()
        self.inputHistoriesBySession[nextKey, default: ChatInputHistory()].resetNavigation()
        self.replyTarget = nil
    }

    func restoreComposerAfterSessionSwitch() {
        let key = self.composerSessionKey(for: self.sessionKey)
        guard self.composerDraftStore != nil else {
            self.applyRecalledInput(self.draftsBySession[key] ?? "", advancesRevision: false)
            return
        }
        // The load gate appends text kept in memory before this key had a stored
        // draft; text from an unsaved switch-away replaces the stored row.
        if self.composerDraftSync.unsavedDraftRevisions.removeValue(forKey: key) != nil {
            self.composerDraftSync.replacesStoredDraftKey = key
        }
        self.applyRecalledInput(self.draftsBySession.removeValue(forKey: key) ?? "", advancesRevision: false)
        self.syncComposerDraftKey()
    }

    func composerRevision(for sessionKey: String) -> UInt64 {
        let key = sessionKey == self.sessionKey ? self.visibleComposerKey : self.composerSessionKey(for: sessionKey)
        return self.composerRevisionsBySession[key, default: 0]
    }

    private func applyRecalledInput(_ value: String, advancesRevision: Bool) {
        self.isApplyingRecalledInput = true
        self.input = value
        self.isApplyingRecalledInput = false
        if advancesRevision {
            self.composerRevisionsBySession[self.visibleComposerKey, default: 0] &+= 1
        }
    }
}
