import Foundation
import GRDB

extension OpenClawChatSessionSettingsPatch {
    private struct NewChatSettings: Codable {
        var project: ChatProjectDestination?
        var model: String?
        var thinkingLevel: String?
        var fastMode: OpenClawChatFastMode?
        var verboseLevel: String?
        var permissionMode: OpenClawChatPermissionMode?
        var toolOverrides: OpenClawChatSessionToolOverrides?
    }

    func newChatSettingsJSON() throws -> String? {
        let settings = NewChatSettings(
            project: self.project,
            model: self.model.flatMap(\.self),
            thinkingLevel: self.thinkingLevel.flatMap(\.self),
            fastMode: self.fastMode.flatMap(\.self),
            verboseLevel: self.verboseLevel.flatMap(\.self),
            permissionMode: self.permissionMode.flatMap(\.self),
            toolOverrides: self.toolOverrides.flatMap(\.self))
        return try String(bytes: JSONEncoder().encode(settings), encoding: .utf8)
    }

    init(newChatSettingsJSON json: String) throws {
        let settings = try JSONDecoder().decode(NewChatSettings.self, from: Data(json.utf8))
        self.init(
            model: settings.model.map(Optional.some),
            thinkingLevel: settings.thinkingLevel.map(Optional.some),
            fastMode: settings.fastMode.map(Optional.some),
            verboseLevel: settings.verboseLevel.map(Optional.some),
            permissionMode: settings.permissionMode.map(Optional.some),
            toolOverrides: settings.toolOverrides.map(Optional.some))
        self.project = settings.project
    }
}

/// A chat that exists only in the send queue, with the message that starts it.
public struct OpenClawChatPendingChat: Equatable, Sendable {
    public let commandID: String
    public let session: OpenClawChatSessionEntry
}

extension OpenClawChatSQLiteTranscriptCache {
    public func pendingChats(agentID: String?) async -> [OpenClawChatPendingChat] {
        guard !self.isRetired else { return [] }
        let gatewayID = self.gatewayID
        do {
            return try await self.databases.stateQueue.read { db in
                try Row.fetchAll(
                    db,
                    sql: """
                    SELECT client_uuid, session_key, agent_id, text, new_chat_settings_json,
                        MIN(created_at) AS created_at,
                        (SELECT file_name FROM outbox_attachments a WHERE a.gateway_id = c.gateway_id
                            AND a.command_id = c.client_uuid ORDER BY position LIMIT 1) AS attachment_name
                    FROM outbox_commands c
                    WHERE gateway_id = ? AND new_chat_settings_json IS NOT NULL
                    GROUP BY session_key, agent_id
                    ORDER BY created_at DESC
                    """,
                    arguments: [gatewayID]).compactMap { row -> OpenClawChatPendingChat? in
                    let key: String = row["session_key"]
                    let owner: String = row["agent_id"]
                    guard ChatSessionSidebarModel.isSessionInActiveAgentScope(
                        key: key, agentID: owner, activeAgentID: agentID) else { return nil }
                    let createdAt: Double = row["created_at"]
                    var entry = try OpenClawChatViewModel.NewChatDraft(
                        key: key,
                        agentID: owner,
                        settings: .init(newChatSettingsJSON: row["new_chat_settings_json"]),
                        title: OpenClawChatViewModel.NewChatDraft.title(
                            text: row["text"], attachmentName: row["attachment_name"])).entry
                    entry.updatedAt = createdAt * 1000
                    return OpenClawChatPendingChat(commandID: row["client_uuid"], session: entry)
                }
            }
        } catch {
            return []
        }
    }
}
