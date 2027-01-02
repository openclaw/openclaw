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
        let roster: SidebarRoster
        do {
            roster = try JSONDecoder().decode(SidebarRoster.self, from: Data(json.utf8))
        } catch {
            sidebarCacheLogger.error("sidebar cache discarded 1 malformed roster")
            try db.execute(
                sql: "DELETE FROM cached_session_rosters WHERE gateway_id = ? AND agent_id = ?",
                arguments: arguments)
            return nil
        }
        guard roster.credentialBinding == credentialBinding,
              profileID == nil || roster.profileID == profileID else { return nil }
        let rows = try Self.readCachedRows(
            OpenClawChatSessionEntry.self,
            in: db,
            select: """
            SELECT rowid, CAST(payload_json AS BLOB) AS payload_json FROM cached_agent_sessions
            WHERE gateway_id = ? AND agent_id = ? ORDER BY position
            """,
            discard: "DELETE FROM cached_agent_sessions WHERE rowid = ?",
            arguments: arguments,
            context: "sidebar session cache")
        return (rows, roster)
    }

    static func sessionCacheProjection(_ session: OpenClawChatSessionEntry) -> OpenClawChatSessionEntry {
        // Sidebar enrichment is live-only. Decoding more Gateway facts must not
        // expand the existing offline payload or replay process-current placement.
        var row = session
        #if os(iOS)
        row.lifecycleRevision = nil
        #endif
        row.lastRunId = nil
        row.backgroundProcessCount = nil
        row.yieldWaitReasons = nil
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
        row.invitedAccess = nil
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
        row.deviceFolder = nil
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
