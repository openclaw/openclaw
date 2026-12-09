import Foundation
import GRDB

public enum OpenClawChatImageVariant: Int, Sendable {
    case thumbnail, intermediate, original
}

public enum OpenClawChatImageUpdate: Sendable {
    case image(OpenClawChatMediaData, replacing: Bool = false), removed, unavailable
}

public protocol OpenClawChatImageTransport: Sendable {
    func displayImage(
        sessionKey: String,
        artifactID: String,
        variant: OpenClawChatImageVariant,
        receive: @escaping @MainActor @Sendable (OpenClawChatImageUpdate) async -> Void) async
}

public struct OpenClawChatImageKey: Sendable {
    public let gatewayID: String
    let scope: String
    let artifactID: String
    let variant: OpenClawChatImageVariant

    public init(
        gatewayID: String,
        credentialBinding: String,
        sessionKey: String,
        agentID: String?,
        artifactID: String,
        variant: OpenClawChatImageVariant)
    {
        self.gatewayID = gatewayID
        self.scope = [credentialBinding, sessionKey, agentID ?? ""].map { "\($0.utf8.count):\($0)" }.joined()
        self.artifactID = artifactID
        self.variant = variant
    }

    var arguments: StatementArguments {
        [self.gatewayID, self.scope, self.artifactID, self.variant.rawValue]
    }
}

final class ChatImageMemoryEntry {
    let image: OpenClawChatMediaData

    init(_ image: OpenClawChatMediaData) {
        self.image = image
    }
}

extension OpenClawClientDatabases {
    static let imageByteLimit = 128 * 1024 * 1024
    private static let imageKeyPredicate = "gateway_id = ? AND scope = ? AND artifact_id = ? AND variant = ?"

    public func cachedImage(_ key: OpenClawChatImageKey) async throws -> OpenClawChatMediaData? {
        try await self.cacheQueue.write { db in
            let predicate = Self.imageKeyPredicate
            guard let id = try Int64.fetchOne(
                db,
                sql: "SELECT id FROM cached_images WHERE " + predicate,
                arguments: key.arguments) else { return nil }
            try db.execute(
                sql: """
                UPDATE cached_images SET last_used = (SELECT COALESCE(MAX(last_used), 0) + 1 FROM cached_images)
                WHERE id = ?
                """,
                arguments: [id])
            if let hit = self.imageMemory.object(forKey: NSNumber(value: id)) { return hit.image }
            guard let row = try Row.fetchOne(
                db,
                sql: "SELECT bytes, mime, etag FROM cached_images WHERE id = ?",
                arguments: [id]) else { return nil }
            let image = OpenClawChatMediaData(data: row["bytes"], mimeType: row["mime"], etag: row["etag"])
            self.imageMemory.setObject(
                ChatImageMemoryEntry(image),
                forKey: NSNumber(value: id),
                cost: image.data.count)
            return image
        }
    }

    public func storeImage(
        _ image: OpenClawChatMediaData,
        for key: OpenClawChatImageKey,
        replacing: Bool = false) async throws
    {
        try await self.storeImage(image, for: key, byteLimit: Self.imageByteLimit, replacing: replacing)
    }

    func storeImage(
        _ image: OpenClawChatMediaData,
        for key: OpenClawChatImageKey,
        byteLimit: Int,
        replacing: Bool = false) async throws
    {
        try await self.cacheQueue.write { db in
            if replacing {
                try self.deleteImageVariants(key, in: db)
            } else {
                try db.execute(
                    sql: "DELETE FROM cached_images WHERE " + Self.imageKeyPredicate,
                    arguments: key.arguments)
            }
            guard image.data.count <= byteLimit, !image.data.isEmpty else { return }
            var total = try Int.fetchOne(db, sql: "SELECT COALESCE(SUM(length(bytes)), 0) FROM cached_images") ?? 0
            if total > byteLimit - image.data.count {
                let rows = try Row.fetchAll(
                    db,
                    sql: "SELECT id, length(bytes) AS size FROM cached_images ORDER BY last_used")
                for row in rows where total > byteLimit - image.data.count {
                    let id: Int64 = row["id"]
                    try db.execute(sql: "DELETE FROM cached_images WHERE id = ?", arguments: [id])
                    total -= row["size"] as Int
                    self.imageMemory.removeObject(forKey: NSNumber(value: id))
                }
            }
            try db.execute(sql: """
            INSERT INTO cached_images(gateway_id, scope, artifact_id, variant, bytes, mime, etag, last_used)
            SELECT ?, ?, ?, ?, ?, ?, ?, COALESCE(MAX(last_used), 0) + 1 FROM cached_images
            """, arguments: key.arguments + [image.data, image.mimeType, image.etag])
        }
    }

    public func removeImages(for key: OpenClawChatImageKey) async throws {
        try await self.cacheQueue.write { db in try self.deleteImageVariants(key, in: db) }
    }

    private func deleteImageVariants(_ key: OpenClawChatImageKey, in db: Database) throws {
        try db.execute(
            sql: "DELETE FROM cached_images WHERE gateway_id = ? AND scope = ? AND artifact_id = ?",
            arguments: [key.gatewayID, key.scope, key.artifactID])
        self.imageMemory.removeAllObjects()
    }
}
