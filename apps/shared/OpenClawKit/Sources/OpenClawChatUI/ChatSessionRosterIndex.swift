import Foundation

/// An index into the conversation roster, not a second copy of its rows.
struct ChatSessionRosterIndex {
    struct Source: Equatable {
        let sidebarRevision: Int?
        let sidebarAgentID: String?
        let routingContract: String?
    }

    private enum Owner: Hashable {
        case any
        case anyAgent
        case scoped(ChatSessionNavigation.AliasOwner)
    }

    private struct Lookup: Hashable {
        let key: String
        let owner: Owner
        var unwrapped = false
    }

    let source: Source
    private let routing: OpenClawChatSessionRoutingContract.Components?
    private(set) var exact: [String: Int] = [:]
    private var aliases: [Lookup: Int] = [:]

    init(rows: [OpenClawChatSessionEntry], source: Source) {
        self.source = source
        self.routing = OpenClawChatSessionRoutingContract.parse(source.routingContract)
        self.exact.reserveCapacity(rows.count)
        for (position, row) in rows.enumerated() where self.exact[row.key] == nil {
            self.exact[row.key] = position
            let key = ChatSessionNavigation.normalizedKey(row.key, agentID: row.agentId, routing: self.routing)
            self.record(position, at: Lookup(key: key, owner: .any))
            guard let owner = ChatSessionNavigation.aliasOwner(key: key, agentID: row.agentId) else { continue }
            self.record(position, at: Lookup(key: key, owner: .scoped(owner)))
            if owner != .unowned { self.record(position, at: Lookup(key: key, owner: .anyAgent)) }
            if let alias = ChatSessionNavigation.unwrappedAlias(key), alias != "global" {
                self.record(position, at: Lookup(key: alias, owner: .scoped(owner), unwrapped: true))
            }
        }
    }

    private mutating func record(_ position: Int, at lookup: Lookup) {
        if self.aliases[lookup] == nil { self.aliases[lookup] = position }
    }

    func aliasIndex(for key: String, mainSessionKey: String, agentID: String?) -> Int? {
        let key = ChatSessionNavigation.normalizedKey(key, agentID: agentID, routing: self.routing)
        let keyAgent = OpenClawChatSessionKey.agentID(from: key)
        let agent = keyAgent ?? ChatPayloadDecoding.trimmedNonEmptyString(agentID)?.lowercased()
        var first = Int.max
        func consider(_ key: String, owner: Owner, unwrapped: Bool = false) {
            if let index = self.aliases[Lookup(key: key, owner: owner, unwrapped: unwrapped)] {
                first = min(first, index)
            }
        }
        func considerScoped(_ key: String, unwrapped: Bool = false, allowUnknownAgent: Bool = false) {
            if let agent {
                consider(key, owner: .scoped(.agent(agent)), unwrapped: unwrapped)
                consider(key, owner: .scoped(.unowned), unwrapped: unwrapped)
            } else if allowUnknownAgent {
                consider(key, owner: .anyAgent)
            }
        }

        // Normalized equality, main aliases, and one wrapper can all match.
        // The exact lookup is separate; otherwise the earliest roster row wins.
        if keyAgent != nil || (key != "global" && agent == nil) {
            consider(key, owner: .any)
        } else {
            considerScoped(key)
        }
        let main = OpenClawChatSessionKey.comparisonKey(mainSessionKey)
        if key == "main" {
            if main != "main" { considerScoped(main, allowUnknownAgent: true) }
            if main != "agent:main:main" { considerScoped("agent:main:main", allowUnknownAgent: true) }
        } else if key == main || key == "agent:main:main" {
            considerScoped("main", allowUnknownAgent: true)
        }
        if key != "global" {
            considerScoped(key, unwrapped: true)
            if let alias = ChatSessionNavigation.unwrappedAlias(key), alias != "global" {
                considerScoped(alias)
            }
        }
        return first == Int.max ? nil : first
    }
}

struct ObservedChatNames<Query: Hashable> {
    private var names: [Query: String?] = [:]
    private var overflowed = false

    mutating func record(_ name: String?, for query: Query) {
        if self.names.count < 64 || self.names[query] != nil {
            self.names.updateValue(name, forKey: query)
        } else {
            self.overflowed = true
        }
    }

    mutating func invalidateIfChanged(resolve: (Query) -> String?) -> Bool {
        let changed = self.overflowed || self.names.contains { query, cached in
            resolve(query) != cached
        }
        guard changed else { return false }
        self.names.removeAll(keepingCapacity: true)
        self.overflowed = false
        return true
    }
}

extension OpenClawChatViewModel {
    func indexedSessionRoster(
        observesRows: Bool = true) -> (rows: [OpenClawChatSessionEntry], index: ChatSessionRosterIndex)
    {
        let sidebar = self.sidebarData
        let agent = sidebar == nil ? nil : self.currentSessionSnapshot().deliveryAgentID
        let source = ChatSessionRosterIndex.Source(
            sidebarRevision: sidebar?.projectionRevision,
            sidebarAgentID: agent,
            routingContract: self.agentCatalog?.sessionRoutingContract ?? self.sessionRoutingContract)
        // Read the owner even on hits so SwiftUI keeps observing roster changes.
        let rows = sidebar?.conversationRows(agentID: agent) ??
            (observesRows ? self.legacySessions : self.unobservedLegacySessions)
        if let index = self.sessionRosterIndex, index.source == source { return (rows, index) }
        let index = ChatSessionRosterIndex(rows: rows, source: source)
        self.sessionRosterIndex = index
        return (rows, index)
    }

    func updateLegacySessions(_ update: () -> Void) {
        let openRow = self.currentSessionEntry()
        update()
        if self.currentSessionEntry() != openRow { self.openSessionRowRevision &+= 1 }
        let namesChanged = self.observedLegacyAddressedNames.invalidateIfChanged { key in
            ChatSessionSidebarModel.addressedChatName(for: key, in: self.unobservedLegacySessions)
        }
        if namesChanged { self.sessionDisplayNamesRevision &+= 1 }
    }

    func aliasIndex(for key: String, in index: ChatSessionRosterIndex) -> Int? {
        index.aliasIndex(
            for: key,
            mainSessionKey: self.resolvedMainSessionKey,
            agentID: self.explicitSessionAgentID ?? self.activeAgentId)
    }
}
