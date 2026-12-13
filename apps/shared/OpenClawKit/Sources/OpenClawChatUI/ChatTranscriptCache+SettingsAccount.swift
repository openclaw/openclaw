import Foundation
import GRDB

/// Only the display fields for the signed-in user's Settings card, never an authority source.
public struct OpenClawCachedSettingsProfile: Equatable, Sendable {
    public let id: String
    public let name: String
    public let detail: String?
    public let avatarRevision: Int?
    public var avatar: Data?

    public init(id: String, name: String, detail: String?, avatarRevision: Int?, avatar: Data? = nil) {
        self.id = id
        self.name = name
        self.detail = detail
        self.avatarRevision = avatarRevision
        self.avatar = avatar
    }
}

extension OpenClawChatSQLiteTranscriptCache {
    /// Read once per connection change so the first frame does not depend on a network response.
    public nonisolated func settingsProfile(
        binding: String,
        profileID: String?) throws -> OpenClawCachedSettingsProfile?
    {
        try self.databases.cacheQueue.read { db in
            guard let row = try Row.fetchOne(
                db,
                sql: """
                SELECT profile_id, name, detail, avatar_revision, avatar FROM cached_settings_accounts
                WHERE gateway_id = ? AND credential_binding = ? AND (? IS NULL OR profile_id = ?)
                """,
                arguments: [self.gatewayID, binding, profileID, profileID]) else { return nil }
            return OpenClawCachedSettingsProfile(
                id: row["profile_id"],
                name: row["name"],
                detail: row["detail"],
                avatarRevision: row["avatar_revision"],
                avatar: row["avatar"])
        }
    }

    public func storeSettingsProfile(_ profile: OpenClawCachedSettingsProfile?, binding: String) async throws {
        guard !self.isRetired else { return }
        let gatewayID = self.gatewayID
        try await self.databases.cacheQueue.write { db in
            if let profile {
                try db.execute(sql: """
                INSERT OR REPLACE INTO cached_settings_accounts
                (gateway_id, credential_binding, profile_id, name, detail, avatar_revision, avatar)
                VALUES (?, ?, ?, ?, ?, ?, ?)
                """, arguments: [
                    gatewayID,
                    binding,
                    profile.id,
                    profile.name,
                    profile.detail,
                    profile.avatarRevision,
                    profile.avatar,
                ])
            } else {
                try db.execute(sql: "DELETE FROM cached_settings_accounts WHERE gateway_id = ?", arguments: [gatewayID])
            }
        }
    }
}
