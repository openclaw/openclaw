import Foundation

/// One session's in-memory composer recall state. Native history deliberately
/// stays process-local; unlike the web UI, it is not persisted across launches.
struct ChatInputHistory: Equatable, Sendable {
    static let limit = 100

    /// Newest entry first, matching the order traversed by Up.
    private(set) var entries: [String] = []
    private(set) var cursor: Int?
    private(set) var stashedDraft: String?
    private(set) var stashedPicks: [ChatMentionPick] = []
    private var stashedDraftRevision: UInt64?
    private(set) var lastEditRevision: UInt64 = 0
    private var hasSeededTranscript = false
    private var transcriptSnapshot: [String] = []
    private var provisionalIDs: [UUID] = []
    private var pendingTranscriptEchoes: [String] = []

    var isRecalling: Bool {
        self.stashedDraft != nil
    }

    mutating func record(_ input: String, transcriptEcho: String? = nil, submittedRevision: UInt64? = nil) {
        let text = Self.normalized(input)
        if !text.isEmpty, self.entries.first != text {
            self.prepend(text)
            self.enforceLimit()
        } else if self.entries.first == text, self.provisionalIDs.count == self.entries.count {
            self.provisionalIDs.removeFirst()
        }
        if let transcriptEcho {
            let echo = Self.normalized(transcriptEcho)
            if !echo.isEmpty, echo != text, self.transcriptSnapshot.contains(echo) {
                if let index = self.entries.firstIndex(of: echo) {
                    let offset = index - (self.entries.count - self.provisionalIDs.count)
                    if offset >= 0 { self.provisionalIDs.remove(at: offset) }
                    self.entries.remove(at: index)
                    if self.cursor == index {
                        self.cursor = nil
                    } else if let cursor, cursor > index {
                        self.cursor = cursor - 1
                    }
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
        // An edit can bring the draft back to the submitted text before recall starts.
        if self.stashedDraftRevision == submittedRevision { self.retireStashedDraft(matching: text) }
    }

    /// Reconciles canonical user messages with locally captured inputs. Inputs
    /// absent from the transcript (notably local slash commands) remain recallable.
    /// Fresh launches use visible transcript text by contract; without web-style
    /// persistence, generated quote markup cannot be safely reverse-engineered.
    mutating func seed(
        transcriptInputs: [String],
        restoringCache: Bool = false,
        selectedInput: Int? = nil,
        provisionalInputs: [(id: UUID, text: String)] = [])
    {
        let selection = self.selectedProvisionalID
        let selectedText = selection == nil ? nil : self.cursor.map { self.entries[$0] }
        self.entries.removeLast(self.provisionalIDs.count)
        self.provisionalIDs.removeAll(keepingCapacity: true)
        var transcript: [String] = []
        var selectedTranscriptIndex: Int?
        for (index, input) in transcriptInputs.enumerated() {
            let text = Self.normalized(input)
            guard !text.isEmpty else { continue }
            if transcript.last != text { transcript.append(text) }
            if index == selectedInput { selectedTranscriptIndex = transcript.count - 1 }
        }

        if restoringCache, provisionalInputs.isEmpty, selection == nil, self.pendingTranscriptEchoes.isEmpty,
           self.entries.elementsEqual(self.transcriptSnapshot.reversed().prefix(Self.limit)),
           self.cursor == nil || selectedTranscriptIndex != nil
        {
            self.entries = Array(transcript.reversed())
            self.cursor = selectedTranscriptIndex.map { transcript.count - 1 - $0 }
            self.enforceLimit()
            self.transcriptSnapshot = transcript
            self.hasSeededTranscript = true
            return
        }

        var restoredCursor: Int?
        let delta = self.hasSeededTranscript
            ? Self.transcriptDelta(previous: self.transcriptSnapshot, current: transcript)
            : TranscriptDelta(older: transcript, newer: [])
        let olderAdditions = self.removePendingEchoes(from: delta.older)
        let newerAdditions = self.removePendingEchoes(from: delta.newer)
        for (index, entry) in olderAdditions.enumerated().reversed() where self.entries.last != entry {
            if index == selectedTranscriptIndex, olderAdditions.count == delta.older.count {
                restoredCursor = self.entries.count
            }
            self.entries.append(entry)
        }
        if selection != nil { self.cursor = restoredCursor }
        for (index, entry) in newerAdditions.enumerated() {
            // A newer transcript addition that already exists in history is a
            // restore after transient rollback (cache vs live pagination) or a
            // resend; move it to the front instead of duplicating the entry.
            if self.entries.first != entry {
                self.prepend(entry, movingFrom: self.entries.firstIndex(of: entry))
            }
            if selection != nil, self.transcriptSnapshot.isEmpty, newerAdditions.count == transcript.count,
               index == selectedTranscriptIndex
            {
                self.cursor = 0
            }
        }
        self.enforceLimit()
        for (id, input) in provisionalInputs.reversed() {
            guard self.entries.count < Self.limit else { break }
            let text = Self.normalized(input)
            guard !text.isEmpty, self.entries.last != text else { continue }
            if id == selection { self.cursor = self.entries.count }
            self.entries.append(text)
            self.provisionalIDs.append(id)
        }
        self.transcriptSnapshot = transcript
        self.hasSeededTranscript = true
        if let selectedText, self.cursor.map({ self.entries[$0] }) != selectedText {
            self.cursor = nil
        }
    }

    var selectedProvisionalID: UUID? {
        guard let cursor else { return nil }
        let offset = cursor - (self.entries.count - self.provisionalIDs.count)
        return offset >= 0 ? self.provisionalIDs[offset] : nil
    }

    mutating func previous(draft: String, revision: UInt64? = nil, picks: [ChatMentionPick] = []) -> String? {
        let index = self.cursor.map { $0 + 1 } ?? 0
        guard self.entries.indices.contains(index) else { return nil }
        if !self.isRecalling {
            self.stashedDraft = draft
            self.stashedPicks = picks
            self.stashedDraftRevision = revision
        }
        self.cursor = index
        return self.entries[index]
    }

    mutating func next() -> String? {
        guard let cursor, cursor > 0 else { return self.cancel() }
        self.cursor = cursor - 1
        return self.entries[cursor - 1]
    }

    mutating func cancel() -> String? {
        guard let draft = self.stashedDraft else { return nil }
        self.resetNavigation()
        return draft
    }

    @discardableResult
    mutating func retireStashedDraft(matching input: String) -> Bool {
        guard let stash = self.stashedDraft, Self.normalized(stash) == Self.normalized(input) else { return false }
        self.stashedDraft = ""
        self.stashedPicks = []
        return true
    }

    mutating func draftChanged(revision: UInt64) {
        self.lastEditRevision = revision
        if self.isRecalling { self.resetNavigation() }
    }

    func draftForSessionSwitch(currentDraft: String) -> String {
        self.stashedDraft ?? currentDraft
    }

    mutating func resetNavigation() {
        self.cursor = nil
        self.stashedDraft = nil
        self.stashedPicks = []
        self.stashedDraftRevision = nil
    }

    private mutating func prepend(_ entry: String, movingFrom index: Int? = nil) {
        // Only entries ahead of the moved entry shift. An older page appended
        // at the tail leaves every existing occurrence at its original index.
        if let cursor, cursor <= (index ?? self.entries.endIndex) {
            self.cursor = cursor == index ? 0 : cursor + 1
        }
        if let index {
            self.entries.remove(at: index)
        }
        self.entries.insert(entry, at: 0)
    }

    private mutating func enforceLimit() {
        if self.entries.count > Self.limit {
            self.provisionalIDs.removeLast(min(self.provisionalIDs.count, self.entries.count - Self.limit))
            self.entries.removeLast(self.entries.count - Self.limit)
            if let cursor, !self.entries.indices.contains(cursor) {
                self.cursor = nil
            }
        }
    }

    private struct TranscriptDelta {
        let older: [String]
        let newer: [String]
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
                  self.currentSessionSnapshot().deliveryAgentID == session.deliveryAgentID,
                  !self.routingContractChangeAffectsSession(session.sessionRoutingContract)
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
            return history.previous(
                draft: self.input,
                revision: self.composerRevision(for: self.sessionKey),
                picks: self.composerMentionPicks)
        }
    }

    func recallNextInput() -> Bool {
        self.recallInput { $0.next() }
    }

    func cancelInputRecall() -> Bool {
        self.recallInput { $0.cancel() }
    }

    func editComposerDraft(_ edit: (String) -> String) {
        let stashedPicks = self.inputHistoriesBySession[self.visibleComposerKey]?.stashedPicks ?? []
        let reserved = self.inputHistoriesBySession[self.visibleComposerKey]?.cancel()
        let draft = reserved ?? self.input
        let edited = edit(draft)
        let changed = !edited.utf8.elementsEqual(draft.utf8)
        if reserved != nil {
            self.applyRecalledInput(edited, advancesRevision: true)
            if !changed { self.sessionPresence.mentionPicks = stashedPicks }
            if changed { self.recordComposerEdit() }
        } else if changed {
            self.input = edited
        }
    }

    private func recallInput(_ navigate: (inout ChatInputHistory) -> String?) -> Bool {
        let key = self.visibleComposerKey
        var history = self.inputHistoriesBySession[key] ?? ChatInputHistory()
        let picks = history.stashedPicks
        guard let draft = navigate(&history) else { return false }
        self.inputHistoriesBySession[key] = history
        self.applyRecalledInput(draft, advancesRevision: true)
        if !history.isRecalling { self.sessionPresence.mentionPicks = picks }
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

    func seedInputHistory(from messages: [OpenClawChatMessage], restoringCache: Bool = false) {
        func prompt(_ message: OpenClawChatMessage) -> String? {
            guard message.role.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() == "user" else {
                return nil
            }
            let text = ChatMessageVisibleText.visibleText(in: message).trimmingCharacters(in: .whitespacesAndNewlines)
            guard !text.isEmpty, !Self.isLegacyAttachmentOnlyText(text, in: message) else { return nil }
            return text
        }
        let key = self.visibleComposerKey
        let cacheCursor = restoringCache ? self.inputHistoriesBySession[key]?.cursor : nil
        let provisionalSelection = self.inputHistoriesBySession[key]?.selectedProvisionalID
        var selectedID = provisionalSelection
        if selectedID == nil, var cursor = cacheCursor {
            var last: String?
            for message in self.messages.reversed() {
                guard let text = prompt(message), text != last else { continue }
                if cursor == 0 {
                    selectedID = message.id
                    break
                }
                last = text
                cursor -= 1
            }
        }
        var inputs: [String] = []
        var provisional: [(id: UUID, text: String)] = []
        var selectedInput: Int?
        for message in messages {
            guard let text = prompt(message) else { continue }
            if self.isProvisionalHistoryRow(message.id) {
                provisional.append((message.id, text))
                continue
            }
            if message.id == selectedID { selectedInput = inputs.count }
            inputs.append(text)
        }
        self.inputHistoriesBySession[key, default: ChatInputHistory()].seed(
            transcriptInputs: inputs,
            restoringCache: restoringCache,
            selectedInput: selectedInput,
            provisionalInputs: provisional)
        if cacheCursor != nil || provisionalSelection != nil, self.inputHistoriesBySession[key]?.cursor == nil {
            _ = self.cancelInputRecall()
        }
    }

    func noteComposerInputChanged() {
        self.noteTypingInput()
        self.loadMentionCandidates()
        guard !self.isApplyingRecalledInput else { return }
        self.recordComposerEdit()
    }

    private func recordComposerEdit() {
        let key = self.visibleComposerKey
        self.composerRevisionsBySession[key, default: 0] &+= 1
        self.clearComposerNotice()
        self.inputHistoriesBySession[key, default: ChatInputHistory()].draftChanged(
            revision: self.composerRevisionsBySession[key, default: 0])
        self.scheduleComposerDraftSave()
    }

    func prepareComposerForSessionSwitch(
        to nextSessionKey: String,
        agentID: String? = nil,
        newChat: (draft: NewChatDraft, composer: NewChatComposer?)? = nil)
    {
        let currentKey = self.visibleComposerKey
        let nextKey = self.composerSessionKey(for: nextSessionKey, agentID: agentID)
        if nextKey != currentKey { self.leaveSuggestionDraftSource(currentKey) }
        if newChat?.composer != nil {
            self.rekeyRejectedVideoTiles(from: currentKey, to: nextKey)
            self.resetComposerDraftBinding()
        } else if self.composerDraftKey != nil {
            self.unbindComposerDraft()
        } else {
            // Text with no stored draft yet stays in memory for this launch.
            self.cancelComposerDraftLoad()
            if self.composerDraftSync.replacesStoredDraftKey == currentKey {
                // Restored after a failed save and not yet stored; it still replaces the row.
                self.composerDraftSync.replacesStoredDraftKey = nil
                self.composerDraftSync.unsavedDrafts[currentKey] = (
                    self.composerRevisionsBySession[currentKey, default: 0], nil)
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
        self.preparingAttachments.removeAll { $0.isRejectedVideo }
        self.inputHistoriesBySession[currentKey, default: ChatInputHistory()].resetNavigation()
        self.inputHistoriesBySession[nextKey, default: ChatInputHistory()].resetNavigation()
        self.savedReplyTargetsBySession[currentKey] = self.replyTarget
        if let newChat { self.newChatDraft = newChat.draft }
    }

    func restoreComposerAfterSessionSwitch() {
        let key = self.composerSessionKey(for: self.sessionKey)
        self.replyTarget = self.savedReplyTargetsBySession.removeValue(forKey: key)
        guard self.composerDraftStore != nil else {
            self.applyRecalledInput(self.draftsBySession[key] ?? "", advancesRevision: false)
            return
        }
        // The load gate appends text kept in memory before this key had a stored
        // draft; text from an unsaved switch-away replaces the stored row.
        self.applyRecalledInput(self.draftsBySession.removeValue(forKey: key) ?? "", advancesRevision: false)
        if let pending = self.composerDraftSync.unsavedDrafts.removeValue(forKey: key) {
            if let move = pending.move {
                self.restoreNewChatComposer(move)
                return
            }
            self.composerDraftSync.replacesStoredDraftKey = key
        }
        self.syncComposerDraftKey()
    }

    func composerRevision(for sessionKey: String) -> UInt64 {
        let key = sessionKey == self.sessionKey ? self.visibleComposerKey : self.composerSessionKey(for: sessionKey)
        return self.composerRevisionsBySession[key, default: 0]
    }

    private func applyRecalledInput(_ value: String, advancesRevision: Bool) {
        self.isApplyingRecalledInput = true
        self.sessionPresence.mentionPicks = []
        self.input = value
        self.isApplyingRecalledInput = false
        if advancesRevision {
            self.composerRevisionsBySession[self.visibleComposerKey, default: 0] &+= 1
        }
    }
}
