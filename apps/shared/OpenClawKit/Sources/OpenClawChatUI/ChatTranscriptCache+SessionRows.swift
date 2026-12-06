import Foundation
import GRDB
import os

private let sidebarCacheLogger = Logger(subsystem: "ai.openclaw", category: "OpenClawChatTranscriptCache")

extension OpenClawChatSQLiteTranscriptCache {
    public struct SidebarRoster: Codable, Sendable {
        public let profileID: String
        public let credentialBinding: String
        public let pinKeys: [String]

        public init(profileID: String, credentialBinding: String, pinKeys: [String]) {
            self.profileID = profileID
            self.credentialBinding = credentialBinding
            self.pinKeys = pinKeys
        }
    }

    public func loadSidebarSessions(
        agentID: String,
        credentialBinding: String,
        profileID: String?) async -> (rows: [OpenClawChatSessionEntry], roster: SidebarRoster)?
    {
        guard !self.isRetired else { return nil }
        let gatewayID = self.gatewayID
        let arguments: StatementArguments = [gatewayID, Self.normalizedAgentID(agentID)]
        do {
            return try await self.databases.cacheQueue.write { db in
                try Self.readSidebarSessions(
                    in: db, arguments: arguments, credentialBinding: credentialBinding, profileID: profileID)
            }
        } catch {
            sidebarCacheLogger.error("sidebar cache read failed: \(error.localizedDescription, privacy: .public)")
            return nil
        }
    }

    static func readSidebarSessions(
        in db: Database, arguments: StatementArguments, credentialBinding: String, profileID: String?) throws
        -> (rows: [OpenClawChatSessionEntry], roster: SidebarRoster)?
    {
        guard let json = try String.fetchOne(
            db,
            sql: """
            SELECT sidebar_json FROM cached_session_rosters
            WHERE gateway_id = ? AND agent_id = ? AND sidebar_json IS NOT NULL
            """,
            arguments: arguments) else { return nil }
        do {
            let decoder = JSONDecoder()
            let roster = try decoder.decode(SidebarRoster.self, from: Data(json.utf8))
            guard roster.credentialBinding == credentialBinding,
                  profileID == nil || roster.profileID == profileID else { return nil }
            let rows = try String.fetchAll(
                db,
                sql: """
                SELECT payload_json FROM cached_agent_sessions
                WHERE gateway_id = ? AND agent_id = ? ORDER BY position
                """,
                arguments: arguments)
            return try (
                rows.map { try decoder.decode(OpenClawChatSessionEntry.self, from: Data($0.utf8)) },
                roster)
        } catch {
            sidebarCacheLogger
                .error("sidebar cache decode failed: \(error.localizedDescription, privacy: .public)")
            try db.execute(
                sql: "DELETE FROM cached_session_rosters WHERE gateway_id = ? AND agent_id = ?",
                arguments: arguments)
            return nil
        }
    }

    static func sessionCacheProjection(_ session: OpenClawChatSessionEntry) -> OpenClawChatSessionEntry {
        // Sidebar enrichment is live-only. Decoding more Gateway facts must not
        // expand the existing offline payload or replay process-current placement.
        var row = session
        row.lastMessagePreview = nil
        row.icon = nil
        row.channel = nil
        row.channelAvatarUrl = nil
        row.owner = nil
        row.participants = nil
        row.expandedParticipants = nil
        row.participantCount = nil
        row.visibility = nil
        row.sharingRole = nil
        row.hiddenFromInvolvingMe = nil
        row.incognito = nil
        row.archivedBy = nil
        row.archiveReason = nil
        row.projectId = nil
        row.workspaceDir = nil
        row.spawnedWorkspaceDir = nil
        row.spawnedCwd = nil
        row.repositoryWorkspaceId = nil
        row.repository = nil
        row.execNode = nil
        row.execCwd = nil
        row.forkedFromParent = nil
        row.parentSessionId = nil
        row.controlOwnerSessionKey = nil
        row.forkSource = nil
        row.previousSessionId = nil
        row.spawnDepth = nil
        row.subagentRole = nil
        row.subagentControlScope = nil
        row.placement = nil
        row.placementMove = nil
        row.createdActor = row.createdActor.map {
            .init(type: $0.type, id: nil, label: nil, avatarUrl: nil, identity: nil)
        }
        return row
    }
}
