import Foundation
import GRDB
import Testing
@testable import OpenClawChatUI

final class ClientSessionRoutingTests: TemporaryDatabaseTestSuite, @unchecked Sendable {
    private let confirmed = OpenClawSelectableAgentRoster.confirmed(
        profileID: "person", credentialBinding: "pairing", ids: ["work"])

    @Test func `release upgrade and rollback never revive a confirmed roster`() throws {
        let stateURL = self.directory.appendingPathComponent(OpenClawClientDatabases.clientStateFilename)
        var release = DatabaseMigrator()
        OpenClawClientDatabases.registerClientStateMigrationsV1ThroughV5(&release)
        OpenClawClientDatabases.registerClientStateMigrationsV6ThroughV8(&release)
        OpenClawClientDatabases.registerWatchMessageJournalMigration(&release)
        OpenClawClientDatabases.registerOutboxQueueModeMigration(&release)
        OpenClawClientDatabases.registerComposerDraftsMigration(&release)
        OpenClawClientDatabases.registerOutboxReplyMigration(&release)

        func writeReleaseRoute() throws {
            let queue = try DatabaseQueue(path: stateURL.path)
            defer { try? queue.close() }
            try release.migrate(queue)
            try queue.write { db in
                try db.execute(sql: """
                INSERT INTO gateway_routing_identity(gateway_id, scope, main_session_key, default_agent_id, updated_at)
                VALUES ('gw-a', 'per-sender', 'main', 'main', 1)
                ON CONFLICT(gateway_id) DO UPDATE SET
                    scope = excluded.scope,
                    main_session_key = excluded.main_session_key,
                    default_agent_id = excluded.default_agent_id,
                    updated_at = excluded.updated_at
                """)
            }
        }

        try writeReleaseRoute()
        let upgraded = try OpenClawClientDatabases(directoryURL: self.directory)
        let legacy = try upgraded.loadSessionRoutingState(gatewayID: "gw-a")
        #expect(legacy.identity?.contract == "per-sender|main|main")
        #expect(legacy.roster == nil)
        try upgraded.saveSessionRoutingState(gatewayID: "gw-a", identity: legacy.identity, roster: self.confirmed)
        #expect(try upgraded.loadSessionRoutingState(gatewayID: "gw-a").roster == self.confirmed)
        try upgraded.close()

        try writeReleaseRoute()
        let reopened = try OpenClawClientDatabases(directoryURL: self.directory)
        defer { try? reopened.close() }
        let rolledBack = try reopened.loadSessionRoutingState(gatewayID: "gw-a")
        #expect(rolledBack.identity == legacy.identity)
        #expect(rolledBack.roster == .retired)
        try reopened.saveSessionRoutingState(gatewayID: "gw-a", identity: legacy.identity, roster: self.confirmed)
        #expect(try reopened.loadSessionRoutingState(gatewayID: "gw-a").roster == self.confirmed)
    }

    @Test func `retirement before discovery creates no route and Forget clears only its owner`() async throws {
        let databases = try OpenClawClientDatabases(directoryURL: self.directory)
        defer { try? databases.close() }
        try databases.saveSessionRoutingState(gatewayID: "gw-a", identity: nil, roster: .retired)
        #expect(databases.loadSessionRoutingIdentity(gatewayID: "gw-a") == nil)
        #expect(try databases.loadSessionRoutingState(gatewayID: "gw-a").roster == .retired)
        try await databases.watchMessages.importLegacy(.init(messages: [], recentMessageIDs: []), nowMs: 1)
        #expect(try await databases.watchMessages.route(gatewayStableID: "gw-a") == nil)
        try databases.saveSessionRoutingState(gatewayID: "gw-a", identity: nil, roster: self.confirmed)
        #expect(try databases.loadSessionRoutingState(gatewayID: "gw-a").roster == .retired)

        let route = try #require(OpenClawChatSessionRoutingIdentity(contract: "per-sender|main|main"))
        try databases.saveSessionRoutingState(gatewayID: "gw-a", identity: route, roster: self.confirmed)
        let watch = try #require(try await databases.watchMessages.route(gatewayStableID: "gw-a"))
        #expect(try databases.loadSessionRoutingState(gatewayID: "gw-a").roster == self.confirmed)
        try databases.saveSessionRoutingState(gatewayID: "gw-a", identity: nil, roster: .retired)
        #expect(databases.loadSessionRoutingIdentity(gatewayID: "gw-a") == route)
        let next = try #require(OpenClawChatSessionRoutingIdentity(contract: "per-sender|custom|other"))
        try databases.saveSessionRoutingState(gatewayID: "gw-a", identity: next, roster: self.confirmed)
        let refreshed = try #require(try await databases.watchMessages.route(gatewayStableID: "gw-a"))
        #expect(refreshed.owner == watch.owner)
        #expect(refreshed.routingIdentity == next)
        try databases.saveSessionRoutingState(gatewayID: "gw-b", identity: route, roster: self.confirmed)
        try databases.removeGatewayData(gatewayID: "gw-a")
        let removed = try databases.loadSessionRoutingState(gatewayID: "gw-a")
        #expect(removed.identity == nil)
        #expect(removed.roster == nil)
        #expect(try databases.loadSessionRoutingState(gatewayID: "gw-b").roster == self.confirmed)
    }

    @Test(arguments: [
        OpenClawSelectableAgentRoster.confirmed(profileID: "person", credentialBinding: "pairing", ids: []),
        .connectionLocal(profileID: nil, credentialBinding: "pairing", homeAgentID: "work"),
        .connectionLocal(profileID: "person", credentialBinding: nil, homeAgentID: nil),
        .connectionLocal(profileID: nil, credentialBinding: nil, homeAgentID: "work"),
    ])
    func `connection-local Home and empty results survive reopen`(_ roster: OpenClawSelectableAgentRoster) throws {
        let databases = try OpenClawClientDatabases(directoryURL: self.directory)
        let route = try #require(OpenClawChatSessionRoutingIdentity(contract: "per-sender|main|main"))
        try databases.saveSessionRoutingState(gatewayID: "gw-a", identity: route, roster: self.confirmed)
        try databases.saveSessionRoutingState(gatewayID: "gw-a", identity: nil, roster: roster)
        try databases.close()
        let reopened = try OpenClawClientDatabases(directoryURL: self.directory)
        defer { try? reopened.close() }
        let state = try reopened.loadSessionRoutingState(gatewayID: "gw-a")
        #expect(state.identity == route)
        #expect(state.roster == roster)
    }

    @Test func `malformed and future rosters fail closed until a fresh authoritative save`() throws {
        let databases = try OpenClawClientDatabases(directoryURL: self.directory)
        defer { try? databases.close() }
        let route = try #require(OpenClawChatSessionRoutingIdentity(contract: "per-sender|main|main"))
        try databases.saveSessionRoutingState(gatewayID: "gw-a", identity: route, roster: self.confirmed)
        for invalid in [
            "{",
            #"{"version":2,"roster":{"confirmed":{"profileID":"person","credentialBinding":"p","ids":["work"]}}}"#,
            #"{"version":1,"roster":{"confirmed":{"profileID":"","credentialBinding":"p","ids":["work"]}}}"#,
        ] {
            try databases.stateQueue.write { db in
                try db.execute(
                    sql: "UPDATE gateway_routing_identity SET selectable_agent_roster_json = ?",
                    arguments: [invalid])
            }
            let state = try databases.loadSessionRoutingState(gatewayID: "gw-a")
            #expect(state.identity == route)
            #expect(state.roster == .retired)
            try databases.saveSessionRoutingState(gatewayID: "gw-a", identity: route, roster: self.confirmed)
            #expect(try databases.loadSessionRoutingState(gatewayID: "gw-a").roster == self.confirmed)
        }
    }

    @Test(arguments: ["ABORT", "IGNORE"])
    func `failed retirement throws and retry preserves the Watch owner`(_ rejection: String) async throws {
        let databases = try OpenClawClientDatabases(directoryURL: self.directory)
        defer { try? databases.close() }
        let route = try #require(OpenClawChatSessionRoutingIdentity(contract: "per-sender|main|main"))
        try databases.saveSessionRoutingState(gatewayID: "gw-a", identity: route, roster: self.confirmed)
        try databases.saveSessionRoutingState(gatewayID: "gw-b", identity: route, roster: self.confirmed)
        try await databases.watchMessages.importLegacy(.init(messages: [], recentMessageIDs: []), nowMs: 1)
        let watch = try #require(try await databases.watchMessages.route(gatewayStableID: "gw-a"))
        let failure = rejection == "ABORT" ? "ABORT, 'rejected'" : "IGNORE"
        try await databases.stateQueue.write { db in
            try db.execute(sql: """
            CREATE TEMP TRIGGER reject_route BEFORE UPDATE ON gateway_routing_identity
            BEGIN SELECT RAISE(\(failure)); END
            """)
        }
        #expect(throws: DatabaseError.self) {
            try databases.saveSessionRoutingState(gatewayID: "gw-a", identity: route, roster: self.confirmed)
        }
        #expect(throws: DatabaseError.self) {
            try databases.saveSessionRoutingState(gatewayID: "gw-a", identity: nil, roster: .retired)
        }
        let unchanged = try databases.loadSessionRoutingState(gatewayID: "gw-a")
        #expect(unchanged.identity == route)
        #expect(unchanged.roster == self.confirmed)

        try await databases.stateQueue.write { db in
            try db.execute(sql: "DROP TRIGGER temp.reject_route")
        }
        try databases.saveSessionRoutingState(gatewayID: "gw-a", identity: nil, roster: .retired)
        let saved = try databases.loadSessionRoutingState(gatewayID: "gw-a")
        #expect(saved.identity == route)
        #expect(saved.roster == .retired)
        #expect(try databases.loadSessionRoutingState(gatewayID: "gw-b").roster == self.confirmed)
        let retired = try #require(try await databases.watchMessages.route(gatewayStableID: "gw-a"))
        #expect(retired.owner == watch.owner)
    }

    @Test(arguments: ["ABORT", "IGNORE"])
    func `roster write failure rolls back the entire route change`(_ rejection: String) throws {
        let databases = try OpenClawClientDatabases(directoryURL: self.directory)
        defer { try? databases.close() }
        let route = try #require(OpenClawChatSessionRoutingIdentity(contract: "per-sender|main|main"))
        let next = try #require(OpenClawChatSessionRoutingIdentity(contract: "per-sender|custom|other"))
        try databases.saveSessionRoutingState(gatewayID: "gw-a", identity: route, roster: self.confirmed)
        let failure = rejection == "ABORT" ? "ABORT, 'roster write failed'" : "IGNORE"
        try databases.stateQueue.write { db in
            try db.execute(sql: """
            CREATE TEMP TRIGGER reject_roster BEFORE UPDATE OF selectable_agent_roster_json ON gateway_routing_identity
            WHEN NEW.selectable_agent_roster_json LIKE '%connectionLocal%'
            BEGIN SELECT RAISE(\(failure)); END
            """)
        }
        #expect(throws: DatabaseError.self) {
            try databases.saveSessionRoutingState(
                gatewayID: "gw-a",
                identity: next,
                roster: .connectionLocal(profileID: nil, credentialBinding: nil, homeAgentID: nil))
        }
        let state = try databases.loadSessionRoutingState(gatewayID: "gw-a")
        #expect(state.identity == route)
        #expect(state.roster == self.confirmed)
    }
}
