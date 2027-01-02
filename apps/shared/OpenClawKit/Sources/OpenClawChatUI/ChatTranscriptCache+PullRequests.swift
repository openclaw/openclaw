import Foundation
import GRDB

public struct OpenClawCachedPullRequest: Equatable, Sendable {
    public let url: String
    public let document: Data
    public let avatarData: Data?
    public let updatedAt: Double

    public init(
        url: String,
        document: Data,
        avatarData: Data? = nil,
        updatedAt: Double = Date().timeIntervalSince1970)
    {
        self.url = url
        self.document = document
        self.avatarData = avatarData
        self.updatedAt = updatedAt
    }
}

extension OpenClawClientDatabases {
    func loadCachedPullRequestsIntoMemory() {
        let loaded = (try? self.cacheQueue.read { db -> [PullRequestCacheKey: OpenClawCachedPullRequest] in
            let rows = try Row.fetchAll(
                db,
                sql: """
                SELECT gateway_id, credential_binding, profile_id, url, document_json, avatar_data, updated_at
                FROM cached_pull_requests
                """)
            var entries: [PullRequestCacheKey: OpenClawCachedPullRequest] = [:]
            entries.reserveCapacity(rows.count)
            for row in rows {
                let key = PullRequestCacheKey(
                    gatewayID: row["gateway_id"],
                    credentialBinding: row["credential_binding"],
                    profileID: row["profile_id"],
                    url: row["url"])
                entries[key] = OpenClawCachedPullRequest(
                    url: row["url"],
                    document: row["document_json"],
                    avatarData: row["avatar_data"],
                    updatedAt: row["updated_at"])
            }
            return entries
        }) ?? [:]
        self.cachedPullRequests.withLock { $0 = loaded }
    }
}

extension OpenClawChatSQLiteTranscriptCache {
    public static let maxCachedPullRequests = 64

    public nonisolated func cachedPullRequest(
        url: String,
        credentialBinding: String,
        profileID: String?) -> OpenClawCachedPullRequest?
    {
        guard !credentialBinding.isEmpty else { return nil }
        let key = OpenClawClientDatabases.PullRequestCacheKey(
            gatewayID: self.gatewayID,
            credentialBinding: credentialBinding,
            profileID: profileID ?? "",
            url: url)
        return self.databases.cachedPullRequests.withLock { $0[key] }
    }

    public func storePullRequest(
        _ entry: OpenClawCachedPullRequest,
        credentialBinding: String,
        profileID: String?) async
    {
        guard !self.isRetired, !credentialBinding.isEmpty else { return }
        let gatewayID = self.gatewayID
        let normalizedProfile = profileID ?? ""
        let key = OpenClawClientDatabases.PullRequestCacheKey(
            gatewayID: gatewayID,
            credentialBinding: credentialBinding,
            profileID: normalizedProfile,
            url: entry.url)
        try? await self.databases.cacheQueue.write { db in
            try db.execute(
                sql: """
                INSERT OR REPLACE INTO cached_pull_requests
                (gateway_id, credential_binding, profile_id, url, document_json, avatar_data, updated_at)
                VALUES (?, ?, ?, ?, ?, ?, ?)
                """,
                arguments: [
                    gatewayID,
                    credentialBinding,
                    normalizedProfile,
                    entry.url,
                    entry.document,
                    entry.avatarData,
                    entry.updatedAt,
                ])
            try db.execute(
                sql: """
                DELETE FROM cached_pull_requests
                WHERE rowid IN (
                    SELECT rowid FROM cached_pull_requests
                    WHERE gateway_id = ? AND credential_binding = ? AND profile_id = ?
                    ORDER BY updated_at DESC, url
                    LIMIT -1 OFFSET ?
                )
                """,
                arguments: [gatewayID, credentialBinding, normalizedProfile, Self.maxCachedPullRequests])
            self.databases.cachedPullRequests.withLock { entries in
                entries[key] = entry
                let scoped = entries.filter {
                    $0.key.gatewayID == gatewayID &&
                        $0.key.credentialBinding == credentialBinding &&
                        $0.key.profileID == normalizedProfile
                }
                if scoped.count > Self.maxCachedPullRequests {
                    let sorted = scoped.sorted { left, right in
                        if left.value.updatedAt != right.value.updatedAt {
                            return left.value.updatedAt > right.value.updatedAt
                        }
                        return left.key.url < right.key.url
                    }
                    for overflow in sorted.dropFirst(Self.maxCachedPullRequests) {
                        entries.removeValue(forKey: overflow.key)
                    }
                }
            }
        }
    }

    public func removePullRequest(
        url: String,
        credentialBinding: String,
        profileID: String?) async
    {
        guard !self.isRetired, !credentialBinding.isEmpty else { return }
        let gatewayID = self.gatewayID
        let normalizedProfile = profileID ?? ""
        let key = OpenClawClientDatabases.PullRequestCacheKey(
            gatewayID: gatewayID,
            credentialBinding: credentialBinding,
            profileID: normalizedProfile,
            url: url)
        self.databases.cachedPullRequests.withLock { _ = $0.removeValue(forKey: key) }
        try? await self.databases.cacheQueue.write { db in
            try db.execute(
                sql: """
                DELETE FROM cached_pull_requests
                WHERE gateway_id = ? AND credential_binding = ? AND profile_id = ? AND url = ?
                """,
                arguments: [gatewayID, credentialBinding, normalizedProfile, url])
            self.databases.cachedPullRequests.withLock { _ = $0.removeValue(forKey: key) }
        }
    }
}
