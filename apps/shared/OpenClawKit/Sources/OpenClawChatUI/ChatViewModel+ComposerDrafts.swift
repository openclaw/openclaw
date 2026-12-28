import Foundation
import Observation

/// Durable drafts: the client-state store owns each session's draft, and
/// `input`/`attachments` buffer only the visible key. Text with no stored
/// draft (no store, key unresolved, load pending or unreadable, or a save
/// that failed) stays in `draftsBySession` for this launch.
extension OpenClawChatViewModel {
    static let composerDraftSaveDelay: Duration = .milliseconds(300)

    @MainActor
    @Observable
    final class DraftStorage {
        var key: String?
        var positions: [OpenClawPendingAttachment.ID: Int] = [:]
    }

    struct ComposerDraftSync {
        var loading: (key: String, consumedThrough: UInt64?)?
        var load: Task<Void, Never>?
        var saveTimer: Task<Void, Never>?
        /// A send captured before its draft loaded owns that text until it settles.
        var send: Task<Void, Never>?
        var replacementComposer: (@MainActor () -> OpenClawChatViewModel?)?
        var pendingText: (revision: UInt64, text: String, isWriting: Bool)?
        var savedRevision: UInt64?
        /// Switch-away saves still in flight or failed; their text stays in `draftsBySession`.
        var unsavedDrafts: [String: (revision: UInt64, move: NewChatComposer?)] = [:]
        /// Restored text newer than the stored row, which it replaces when the load lands.
        var replacesStoredDraftKey: String?
        var insertingAttachmentIDs: Set<OpenClawPendingAttachment.ID> = []
        var isApplying = false
        var moving = false
    }

    struct NewChatComposer {
        let draft: NewChatDraft?
        let input: String
        let excerpt: OpenClawChatReplyTarget?
        let mentions: [ChatMentionPick]
        let attachments: [OpenClawPendingAttachment]
        let storage: DraftStorage
        let revision: UInt64
    }

    var newChatComposer: NewChatComposer {
        NewChatComposer(
            draft: self.newChatDraft,
            input: self.input,
            excerpt: self.replyTarget?.isExcerpt == true ? self.replyTarget : nil,
            mentions: self.composerMentionPicks,
            attachments: self.attachments,
            storage: self.composerDraftStorage,
            revision: self.composerRevisionsBySession[self.visibleComposerKey, default: 0])
    }

    public func inheritNewChatDraft(from previous: OpenClawChatViewModel) {
        guard previous.isTransportDetached, !self.isTransportDetached else { return }
        for (key, pending) in previous.composerDraftSync.unsavedDrafts {
            guard let move = pending.move, move.storage.key != key else { continue }
            self.composerDraftSync.unsavedDrafts[key] = pending
        }
        if previous.sessionKey != self.sessionKey, let key = previous.composerDraftKey,
           previous.composerDraftStorage.key != key
        {
            let move = previous.newChatComposer
            self.composerDraftSync.unsavedDrafts[key] = (move.revision, move)
        }
        if let pending = self.composerDraftSync.unsavedDrafts.removeValue(forKey: self.sessionKey)?.move {
            self.restoreNewChatComposer(pending)
        } else if let draft = previous.newChatDraft, draft.key == self.sessionKey {
            self.newChatDraft = draft
            if previous.isNewChatDraft, previous.sessionKey == self.sessionKey {
                self.restoreNewChatComposer(previous.newChatComposer)
            }
        }
    }

    func restoreNewChatComposer(_ composer: NewChatComposer) {
        if composer.draft?.key == self.sessionKey { self.newChatDraft = composer.draft }
        self.replyTarget = composer.excerpt
        self.applyComposerDraft(text: composer.input, attachments: composer.attachments)
        self.sessionPresence.mentionPicks = composer.mentions
        guard let source = composer.storage.key, let key = self.durableComposerDraftKey, self.composerDraftStore != nil
        else { return }
        self.cancelComposerDraftLoad()
        self.composerDraftKey = key
        self.composerRevisionsBySession[key] = composer.revision
        self.composerDraftStorage = composer.storage
        if source != key { self.saveVisibleComposerDraft() }
    }

    /// The presenter has kept the same editor across a transport replacement. Both late keystrokes
    /// and a send that gives back its in-memory draft belong to that editor.
    public func handOffComposerDraft(
        to replacement: OpenClawChatViewModel) -> @MainActor () -> OpenClawChatViewModel?
    {
        replacement.input = self.input
        replacement.sessionPresence.mentionPicks = self.composerMentionPicks
        let resolve = replacement.composerModelResolver()
        self.composerDraftSync.replacementComposer = resolve
        return resolve
    }

    /// Owns the visible composer's revision and recall state. A bound draft
    /// keeps its key until a switch, so a later identity change cannot split them.
    var visibleComposerKey: String {
        self.composerDraftKey ?? self.composerSessionKey(for: self.sessionKey)
    }

    /// Tail of the installation-wide draft write chain.
    var composerDraftWrites: Task<Void, Never>? {
        self.composerDraftStore?.databases.composerDraftWrites.tail
    }

    /// Nil until the draft's owner is known: an agent, plus the routing
    /// contract for `main`/`global` aliases. Earlier edits stay in memory and
    /// are appended to the stored draft once the key resolves.
    var durableComposerDraftKey: String? {
        let qualifiedOwner = OpenClawChatSessionKey.agentID(from: self.sessionKey)
        guard qualifiedOwner ?? self.explicitSessionAgentID ?? self.activeAgentId ?? self.agentCatalog?.defaultId != nil
        else { return nil }
        let parts = self.sessionKey.split(separator: ":", maxSplits: 2)
        let alias = qualifiedOwner != nil && parts.count == 3 ? String(parts[2]) : self.sessionKey
        if ["main", "global"].contains(alias.lowercased()),
           OpenClawChatSessionRoutingContract.parse(
               self.agentCatalog?.sessionRoutingContract ?? self.sessionRoutingContract) == nil
        {
            return nil
        }
        return self.composerSessionKey(for: self.sessionKey)
    }

    /// Binds the composer to the visible session's stored draft once its key
    /// resolves. An identity change leaves the previous draft with its own key.
    func syncComposerDraftKey() {
        guard self.composerDraftStore != nil, !self.isTransportDetached,
              let key = self.durableComposerDraftKey,
              key != self.composerDraftKey, key != self.composerDraftSync.loading?.key
        else { return }
        if self.composerDraftKey != nil {
            // An unsaved attachment keeps the current draft until it is stored or removed.
            guard !self.isAttachmentOwnerPinned else { return }
            self.unbindComposerDraft()
        }
        self.loadComposerDraft(key: key)
    }

    /// Starts saving the visible draft to its key and empties the composer.
    /// Until that save lands, this launch keeps the text as if no draft were stored.
    func unbindComposerDraft() {
        if let pending = self.saveVisibleComposerDraft() {
            if pending.text.isEmpty {
                self.draftsBySession.removeValue(forKey: pending.key)
            } else {
                self.draftsBySession[pending.key] = pending.text
            }
            let move = self.composerDraftStorage.key == pending.key ? nil : self.newChatComposer
            self.composerDraftSync.unsavedDrafts[pending.key] = (pending.revision, move)
        }
        self.resetComposerDraftBinding()
    }

    func resetComposerDraftBinding() {
        self.composerDraftSync.saveTimer?.cancel()
        self.cancelComposerDraftLoad()
        self.composerDraftSync.pendingText = nil
        self.composerDraftSync.savedRevision = nil
        self.composerDraftStorage = DraftStorage()
        self.composerDraftSync.insertingAttachmentIDs = []
        self.composerDraftKey = nil
        // A tile still preparing or failed belongs to the chat being left; its read is dropped.
        self.preparingAttachments = []
        self.applyComposerDraft(text: "", attachments: [])
    }

    func moveComposerToFreshSession(_ fresh: NewChatDraft) {
        let composer = self.newChatComposer
        guard let source = self.composerDraftKey, let store = self.composerDraftStore else {
            self.input = ""
            self.newChatDraft = fresh
            self.switchSession(to: fresh.key)
            self.restoreNewChatComposer(composer)
            return
        }
        let destination = self.composerSessionKey(for: fresh.key)
        self.flushComposerDraftText()
        let savedAttachments = self.attachments
        let storage = self.composerDraftStorage
        self.composerDraftSync.moving = true
        self.isSubmittingDraft = true
        self.chainComposerDraftWrite { [weak self] in
            guard let self else { return }
            let revision = self.composerRevisionsBySession[source, default: 0]
            let moved = await store.saveComposerDraftText(
                key: destination,
                text: self.input,
                revision: revision,
                movingFrom: (storage.key ?? source, savedAttachments.compactMap { storage.positions[$0.id] }))
            if moved { storage.key = destination }
            self.composerDraftSync.moving = false
            self.isSubmittingDraft = false
            guard !self.isTransportDetached, self.composerDraftKey == source else { return }
            if moved {
                let input = self.input
                let attachments = self.attachments
                let currentRevision = self.composerRevisionsBySession[source, default: 0]
                self.composerDraftSync.savedRevision = currentRevision
                self.newChatDraft = fresh
                self.adoptCreatedSession(fresh.key)
                self.cancelComposerDraftLoad()
                self.composerDraftKey = destination
                self.composerRevisionsBySession[destination] = currentRevision
                self.composerDraftSync.savedRevision = revision
                self.composerDraftStorage = storage
                self.applyComposerDraft(text: input, attachments: attachments)
                self.replyTarget = composer.excerpt
                self.sessionPresence.mentionPicks = composer.mentions
            } else {
                self.errorText = String(localized: "Couldn’t move this draft. Choose the project again to retry.")
            }
            self.composerAttachmentsChanged(from: savedAttachments)
            self.flushComposerDraftText()
        }
    }

    func cancelComposerDraftLoad() {
        self.composerDraftSync.load?.cancel()
        self.composerDraftSync.load = nil
        self.composerDraftSync.loading = nil
    }

    /// Saves now instead of after the typing pause, e.g. when iOS backgrounds
    /// the app, and retries attachments whose earlier save failed.
    public func flushComposerDraftText() {
        guard !self.composerDraftSync.moving else { return }
        self.saveVisibleComposerDraft()
        guard let key = self.composerDraftKey, !self.isTransportDetached else { return }
        for attachment in self.attachments where self.composerDraftStorage.positions[attachment.id] == nil {
            self.persistComposerDraftAttachment(attachment, key: key)
        }
    }

    /// Nil when the stored text is already current. A failed save leaves the
    /// saved revision behind, so the next flush, background or quit retries it.
    @discardableResult
    private func saveVisibleComposerDraft() -> (key: String, text: String, revision: UInt64)? {
        self.composerDraftSync.saveTimer?.cancel()
        self.composerDraftSync.saveTimer = nil
        guard !self.composerDraftSync.moving, let store = self.composerDraftStore,
              let key = self.composerDraftKey, !self.isTransportDetached
        else { return nil }
        let revision = self.composerRevisionsBySession[key, default: 0]
        guard self.composerDraftSync.savedRevision != revision else { return nil }
        let text: String
        if let pending = self.composerDraftSync.pendingText, pending.revision == revision {
            text = pending.text
            if pending.isWriting { return (key, text, revision) }
        } else {
            text = (self.inputHistoriesBySession[key] ?? ChatInputHistory())
                .draftForSessionSwitch(currentDraft: self.input)
        }
        self.composerDraftSync.pendingText = (revision, text, true)
        let storage = self.composerDraftStorage
        self.chainComposerDraftWrite { [weak self] in
            let source = storage.key.flatMap { $0 == key ? nil : (key: $0, positions: Array(storage.positions.values)) }
            let saved = await store.saveComposerDraftText(key: key, text: text, revision: revision, movingFrom: source)
            if saved { storage.key = key }
            guard let self else { return }
            if self.composerDraftKey == key, self.composerDraftSync.pendingText?.revision == revision {
                self.composerDraftSync.pendingText = saved ? nil : (revision, text, false)
                if saved { self.composerDraftSync.savedRevision = revision }
            }
            if saved, self.composerDraftSync.unsavedDrafts[key]?.revision == revision {
                self.composerDraftSync.unsavedDrafts[key] = nil
                self.draftsBySession.removeValue(forKey: key)
            }
            if saved, source != nil { self.applyDeferredExternalStateIfReady() }
        }
        return (key, text, revision)
    }

    /// Saves now and waits until the write lands, e.g. before macOS quits.
    public func persistComposerDraft() async {
        self.flushComposerDraftText()
        await self.composerDraftWrites?.value
    }

    func scheduleComposerDraftSave() {
        guard self.composerDraftKey != nil, !self.isTransportDetached else { return }
        self.composerDraftSync.saveTimer?.cancel()
        self.composerDraftSync.saveTimer = Task { [weak self] in
            try? await Task.sleep(for: Self.composerDraftSaveDelay)
            guard !Task.isCancelled else { return }
            self?.flushComposerDraftText()
        }
    }

    /// Settles earlier draft writes so an enqueue can clear the draft in its
    /// own transaction. Nil unless the send was captured from the stored draft.
    /// An attachment send pins the session, so the positions stay this draft's.
    func composerDraftConsumption(
        key: String,
        revision: UInt64?,
        attachments: [OpenClawPendingAttachment]) async -> OpenClawChatComposerDraftConsumption?
    {
        guard self.composerDraftKey == key else { return nil }
        let storage = self.composerDraftStorage
        self.flushComposerDraftText()
        await self.composerDraftWrites?.value
        return OpenClawChatComposerDraftConsumption(
            draftKey: storage.key ?? key,
            revision: revision,
            attachmentPositions: attachments.compactMap { storage.positions[$0.id] })
    }

    func retireSubmittedSuggestionDraft(
        _ text: String, key: String, revision: UInt64, stored: Bool, recalled: Bool) async
    {
        if recalled {
            if !self.isTransportDetached, self.visibleComposerKey == key,
               self.composerRevisionsBySession[key] == revision, self.cancelInputRecall()
            {
                self.flushComposerDraftText()
            }
            return
        }
        if stored, self.composerDraftSync.loading?.key == key { await self.composerDraftSync.load?.value }
        guard !self.isTransportDetached, (self.inputHistoriesBySession[key]?.lastEditRevision ?? 0) <= revision
        else { return }
        let draftRevision = self.composerRevisionsBySession[key, default: revision]
        if self.visibleComposerKey == key {
            if self.inputHistoriesBySession[key]?.isRecalling == true {
                guard self.inputHistoriesBySession[key]?.retireStashedDraft(matching: text) == true else { return }
                self.composerRevisionsBySession[key, default: 0] &+= 1
            } else if self.input.utf8.elementsEqual(text.utf8) {
                self.input = ""
            } else {
                return
            }
            if self.composerDraftKey == key {
                self.flushComposerDraftText()
                return
            }
        }
        if self.savedDraftRevisionsBySession[key] == draftRevision || self.composerDraftSync
            .unsavedDrafts[key]?.revision == draftRevision,
            self.draftsBySession[key]?.utf8.elementsEqual(text.utf8) == true
        {
            self.draftsBySession[key] = nil
            self.savedDraftRevisionsBySession[key] = nil
            self.composerDraftSync.unsavedDrafts[key] = nil
        }
        if stored, let store = self.composerDraftStore {
            self.chainComposerDraftWrite {
                await store.retireSubmittedDraftText(text, key: key, revision: draftRevision)
            }
        }
    }

    /// The enqueue transaction already removed the attachments it consumed.
    func noteComposerDraftConsumed(_ consumption: OpenClawChatComposerDraftConsumption) {
        let key = consumption.draftKey
        if let revision = consumption.revision {
            self.retireQueuedDraftText(key: key, revision: revision)
        }
        guard self.composerDraftKey == key else { return }
        let consumed = Set(consumption.attachmentPositions)
        self.composerDraftStorage.positions = self.composerDraftStorage.positions
            .filter { !consumed.contains($0.value) }
    }

    private func retireQueuedDraftText(key: String, revision: UInt64) {
        if self.composerDraftSync.unsavedDrafts[key]?.revision == revision {
            self.composerDraftSync.unsavedDrafts[key] = nil
            self.draftsBySession[key] = nil
        }
        if self.composerDraftSync.loading?.key == key {
            self.composerDraftSync.loading?.consumedThrough = revision
        }
        if self.composerDraftSync.replacesStoredDraftKey == key, self.visibleComposerKey == key,
           self.composerRevisionsBySession[key] == revision, !self.isTransportDetached
        {
            self.input = ""
        }
        if self.composerDraftKey == key, self.composerDraftSync.pendingText?.revision == revision {
            self.composerDraftSync.pendingText = nil
        }
    }

    /// Edit and restore: moves an outbox row into the draft for `key`, inside
    /// the draft write chain. The typed draft is saved first, so the store
    /// appends below what the composer shows. `isStillAllowed` runs right
    /// before the composer changes. The composer shows the merged draft before
    /// the store write, so any save queued meanwhile keeps the moved text; a
    /// refusal takes it back out. Accepted: a refusal racing a keystroke or
    /// session switch in that window, or a kill after a background flush saved
    /// the merged text but before the rollback save, leaves the text in the
    /// draft beside its row. Another composer bound to the same key (a second
    /// macOS window) keeps last-writer-wins.
    func moveOutboxCommandToComposerDraft(
        _ command: OpenClawChatOutboxCommand,
        key: String,
        restoring failure: OpenClawChatOutboxRetryExpectation?,
        notice: String?,
        isStillAllowed: @escaping @MainActor () -> Bool) async -> OpenClawChatOutboxMoveResult
    {
        guard let store = self.composerDraftStore else { return .unavailable }
        self.flushComposerDraftText()
        return await withCheckedContinuation { continuation in
            self.chainComposerDraftWrite { [weak self] in
                let previews = await Self.composerPreviews(for: command.attachments)
                guard let self, self.composerDraftKey == key, !self.isTransportDetached, isStillAllowed() else {
                    continuation.resume(returning: .unavailable)
                    return
                }
                // The save above landed and nothing was typed since: the stored draft matches the composer.
                let isSaved = self.composerDraftSync.savedRevision == self.composerRevisionsBySession[key, default: 0]
                var history = self.inputHistoriesBySession[key] ?? ChatInputHistory()
                let base = history.draftForSessionSwitch(currentDraft: self.input)
                history.resetNavigation()
                self.inputHistoriesBySession[key] = history
                let merged = OpenClawChatComposerDraft.appending(command.text, to: base)
                let moved = zip(command.attachments, previews).map { stored, preview in
                    Self.pendingAttachment(stored, preview: preview)
                }
                let movedIDs = Set(moved.map(\.id))
                // The store inserts these rows; a flush meanwhile must not insert them again.
                self.composerDraftSync.insertingAttachmentIDs.formUnion(movedIDs)
                self.applyComposerDraft(text: merged, attachments: self.attachments + moved)
                let revision = self.composerRevisionsBySession[key, default: 0] &+ 1
                self.composerRevisionsBySession[key] = revision
                let result = await store.cancelCommand(
                    id: command.id,
                    moveToDraftKey: key,
                    revision: revision,
                    restoring: failure)
                if case .moved = result {
                    // Edit retires an older restore notice; set before a switch can return early.
                    self.composerNoticesBySession[key] = notice.map(ComposerNotice.restored)
                }
                // After a switch the stored draft already has the move; the
                // unbind save carried the merged composer.
                guard self.composerDraftKey == key else {
                    continuation.resume(returning: result)
                    return
                }
                self.composerDraftSync.insertingAttachmentIDs.subtract(movedIDs)
                if case let .moved(stored) = result {
                    if let replyToId = command.replyToId {
                        if let original = self.messages.first(where: { $0.transcriptMessageID == replyToId }) {
                            self.setReplyTarget(original, assistantName: self.selectedAgent?.displayName)
                        } else {
                            // The original is outside the loaded history; keep the link under a generic label.
                            let label = String(localized: "an earlier message")
                            self.setReplyTarget(
                                messageID: UUID(), text: label, senderLabel: label, sourceMessageID: replyToId)
                        }
                    }
                    for (attachment, row) in zip(moved, stored) {
                        if self.attachments.contains(where: { $0.id == attachment.id }) {
                            self.composerDraftStorage.positions[attachment.id] = row.position
                        } else {
                            await store.deleteComposerDraftAttachment(key: key, position: row.position)
                        }
                    }
                    if isSaved, self.composerRevisionsBySession[key] == revision {
                        self.composerDraftSync.savedRevision = revision
                    } else {
                        self.composerRevisionsBySession[key, default: 0] &+= 1
                        self.flushComposerDraftText()
                    }
                } else {
                    let text = self.input == merged ? base : self.input
                    self.applyComposerDraft(
                        text: text,
                        attachments: self.attachments.filter { !movedIDs.contains($0.id) })
                    self.composerRevisionsBySession[key, default: 0] &+= 1
                    self.flushComposerDraftText()
                }
                // Positions are set or the attachments are gone, so a deferred switch can apply.
                self.applyDeferredExternalStateIfReady()
                continuation.resume(returning: result)
            }
        }
    }

    enum ComposerNotice {
        case restored(String)
        case missingAttachment(String)

        var text: String {
            switch self {
            case let .restored(text), let .missingAttachment(text): text
            }
        }
    }

    /// Why a restored message is back in this session's composer; cleared by the next edit or send.
    public var composerNotice: String? {
        self.composerNoticesBySession[self.visibleComposerKey]?.text
    }

    var inlineComposerNotice: String? {
        #if os(iOS)
        guard case let .missingAttachment(text) = self.composerNoticesBySession[self.visibleComposerKey] else {
            return nil
        }
        return text
        #else
        return self.composerNotice
        #endif
    }

    func clearComposerNotice() {
        let key = self.visibleComposerKey
        if self.composerNoticesBySession[key] != nil {
            self.composerNoticesBySession.removeValue(forKey: key)
        }
    }

    func composerAttachmentsChanged(from previous: [OpenClawPendingAttachment]) {
        guard !self.composerDraftSync.isApplying, !self.composerDraftSync.moving else { return }
        self.clearComposerNotice()
        guard let store = self.composerDraftStore, !self.isTransportDetached,
              let key = self.composerDraftKey
        else { return }
        let storage = self.composerDraftStorage
        let currentIDs = Set(self.attachments.map(\.id))
        for attachment in previous where !currentIDs.contains(attachment.id) {
            guard let position = self.composerDraftStorage.positions.removeValue(forKey: attachment.id)
            else { continue }
            self.chainComposerDraftWrite {
                await store.deleteComposerDraftAttachment(key: storage.key ?? key, position: position)
            }
        }
        let previousIDs = Set(previous.map(\.id))
        for attachment in self.attachments where !previousIDs.contains(attachment.id) {
            self.persistComposerDraftAttachment(attachment, key: key)
        }
    }

    private func persistComposerDraftAttachment(_ attachment: OpenClawPendingAttachment, key: String) {
        guard let store = self.composerDraftStore,
              self.composerDraftSync.insertingAttachmentIDs.insert(attachment.id).inserted
        else { return }
        let stored = OpenClawChatOutboxAttachment(
            type: attachment.type,
            mimeType: attachment.mimeType,
            fileName: attachment.fileName,
            data: attachment.data,
            durationSeconds: attachment.durationSeconds)
        let id = attachment.id
        let revision = self.composerRevisionsBySession[key, default: 0]
        let storage = self.composerDraftStorage
        self.chainComposerDraftWrite { [weak self] in
            let storedKey = storage.key ?? key
            let result = await store.insertComposerDraftAttachment(
                key: storedKey,
                attachment: stored,
                revision: revision)
            // After a switch the row stays with the draft it was added to.
            guard let self, self.composerDraftKey == key else { return }
            self.composerDraftSync.insertingAttachmentIDs.remove(id)
            switch result {
            case let .inserted(position):
                if self.attachments.contains(where: { $0.id == id }) {
                    self.composerDraftStorage.positions[id] = position
                    self.applyDeferredExternalStateIfReady()
                } else {
                    await store.deleteComposerDraftAttachment(key: storedKey, position: position)
                }
            case .draftFull:
                self.attachments.removeAll { $0.id == id }
                self.errorText = String(format: String(localized: "Too large to send: %@"), stored.fileName)
            case .unavailable:
                // Without a stored position the attachment pins this chat; the next flush retries it.
                guard self.attachments.contains(where: { $0.id == id }) else { return }
                self.errorText = String(
                    format: String(
                        localized: "Couldn’t save %@ with this draft. Send or remove it before switching chats."),
                    stored.fileName)
            }
        }
    }

    private func chainComposerDraftWrite(_ write: @escaping @MainActor @Sendable () async -> Void) {
        self.composerDraftStore?.databases.composerDraftWrites.append(write)
    }

    private func loadComposerDraft(key: String) {
        guard let store = self.composerDraftStore else { return }
        self.composerDraftSync.loading = (key, nil)
        // Reads after every draft write already started, including a replaced model's.
        let writes = self.composerDraftWrites
        self.composerDraftSync.load = Task { [weak self] in
            await writes?.value
            guard !Task.isCancelled else { return }
            let draft = await store.loadComposerDraft(key: key)
            let previews = await Self.composerPreviews(for: draft?.attachments.map(\.attachment) ?? [])
            await self?.composerDraftSync.send?.value
            guard let self, !Task.isCancelled, let loading = self.composerDraftSync.loading,
                  loading.key == key else { return }
            self.composerDraftSync.loading = nil
            // Unreadable storage keeps edits in memory rather than saving over a draft never read.
            guard var draft else { return }
            if let revision = loading.consumedThrough, draft.revision <= revision {
                draft = .init(text: "", revision: draft.revision, attachments: draft.attachments)
            }
            self.applyLoadedComposerDraft(draft, key: key, previews: previews)
            await self.deliverAcceptedSuggestionDrafts()
        }
    }

    /// Input typed (or seeded by the presenter) before the load landed is
    /// appended to the stored draft, never overwritten by it. Text restored
    /// from a switch-away save is newer than the row, so it replaces the row.
    private func applyLoadedComposerDraft(
        _ draft: OpenClawChatComposerDraft,
        key: String,
        previews: [OpenClawPlatformImage?])
    {
        var history = self.inputHistoriesBySession[key] ?? ChatInputHistory()
        let typed = history.draftForSessionSwitch(currentDraft: self.input)
        let replacesStoredText = self.composerDraftSync.replacesStoredDraftKey == key
        self.composerDraftSync.replacesStoredDraftKey = nil
        let text = if replacesStoredText || typed == draft.text {
            typed
        } else if typed.isEmpty {
            draft.text
        } else {
            draft.text.isEmpty ? typed : draft.text + "\n\n" + typed
        }
        // Seeding from the row keeps a detached or recreated model's late
        // clear from deleting text saved after it.
        let revision = max(self.composerRevisionsBySession[key, default: 0], draft.revision)
        let textChanged = !text.utf8.elementsEqual(draft.text.utf8)
        self.composerRevisionsBySession[key] = textChanged ? revision &+ 1 : revision
        self.composerDraftSync.savedRevision = draft.revision
        var positions: [OpenClawPendingAttachment.ID: Int] = [:]
        let loaded = zip(draft.attachments, previews).map { stored, preview in
            let attachment = Self.pendingAttachment(stored.attachment, preview: preview)
            positions[attachment.id] = stored.position
            return attachment
        }
        let typedAttachments = self.attachments
        self.composerDraftStorage.key = key
        self.composerDraftStorage.positions = positions
        self.composerDraftKey = key
        if text != typed {
            let picks = history.isRecalling ? history.stashedPicks : self.composerMentionPicks
            let offset = text.utf16.count - typed.utf16.count
            history.resetNavigation()
            self.inputHistoriesBySession[key] = history
            self.applyComposerDraft(text: text, attachments: loaded + typedAttachments)
            self.sessionPresence.mentionPicks = picks.map { $0.shifted(by: offset) }
        } else {
            self.applyComposerDraft(text: self.input, attachments: loaded + typedAttachments)
        }
        for attachment in typedAttachments {
            self.persistComposerDraftAttachment(attachment, key: key)
        }
        if textChanged {
            self.flushComposerDraftText()
        }
        self.applyDeferredExternalStateIfReady()
        // A page may have proved a rejected row before this draft bound.
        self.restoreRejectedOutboxMessageIfProven()
    }

    @concurrent
    private nonisolated static func composerPreviews(
        for attachments: [OpenClawChatOutboxAttachment]) async -> [OpenClawPlatformImage?]
    {
        attachments.map { stored in
            guard !Task.isCancelled, stored.mimeType.hasPrefix("image/") else { return nil }
            return ChatMediaImageDecoder.decodeComposerPreview(stored.data)
        }
    }

    private static func pendingAttachment(
        _ stored: OpenClawChatOutboxAttachment,
        preview: OpenClawPlatformImage?) -> OpenClawPendingAttachment
    {
        OpenClawPendingAttachment(
            url: nil,
            data: stored.data,
            fileName: stored.fileName,
            mimeType: stored.mimeType,
            type: stored.type,
            preview: preview,
            durationSeconds: stored.durationSeconds)
    }

    private func applyComposerDraft(text: String, attachments: [OpenClawPendingAttachment]) {
        self.isApplyingRecalledInput = true
        self.composerDraftSync.isApplying = true
        self.input = text
        self.attachments = attachments
        self.composerDraftSync.isApplying = false
        self.isApplyingRecalledInput = false
    }
}
