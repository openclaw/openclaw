import CoreGraphics
import Foundation
import GRDB
import OpenClawKit

public enum OpenClawChatImageVariant: Int, Sendable {
    case thumbnail, intermediate, original
}

public enum OpenClawChatImageUpdate: Sendable {
    case image(CGImage, replacing: Bool = false), removed, unavailable

    @concurrent
    public static func decoded(
        _ media: OpenClawChatMediaData,
        for variant: OpenClawChatImageVariant,
        replacing: Bool = false) async -> Self
    {
        let maxPixelSize = switch variant {
        case .thumbnail: 480
        case .intermediate: ChatMediaImageDecoder.maximumThumbnailPixels
        case .original: ChatImageViewerItem.maximumPixelSize
        }
        guard !Task.isCancelled,
              let pixels = ChatMediaImageDecoder.decodePixels(media.data, maxPixelSize: maxPixelSize)
        else { return .unavailable }
        return .image(pixels, replacing: replacing)
    }
}

@MainActor
public final class OpenClawChatImageVisit {
    @TaskLocal public static var current: OpenClawChatImageVisit?
    private var work: Task<Void, Never>?
    private var validation: (gateway: ObjectIdentifier, route: GatewayNodeSessionRoute, key: OpenClawChatMediaCacheKey)?

    func display(_ load: @MainActor () async -> Void) async {
        await Self.$current.withValue(self) { await load() }
    }

    public func revalidate(
        on gateway: GatewayNodeSession,
        route: GatewayNodeSessionRoute,
        key: OpenClawChatMediaCacheKey,
        load: @escaping @Sendable () async -> Bool) async
    {
        while let work {
            await work.value
        }
        guard !Task.isCancelled else { return }
        let owner = ObjectIdentifier(gateway)
        if let validation, validation.gateway == owner, validation.route == route, validation.key == key { return }
        let work = Task { @MainActor in
            if await load(), !Task.isCancelled { self.validation = (owner, route, key) }
            self.work = nil
        }
        self.work = work
        await work.value
    }

    func cancel() {
        self.work?.cancel()
    }
}

public struct OpenClawChatImageScope: Sendable {
    let memory: OpenClawChatImageMemory
    let key: @Sendable (String) -> OpenClawChatMediaCacheKey

    public init(memory: OpenClawChatImageMemory, key: @escaping @Sendable (String) -> OpenClawChatMediaCacheKey) {
        self.memory = memory
        self.key = key
    }
}

public protocol OpenClawChatImageTransport: Sendable {
    @MainActor func imageScope(sessionKey: String) -> OpenClawChatImageScope?

    func displayImage(
        sessionKey: String,
        artifactID: String,
        variant: OpenClawChatImageVariant,
        receive: @escaping @MainActor @Sendable (OpenClawChatImageUpdate) async -> Void) async
}

extension OpenClawChatImageTransport {
    public func imageScope(sessionKey _: String) -> OpenClawChatImageScope? {
        nil
    }
}

public struct OpenClawChatMediaCacheKey: Sendable, Equatable {
    public let gatewayID: String
    let scope: String
    let artifactID: String
    let representation: Int

    public init(
        gatewayID: String,
        credentialBinding: String,
        sessionKey: String,
        agentID: String?,
        artifactID: String,
        variant: OpenClawChatImageVariant)
    {
        self.gatewayID = gatewayID
        self.scope = Self.scope(binding: credentialBinding, session: sessionKey, agent: agentID)
        self.artifactID = artifactID
        self.representation = variant.rawValue
    }

    public init(
        gatewayID: String,
        credentialBinding: String,
        sessionKey: String,
        agentID: String?,
        artifactID: String,
        kind: OpenClawChatMediaKind,
        playback: OpenClawChatPlaybackMode?)
    {
        self.gatewayID = gatewayID
        self.scope = Self.scope(binding: credentialBinding, session: sessionKey, agent: agentID)
        self.artifactID = artifactID
        self.representation = switch (kind, playback) {
        case (.audio, .transcode): 3
        case (.video, .transcode): 4
        default: OpenClawChatImageVariant.original.rawValue
        }
    }

    private static func scope(binding: String, session: String, agent: String?) -> String {
        [binding, session, agent ?? ""].map { "\($0.utf8.count):\($0)" }.joined()
    }

    var arguments: StatementArguments {
        [self.gatewayID, self.scope, self.artifactID, self.representation]
    }
}

final class ChatImageMemoryEntry {
    let image: OpenClawChatMediaData

    init(_ image: OpenClawChatMediaData) {
        self.image = image
    }
}

public final class OpenClawChatMediaCache: @unchecked Sendable {
    private let directoryURL: URL
    private let lock = NSLock()
    private var queue: DatabaseQueue?
    private var pixels = OpenClawChatImageMemory()

    public var decodedImages: OpenClawChatImageMemory {
        self.lock.withLock { self.pixels }
    }

    private let imageMemory: NSCache<NSNumber, ChatImageMemoryEntry> = {
        let cache = NSCache<NSNumber, ChatImageMemoryEntry>()
        cache.totalCostLimit = 16 * 1024 * 1024
        return cache
    }()

    public init(directoryURL: URL) {
        self.directoryURL = directoryURL
    }

    private func database() throws -> DatabaseQueue {
        try self.lock.withLock {
            if let queue { return queue }
            try FileManager.default.createDirectory(at: self.directoryURL, withIntermediateDirectories: true)
            let url = self.directoryURL.appendingPathComponent("media-cache.sqlite")
            let queue = try DatabaseQueue(path: url.path)
            try queue.writeWithoutTransaction { db in
                try db.execute(sql: "PRAGMA secure_delete = ON; PRAGMA auto_vacuum = FULL")
                try db.execute(sql: """
                CREATE TABLE IF NOT EXISTS cached_media(
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    gateway_id TEXT NOT NULL, scope TEXT NOT NULL, artifact_id TEXT NOT NULL, variant INTEGER NOT NULL,
                    bytes BLOB NOT NULL, mime TEXT NOT NULL, etag TEXT, last_used INTEGER NOT NULL,
                    UNIQUE(gateway_id, scope, artifact_id, variant)
                );
                CREATE INDEX IF NOT EXISTS cached_media_recency ON cached_media(last_used);
                """)
            }
            self.queue = queue
            return queue
        }
    }

    func close() throws {
        try self.lock.withLock {
            try self.queue?.close()
            self.queue = nil
            self.pixels = OpenClawChatImageMemory()
            self.imageMemory.removeAllObjects()
        }
    }

    func remove(gatewayID: String) throws {
        try self.database().write { db in
            try db.execute(sql: "DELETE FROM cached_media WHERE gateway_id = ?", arguments: [gatewayID])
            self.imageMemory.removeAllObjects()
        }
        self.lock.withLock { self.pixels = OpenClawChatImageMemory() }
    }

    public func byteCount() async throws -> Int64 {
        try await self.database().read { db in
            try Int64.fetchOne(db, sql: "SELECT COALESCE(SUM(length(bytes)), 0) FROM cached_media") ?? 0
        }
    }

    public func clear() async throws -> Int64 {
        try await self.database().write { db in
            try db.execute(sql: "DELETE FROM cached_media")
            self.imageMemory.removeAllObjects()
        }
        await self.decodedImages.clear()
        return 0
    }

    static let imageByteLimit = 128 * 1024 * 1024
    private static let imageKeyPredicate = "gateway_id = ? AND scope = ? AND artifact_id = ? AND variant = ?"

    public func cachedMedia(_ key: OpenClawChatMediaCacheKey) async throws -> OpenClawChatMediaData? {
        try await self.database().write { db in
            let predicate = Self.imageKeyPredicate
            guard let id = try Int64.fetchOne(
                db,
                sql: "SELECT id FROM cached_media WHERE " + predicate,
                arguments: key.arguments) else { return nil }
            try db.execute(
                sql: """
                UPDATE cached_media SET last_used = (SELECT COALESCE(MAX(last_used), 0) + 1 FROM cached_media)
                WHERE id = ?
                """,
                arguments: [id])
            if let hit = self.imageMemory.object(forKey: NSNumber(value: id)) { return hit.image }
            guard let row = try Row.fetchOne(
                db,
                sql: "SELECT bytes, mime, etag FROM cached_media WHERE id = ?",
                arguments: [id]) else { return nil }
            let image = OpenClawChatMediaData(data: row["bytes"], mimeType: row["mime"], etag: row["etag"])
            self.imageMemory.setObject(
                ChatImageMemoryEntry(image),
                forKey: NSNumber(value: id),
                cost: image.data.count)
            return image
        }
    }

    public func storeMedia(
        _ image: OpenClawChatMediaData,
        for key: OpenClawChatMediaCacheKey,
        replacing: Bool = false) async throws
    {
        try await self.storeMedia(image, for: key, byteLimit: Self.imageByteLimit, replacing: replacing)
    }

    func storeMedia(
        _ image: OpenClawChatMediaData,
        for key: OpenClawChatMediaCacheKey,
        byteLimit: Int,
        replacing: Bool = false) async throws
    {
        try await self.database().write { db in
            if replacing {
                try self.deleteImageVariants(key, in: db)
            } else {
                try db.execute(
                    sql: "DELETE FROM cached_media WHERE " + Self.imageKeyPredicate,
                    arguments: key.arguments)
            }
            guard image.data.count <= byteLimit, !image.data.isEmpty else { return }
            var total = try Int.fetchOne(db, sql: "SELECT COALESCE(SUM(length(bytes)), 0) FROM cached_media") ?? 0
            if total > byteLimit - image.data.count {
                let rows = try Row.fetchAll(
                    db,
                    sql: "SELECT id, length(bytes) AS size FROM cached_media ORDER BY last_used")
                for row in rows where total > byteLimit - image.data.count {
                    let id: Int64 = row["id"]
                    try db.execute(sql: "DELETE FROM cached_media WHERE id = ?", arguments: [id])
                    total -= row["size"] as Int
                    self.imageMemory.removeObject(forKey: NSNumber(value: id))
                }
            }
            try db.execute(sql: """
            INSERT INTO cached_media(gateway_id, scope, artifact_id, variant, bytes, mime, etag, last_used)
            VALUES(?, ?, ?, ?, ?, ?, ?, (SELECT COALESCE(MAX(last_used), 0) + 1 FROM cached_media))
            """, arguments: key.arguments + [image.data, image.mimeType, image.etag])
        }
    }

    public func removeImages(for key: OpenClawChatMediaCacheKey) async throws {
        try await self.database().write { db in try self.deleteImageVariants(key, in: db) }
        await self.decodedImages.remove(key)
    }

    private func deleteImageVariants(_ key: OpenClawChatMediaCacheKey, in db: Database) throws {
        try db.execute(
            sql: "DELETE FROM cached_media WHERE gateway_id = ? AND scope = ? AND artifact_id = ?",
            arguments: [key.gatewayID, key.scope, key.artifactID])
        self.imageMemory.removeAllObjects()
    }
}
