import Foundation
import GRDB
import os

public final class OpenClawChatLiveHomeRoster: Sendable, Equatable {
    fileprivate let gatewayID: String
    fileprivate let route: OpenClawChatSessionRoutingIdentity
    fileprivate let roster: OpenClawSelectableAgentRoster
    fileprivate let generation = OSAllocatedUnfairLock(initialState: 0)

    public init(gatewayID: String, route: OpenClawChatSessionRoutingIdentity, roster: OpenClawSelectableAgentRoster) {
        self.gatewayID = gatewayID
        self.route = route
        self.roster = roster
    }

    public func invalidateRetries() {
        self.generation.withLock { $0 &+= 1 }
    }

    public static func == (lhs: OpenClawChatLiveHomeRoster, rhs: OpenClawChatLiveHomeRoster) -> Bool {
        lhs === rhs
    }
}

public struct OpenClawChatRetryAuthorization: Equatable, Sendable {
    public static let standard = Self()
    private let liveRoster: OpenClawChatLiveHomeRoster?
    private let agentID: String?
    private let generation: Int

    private init() {
        self.liveRoster = nil
        self.agentID = nil
        self.generation = 0
    }

    public init(liveRoster: OpenClawChatLiveHomeRoster, agentID: String) {
        self.liveRoster = liveRoster
        self.agentID = agentID
        self.generation = liveRoster.generation.withLock { $0 }
    }

    func permitsHomeRetry(
        gatewayID: String,
        route: OpenClawChatSessionRoutingIdentity,
        agentID: String,
        roster: OpenClawSelectableAgentRoster?,
        after previous: OpenClawSelectableAgentRoster?) -> Bool
    {
        if let liveRoster {
            guard self.agentID == agentID, liveRoster.gatewayID.utf8.elementsEqual(gatewayID.utf8),
                  liveRoster.route == route, case .connectionLocal(_, _, .some) = liveRoster.roster,
                  liveRoster.roster == roster, roster == previous else { return false }
            return liveRoster.generation.withLock { $0 == self.generation }
        }
        guard let roster else { return previous == nil }
        return roster.permitsHomeRetry(agentID: agentID, after: previous)
    }
}

public enum OpenClawSelectableAgentRoster: Equatable, Sendable, Codable {
    case confirmed(profileID: String, credentialBinding: String, ids: [String])
    case connectionLocal(profileID: String?, credentialBinding: String?, homeAgentID: String?)
    case retired

    func permitsHomeRetry(agentID: String, after previous: Self?) -> Bool {
        switch (self, previous) {
        case let (.confirmed(profile, binding, ids), .confirmed(oldProfile, oldBinding, oldIDs)):
            profile == oldProfile && binding == oldBinding && ids.contains(agentID) && oldIDs.contains(agentID)
        case let (.connectionLocal(_, _, home), _):
            home == agentID && previous == self
        default:
            false
        }
    }

    fileprivate var isValid: Bool {
        func valid(_ value: String) -> Bool {
            !value.isEmpty && value == value.trimmingCharacters(in: .whitespacesAndNewlines)
        }
        switch self {
        case let .confirmed(profileID, binding, ids):
            return valid(profileID) && valid(binding) && ids.allSatisfy(valid)
        case let .connectionLocal(profileID, binding, homeAgentID):
            return [profileID, binding, homeAgentID].compactMap(\.self).allSatisfy(valid)
        case .retired:
            return true
        }
    }
}

private struct StoredSelectableAgentRoster: Codable {
    let version: Int
    let roster: OpenClawSelectableAgentRoster
}

extension OpenClawClientDatabases {
    static func registerSelectableAgentRosterMigration(_ migrator: inout DatabaseMigrator) {
        migrator.registerMigration("client-state-selectable-agent-roster-v15") { db in
            try db.execute(sql: """
            ALTER TABLE gateway_routing_identity ADD COLUMN selectable_agent_roster_json TEXT;
            CREATE TRIGGER retire_roster_on_route_write
            AFTER UPDATE OF scope, main_session_key, default_agent_id ON gateway_routing_identity
            WHEN OLD.selectable_agent_roster_json IS NOT NULL
            BEGIN
                UPDATE gateway_routing_identity
                SET selectable_agent_roster_json = '{"version":1,"roster":{"retired":{}}}'
                WHERE gateway_id = NEW.gateway_id;
            END;
            """)
        }
    }

    public func loadSessionRoutingState(
        gatewayID: String) throws -> (
        identity: OpenClawChatSessionRoutingIdentity?,
        roster: OpenClawSelectableAgentRoster?)
    {
        try self.stateQueue.read { db in
            try Self.readSessionRoutingState(gatewayID: gatewayID, in: db)
        }
    }

    static func readSessionRoutingState(
        gatewayID: String,
        in db: Database) throws -> (
        identity: OpenClawChatSessionRoutingIdentity?,
        roster: OpenClawSelectableAgentRoster?)
    {
        guard let row = try Row.fetchOne(
            db,
            sql: """
            SELECT scope, main_session_key, default_agent_id, selectable_agent_roster_json
            FROM gateway_routing_identity WHERE gateway_id = ?
            """,
            arguments: [gatewayID])
        else { return (nil, nil) }
        guard let identity = try OpenClawChatSessionRoutingIdentity(
            scope: row.decode(forColumn: "scope"),
            mainSessionKey: row.decode(forColumn: "main_session_key"),
            defaultAgentID: row.decode(forColumn: "default_agent_id"))
        else { return (nil, .retired) }
        let payload: DatabaseValue = row["selectable_agent_roster_json"]
        if payload.isNull { return (identity, nil) }
        guard case let .string(json) = payload.storage,
              let stored = try? JSONDecoder().decode(StoredSelectableAgentRoster.self, from: Data(json.utf8)),
              stored.version == 1, stored.roster.isValid
        else { return (identity, .retired) }
        return (identity, stored.roster)
    }

    public func saveSessionRoutingState(
        gatewayID: String,
        identity: OpenClawChatSessionRoutingIdentity?,
        roster: OpenClawSelectableAgentRoster) throws
    {
        guard roster.isValid else { throw DatabaseError(message: "Invalid selectable agent roster") }
        let payload = try JSONEncoder().encode(StoredSelectableAgentRoster(version: 1, roster: roster))
        guard let json = String(data: payload, encoding: .utf8) else {
            throw DatabaseError(message: "Invalid selectable agent payload")
        }
        try self.stateQueue.write { db in
            if let identity {
                try Self.upsertRoutingIdentity(identity, gatewayID: gatewayID, in: db)
            }
            do {
                try db.execute(sql: """
                INSERT INTO gateway_routing_identity(
                    gateway_id, scope, main_session_key, default_agent_id, updated_at, selectable_agent_roster_json
                ) VALUES (?, '', '', '', ?, ?)
                ON CONFLICT(gateway_id) DO UPDATE SET
                    selectable_agent_roster_json = excluded.selectable_agent_roster_json
                """, arguments: [gatewayID, Date().timeIntervalSince1970, json])
                if db.changesCount == 1 { return }
            } catch let error as DatabaseError where error.resultCode == .SQLITE_CONSTRAINT {
                guard identity == nil, roster == .retired else { throw error }
            }
            guard identity == nil, roster == .retired else { throw DatabaseError(message: "Roster write ignored") }
            try db.execute(sql: """
            INSERT OR REPLACE INTO gateway_routing_identity(
                rowid, gateway_id, scope, main_session_key, default_agent_id, updated_at,
                watch_route_generation, selectable_agent_roster_json
            )
            SELECT rowid, gateway_id, scope, main_session_key, default_agent_id, updated_at,
                   watch_route_generation, ?
            FROM gateway_routing_identity WHERE gateway_id = ?
            """, arguments: [json, gatewayID])
            guard db.changesCount == 1 else { throw DatabaseError(message: "Roster retirement rejected") }
        }
    }

    static func upsertRoutingIdentity(
        _ identity: OpenClawChatSessionRoutingIdentity,
        gatewayID: String,
        in db: Database) throws
    {
        try db.execute(
            sql: """
            INSERT INTO gateway_routing_identity(
                gateway_id, scope, main_session_key, default_agent_id, updated_at
            ) VALUES (?, ?, ?, ?, ?)
            ON CONFLICT(gateway_id) DO UPDATE SET
                scope = excluded.scope,
                main_session_key = excluded.main_session_key,
                default_agent_id = excluded.default_agent_id,
                updated_at = excluded.updated_at
            """,
            arguments: [
                gatewayID,
                identity.scope,
                identity.mainSessionKey,
                identity.defaultAgentID,
                Date().timeIntervalSince1970,
            ])
        guard db.changesCount == 1 else { throw DatabaseError(message: "Route write ignored") }
    }
}
