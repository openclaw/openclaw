import Foundation
import Observation
import OpenClawProtocol

/// The macOS window owns one roster. Views retain query membership, never mutable row copies.
@MainActor @Observable
public final class OpenClawChatSessionSidebarData {
    struct Read {
        let scope: Int
        let revision: Int
    }

    enum Field: String, CaseIterable { case label, pinned, archived, snoozed, unread, category, color }
    private struct Pending {
        let target: OpenClawChatSessionEntry
        let fields: [Field]
        let update: (inout OpenClawChatSessionEntry) -> Void
    }

    @ObservationIgnored private var entries: [String: OpenClawChatSessionEntry] = [:]
    @ObservationIgnored private var rosters: [String: [String]] = [:]
    private var rosterRevisions: [String: Int] = [:]
    private var revisions: [String: Int] = [:]
    private var fieldDates: [String: [Field: Double]] = [:]
    private var receipts: [String: [Field: (ack: OpenClawChatSessionPatchReceipt, cutoff: Int, order: Int)]] = [:]
    @ObservationIgnored private var pending: [Int: Pending] = [:]
    @ObservationIgnored private var latest: [String: Int] = [:]
    private var revision = 0
    private(set) var scopeRevision = 0
    var onChange: (() -> Void)?
    var queryState: ChatSidebarQueryState?
    @ObservationIgnored let refreshCoordinator = OpenClawChatSessionRefreshCoordinator()

    private struct AddressedNameQuery: Hashable {
        let key: String
        let agentID: String
    }

    enum Projection: Hashable { case conversation(String), members([String]), swarm, sidebar, sidebarTree }
    private(set) var projectionRevision = 0
    private(set) var displayNamesRevision = 0
    @ObservationIgnored private var observedAddressedNames: [AddressedNameQuery: String?] = [:]
    @ObservationIgnored private var observedAddressedNamesOverflowed = false
    @ObservationIgnored private var rosterKeyIndex: [String: [String: [String]]] = [:]
    @ObservationIgnored private var projections: [Projection: [OpenClawChatSessionEntry]] = [:]
    @ObservationIgnored var onProjectionComputed: ((Projection) -> Void)?

    public init() {}

    isolated deinit { self.refreshCoordinator.cancel() }

    func invalidateQueryProjection() {
        self.projections[.sidebar] = nil
        self.projections[.sidebarTree] = nil
    }

    static func identity(_ row: OpenClawChatSessionEntry) -> String {
        "\(OpenClawChatSessionKey.agentID(from: row.key) ?? row.agentId ?? "")\u{0}\(row.key)"
    }

    func row(key: String, agentID: String?) -> OpenClawChatSessionEntry? {
        let id = "\(OpenClawChatSessionKey.agentID(from: key) ?? agentID ?? "")\u{0}\(key)"
        return self.project([id]).first
    }

    func project(_ ids: [String]) -> [OpenClawChatSessionEntry] {
        self.cachedProjection(.members(ids)) {
            ids.compactMap { self.entries[$0].map(self.project) }
        }
    }

    private func project(_ entry: OpenClawChatSessionEntry) -> OpenClawChatSessionEntry {
        var row = entry
        for (id, intent) in self.pending.sorted(by: { $0.key < $1.key }) where
            Self.identity(intent.target) == Self.identity(row) && intent.target.sessionId == row.sessionId
        {
            var proposed = row
            intent.update(&proposed)
            for field in intent.fields where self.latest[Self.identity(row) + "\u{0}" + field.rawValue] == id {
                Self.copy(field, from: proposed, to: &row)
            }
        }
        return row
    }

    func conversationRows(agentID: String?) -> [OpenClawChatSessionEntry] {
        self.cachedProjection(.conversation(agentID ?? "")) {
            OpenClawChatSessionListOrganizer.organize(
                self.project(self.rosters[agentID ?? ""] ?? []).filter { !$0.isArchived },
                preservingPersonalPinOrder: true)
        }
    }

    func cachedProjection(
        _ key: Projection, build: () -> [OpenClawChatSessionEntry]) -> [OpenClawChatSessionEntry]
    {
        // Cache hits must still subscribe to the owner boundary, including empty rosters.
        _ = self.projectionRevision
        if let rows = self.projections[key] { return rows }
        self.onProjectionComputed?(key)
        let rows = build()
        self.projections[key] = rows
        return rows
    }

    func addressedChatName(for key: String, agentID: String?) -> String? {
        _ = self.displayNamesRevision
        let scope = agentID ?? ""
        let query = AddressedNameQuery(key: key, agentID: scope)
        let name = self.resolveAddressedChatName(for: key, agentID: scope)
        if self.observedAddressedNames[query] != nil || self.observedAddressedNames.count < 64 {
            self.observedAddressedNames[query] = name
        } else {
            self.observedAddressedNamesOverflowed = true
        }
        return name
    }

    private func resolveAddressedChatName(for key: String, agentID: String) -> String? {
        let normalized = key.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let index: [String: [String]]
        if let cached = self.rosterKeyIndex[agentID] {
            index = cached
        } else {
            var built: [String: [String]] = [:]
            for id in self.rosters[agentID] ?? [] {
                guard let entry = self.entries[id] else { continue }
                let entryKey = entry.key.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
                built[entryKey, default: []].append(id)
            }
            self.rosterKeyIndex[agentID] = built
            index = built
        }
        guard let matchingIDs = index[normalized] else { return nil }
        for id in matchingIDs.reversed() {
            guard let entry = self.entries[id] else { continue }
            let projected = self.project(entry)
            guard !projected.isArchived else { continue }
            let name = ChatSessionSidebarModel.displayName(for: projected)
            if name != ChatSessionSidebarModel.displayName(forKey: projected.key) { return name }
        }
        return nil
    }

    private func didChange() {
        self.projections.removeAll(keepingCapacity: true)
        self.projectionRevision += 1
        if self.observedAddressedNamesOverflowed || !self.observedAddressedNames.isEmpty {
            let changed = self.observedAddressedNamesOverflowed || self.observedAddressedNames
                .contains { query, cached in
                    self.resolveAddressedChatName(for: query.key, agentID: query.agentID) != cached
                }
            if changed {
                self.observedAddressedNames.removeAll(keepingCapacity: true)
                self.observedAddressedNamesOverflowed = false
                self.displayNamesRevision &+= 1
            }
        }
        self.onChange?()
    }

    func beginRead() -> Read {
        self.revision += 1
        return Read(scope: self.scopeRevision, revision: self.revision)
    }

    /// All list ingress uses request order, local-write order, then same-incarnation observer order.
    @discardableResult
    func receive(
        _ rows: [OpenClawChatSessionEntry],
        read: Read,
        replacingAgent agentID: String? = nil,
        enriched: Bool = false) -> [String]
    {
        guard read.scope == self.scopeRevision else { return [] }
        if let agentID, read.revision < self.rosterRevisions[agentID, default: 0] { return [] }
        for incoming in rows {
            let id = Self.identity(incoming)
            guard read.revision >= self.revisions[id, default: 0] else { continue }
            if let held = self.entries[id], held.sessionId == incoming.sessionId,
               let offeredDate = incoming.updatedAt, let heldDate = held.updatedAt, offeredDate < heldDate { continue }
            var row = incoming
            if !enriched, let held = self.entries[id], held.sessionId == row.sessionId, row.sessionId != nil {
                // Existing metadata/palette requests omit enrichment; absence is not a clearing receipt.
                row.derivedTitle = row.derivedTitle ?? held.derivedTitle
                row.lastMessagePreview = row.lastMessagePreview ?? held.lastMessagePreview
            }
            if let held = self.entries[id], held.sessionId == row.sessionId, row.sessionId != nil,
               ChatSessionSidebarModel.isRunning(row), let digest = held.observerDigest,
               let runID = digest.runId, row.activeRunIds?.contains(runID) == true,
               row.observerDigest.map({ ChatSessionSidebarModel.isNewer(digest, than: $0) }) ?? true
            {
                // ui/src/lib/observer-digest.ts:60 orders copies by observer revision, then updatedAt.
                row.observerDigest = digest
            }
            let receipts = (self.receipts[id] ?? [:]).sorted {
                ($0.value.ack.entry.updatedAt ?? 0, $0.value.order) < (
                    $1.value.ack.entry.updatedAt ?? 0,
                    $1.value.order)
            }
            for (field, receipt) in receipts where receipt.ack.matches(row) {
                if (row.updatedAt ?? 0) < (receipt.ack.entry.updatedAt ?? 0) || read.revision <= receipt.cutoff {
                    row = receipt.ack.applying(field: field, to: row)
                }
            }
            self.recordFieldChanges(row, previous: self.entries[id], at: row.updatedAt ?? 0)
            self.entries[id] = row
            self.revisions[id] = read.revision
        }
        let ids = rows.map(Self.identity)
        if let agentID {
            self.rosters[agentID] = ids
            self.rosterKeyIndex.removeValue(forKey: agentID)
            self.rosterRevisions[agentID] = read.revision
        }
        self.didChange()
        return ids
    }

    func replaceConversationRows(_ rows: [OpenClawChatSessionEntry], agentID: String?) {
        let read = self.beginRead()
        let ids = rows.filter {
            ChatSessionSidebarModel.isSessionInActiveAgentScope(
                key: $0.key,
                agentID: $0.agentId,
                activeAgentID: agentID)
        }.map(Self.identity)
        let hidden = (self.rosters[agentID ?? ""] ?? [])
            .filter { self.entries[$0].map(self.project)?.isArchived == true }
        for old in self.conversationRows(agentID: agentID) where !ids.contains(Self.identity(old)) {
            self.entries.removeValue(forKey: Self.identity(old))
            self.revisions[Self.identity(old)] = read.revision
        }
        for incoming in rows {
            let id = Self.identity(incoming)
            var row = incoming
            if let canonical = self.entries[id] {
                let visible = self.project(canonical)
                for intent in self.pending.values where Self.identity(intent.target) == id &&
                    intent.target.sessionId == row.sessionId
                {
                    // A writer changing run/settings facts must not commit another field's optimistic overlay.
                    for field in intent.fields where Self.same(field, incoming, visible) {
                        Self.copy(field, from: canonical, to: &row)
                    }
                }
            }
            if self.entries[id] != row {
                self.recordFieldChanges(row, previous: self.entries[id], at: row.updatedAt ?? 0)
                self.entries[id] = row
                self.revisions[id] = read.revision
            }
        }
        let nextIDs = ids + hidden.filter { !ids.contains($0) }
        // Field writes fence row facts without superseding an in-flight membership read.
        if Set(self.rosters[agentID ?? ""] ?? []) != Set(nextIDs) {
            self.rosterRevisions[agentID ?? ""] = read.revision
        }
        self.rosters[agentID ?? ""] = nextIDs
        self.rosterKeyIndex.removeValue(forKey: agentID ?? "")
        self.didChange()
    }

    func settleSettingsWrite(target: OpenClawChatSessionEntry?, scope: Int?) {
        guard scope == self.scopeRevision, let target,
              let current = self.entries[Self.identity(target)], current.sessionId == target.sessionId else { return }
        // A same-value ACK still supersedes reads issued while the settings intent was pending.
        self.revision += 1
        self.revisions[Self.identity(target)] = self.revision
    }

    func beginMutation(
        target: OpenClawChatSessionEntry,
        field: Field,
        update: @escaping (inout OpenClawChatSessionEntry) -> Void) -> Int?
    {
        guard let current = self.entries[Self.identity(target)],
              current.sessionId == target.sessionId else { return nil }
        var proposed = self.project(current)
        update(&proposed)
        // Archive also owns pin and snooze. A personal pin never owns a shared wake.
        let fields: [Field] = switch field {
        case .archived where proposed.isArchived: [.archived, .pinned, .snoozed]
        default: [field]
        }
        self.revision += 1
        self.pending[self.revision] = Pending(target: target, fields: fields, update: update)
        for field in fields {
            self.latest[Self.identity(target) + "\u{0}" + field.rawValue] = self.revision
        }
        self.didChange()
        return self.revision
    }

    func beginBatchMutation(target: OpenClawChatSessionEntry, action: ChatSessionBatchAction) -> Int? {
        guard action != .delete else { return nil }
        return self.beginMutation(target: target, field: action == .archive ? .archived : .pinned) {
            if action == .archive {
                $0.archived = true
                $0.pinned = false
                $0.pinnedAt = nil
                $0.snoozedUntil = nil
                $0.snoozedAt = nil
            } else {
                $0.pinned = action == .pin
            }
        }
    }

    func finishMutation(_ token: Int?, receipt: OpenClawChatSessionPatchReceipt?) {
        guard let token, let intent = self.pending.removeValue(forKey: token) else { return }
        if let receipt {
            self.confirmFields(receipt, target: intent.target, fields: intent.fields, order: token)
        } else {
            self.didChange()
        }
    }

    func confirmFields(
        _ receipt: OpenClawChatSessionPatchReceipt,
        target: OpenClawChatSessionEntry,
        fields: [Field],
        order: Int? = nil)
    {
        defer { self.didChange() }
        let id = Self.identity(target)
        guard receipt.matches(target), var current = self.entries[id], receipt.matches(current) else { return }
        for field in fields where
            (self.receipts[id]?[field]?.order ?? 0) <= (order ?? self.revision) &&
            self.fieldDates[id]?[field] ?? 0 <= receipt.entry.updatedAt ?? 0
        {
            // ui/src/lib/sessions/session-mutations.ts:328 retains acknowledged fields across older reads.
            self.receipts[id, default: [:]][field] = (receipt, self.revision, order ?? self.revision)
            let accepted = receipt.applying(field: field, to: current)
            self.recordFieldChanges(accepted, previous: current, at: receipt.entry.updatedAt ?? 0)
            self.fieldDates[id, default: [:]][field] = receipt.entry.updatedAt ?? 0
            current = accepted
        }
        self.entries[id] = current
    }

    func restoredIDs(after readRevision: Int) -> [String] {
        // A confirmed restore outranks membership read before its ACK, just as its row fields do.
        // A later authoritative list can retire this temporary membership without a second cache.
        self.receipts.compactMap { id, fields -> (String, Int)? in
            guard let receipt = fields[.archived], receipt.cutoff >= readRevision,
                  receipt.ack.entry.archivedAt == nil, let row = self.entries[id],
                  receipt.ack.matches(row), !row.isArchived else { return nil }
            return (id, receipt.order)
        }.sorted { ($0.1, $0.0) < ($1.1, $1.0) }.map(\.0)
    }

    func remove(_ target: OpenClawChatSessionEntry) {
        let id = Self.identity(target)
        guard self.entries[id]?.sessionId == target.sessionId else { return }
        self.revision += 1
        self.revisions[id] = self.revision
        self.entries.removeValue(forKey: id)
        self.didChange()
    }

    func invalidate(clear: Bool = false) {
        self.invalidateQuery(clear: clear)
        self.scopeRevision += 1
        self.pending = [:]
        self.latest = [:]
        self.receipts = [:]
        if clear {
            self.entries = [:]
            self.rosters = [:]
            self.rosterKeyIndex = [:]
        }
        self.didChange()
    }

    func applyObserver(_ digest: SessionObserverDigest) {
        self.entries = self.entries.mapValues { row in
            guard digest.sessionid == nil || digest.sessionid == row.sessionId else { return row }
            return ChatSessionSidebarModel.applying(observerDigest: digest, to: [row], activeAgentId: row.agentId)
                .first ?? row
        }
        self.didChange()
    }

    private func recordFieldChanges(
        _ row: OpenClawChatSessionEntry,
        previous: OpenClawChatSessionEntry?,
        at date: Double)
    {
        let id = Self.identity(row)
        if row.sessionId != previous?.sessionId { self.fieldDates[id] = [:] }
        // A lifecycle timestamp does not acknowledge a label/pin edit. Track only fields that actually changed.
        for field in Field.allCases where previous.map({ !Self.same(field, $0, row) }) ?? true {
            self.fieldDates[id, default: [:]][field] = max(self.fieldDates[id]?[field] ?? 0, date)
        }
    }

    static func same(_ field: Field, _ lhs: OpenClawChatSessionEntry, _ rhs: OpenClawChatSessionEntry) -> Bool {
        var left = OpenClawChatSessionEntry(key: "")
        var right = left
        self.copy(field, from: lhs, to: &left)
        self.copy(field, from: rhs, to: &right)
        return left == right
    }

    static func copy(_ field: Field, from source: OpenClawChatSessionEntry, to row: inout OpenClawChatSessionEntry) {
        switch field {
        case .label:
            row.label = source.label
        case .pinned:
            row.pinned = source.pinned
            row.pinnedAt = source.pinnedAt
        case .archived:
            row.archived = source.archived
            row.archivedAt = source.archivedAt
            row.archivedBy = source.archivedBy
            row.archiveReason = source.archiveReason
        case .snoozed:
            row.snoozedUntil = source.snoozedUntil
            row.snoozedAt = source.snoozedAt
        case .unread:
            row.unread = source.unread
            row.lastReadAt = source.lastReadAt
            row.markedUnreadAt = source.markedUnreadAt
            row.agentStatus = source.agentStatus
        case .category: row.category = source.category
        case .color: row.color = source.color
        }
    }
}
