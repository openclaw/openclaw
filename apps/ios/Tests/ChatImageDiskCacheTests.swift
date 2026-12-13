import Foundation
import XCTest
@testable import OpenClawChatUI

final class ChatImageDiskCacheTests: XCTestCase {
    private func key(
        _ id: String,
        _ variant: OpenClawChatImageVariant = .original,
        account: String = "a",
        gateway: String = "home",
        session: String = "main",
        agent: String = "main") -> OpenClawChatMediaCacheKey
    {
        .init(
            gatewayID: gateway,
            credentialBinding: account,
            sessionKey: session,
            agentID: agent,
            artifactID: id,
            variant: variant)
    }

    private func item(_ byte: UInt8, _ size: Int = 4) -> OpenClawChatMediaData {
        .init(data: Data(repeating: byte, count: size), mimeType: "image/png", etag: "v\(byte)")
    }

    func testPersistentVariantsAndScope() async throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let client = try OpenClawClientDatabases(
            directoryURL: root,
            mediaCacheDirectoryURL: root.appending(path: "Media"))
        let db = try XCTUnwrap(client.mediaCache)
        for (n, variant) in [OpenClawChatImageVariant.thumbnail, .intermediate, .original].enumerated() {
            try await db.storeMedia(self.item(UInt8(n)), for: self.key("photo", variant))
        }
        let reopened = OpenClawChatMediaCache(directoryURL: root.appending(path: "Media"))
        for (n, variant) in [OpenClawChatImageVariant.thumbnail, .intermediate, .original].enumerated() {
            let stored = try await reopened.cachedMedia(self.key("photo", variant))
            XCTAssertEqual(stored?.data, self.item(UInt8(n)).data)
            XCTAssertEqual(stored?.etag, "v\(n)")
        }
        let otherAccount = try await reopened.cachedMedia(self.key("photo", account: "b"))
        let otherGateway = try await reopened.cachedMedia(self.key("photo", gateway: "work"))
        let otherSession = try await reopened.cachedMedia(self.key("photo", session: "next"))
        let otherAgent = try await reopened.cachedMedia(self.key("photo", agent: "next"))
        XCTAssertNil(otherSession)
        XCTAssertNil(otherAgent)
        try await db.storeMedia(self.item(7), for: self.key("photo"), replacing: true)
        let stale = try await reopened.cachedMedia(self.key("photo", .intermediate))
        XCTAssertNil(stale)
        let replacement = try await reopened.cachedMedia(self.key("photo"))
        XCTAssertEqual(replacement?.data, self.item(7).data)
        XCTAssertNil(otherAccount)
        XCTAssertNil(otherGateway)
        try await reopened.removeImages(for: self.key("photo"))
        for variant in [OpenClawChatImageVariant.thumbnail, .intermediate, .original] {
            let missing = try await reopened.cachedMedia(self.key("photo", variant))
            XCTAssertNil(missing)
        }
    }

    func testDownloadedFilesAndImagesShareTheProductionLimit() async throws {
        let root = URL.cachesDirectory.appending(path: UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let media = OpenClawChatMediaCache(directoryURL: root)
        let chunk = 8 * 1024 * 1024
        func key(_ n: Int) -> OpenClawChatMediaCacheKey {
            n.isMultiple(of: 2) ? self.key("photo-\(n)") : .init(
                gatewayID: "home",
                credentialBinding: "a",
                sessionKey: "main",
                agentID: "main",
                artifactID: "file-\(n)",
                kind: .file,
                playback: nil)
        }
        for n in 0..<16 {
            try await media.storeMedia(
                .init(
                    data: Data(repeating: UInt8(n), count: chunk),
                    mimeType: n.isMultiple(of: 2) ? "image/png" : "application/pdf"),
                for: key(n))
        }
        let full = try await media.byteCount()
        XCTAssertEqual(full, 134_217_728)
        _ = try await media.cachedMedia(key(0))
        try await media.storeMedia(self.item(16, chunk), for: key(16))
        let evicted = try await media.cachedMedia(key(1))
        let retained = try await media.cachedMedia(key(0))
        XCTAssertNil(evicted)
        XCTAssertEqual(retained?.data.first, 0)
        let after = try await media.byteCount()
        XCTAssertEqual(after, full)
        func physicalBytes() throws -> Int {
            try FileManager.default.contentsOfDirectory(at: root, includingPropertiesForKeys: [.fileSizeKey])
                .reduce(0) { try $0 + ($1.resourceValues(forKeys: [.fileSizeKey]).fileSize ?? 0) }
        }
        let filledDisk = try physicalBytes()
        XCTAssertLessThan(filledDisk, 150_000_000)
        let cleared = try await media.clear()
        let empty = try await media.byteCount()
        let clearedDisk = try physicalBytes()
        XCTAssertEqual(cleared, 0)
        XCTAssertEqual(empty, 0)
        XCTAssertLessThan(clearedDisk, 65536)
        print(
            "MEDIA_LIMIT offered=\(17 * chunk) held=\(after) physical=\(filledDisk) cleared=\(empty) emptySchema=\(clearedDisk)")
    }

    func testTouchEvictionOversizeAndClear() async throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let client = try OpenClawClientDatabases(
            directoryURL: root,
            mediaCacheDirectoryURL: root.appending(path: "Media"))
        let db = try XCTUnwrap(client.mediaCache)
        try await db.storeMedia(self.item(1), for: self.key("one"), byteLimit: 8)
        try await db.storeMedia(self.item(2), for: self.key("two"), byteLimit: 8)
        _ = try await db.cachedMedia(self.key("one"))
        try await db.storeMedia(self.item(3), for: self.key("three"), byteLimit: 8)
        let evicted = try await db.cachedMedia(self.key("two"))
        XCTAssertNil(evicted)
        try await db.storeMedia(self.item(4, 9), for: self.key("three"), byteLimit: 8)
        let oversized = try await db.cachedMedia(self.key("three"))
        let kept = try await db.cachedMedia(self.key("one"))
        XCTAssertNil(oversized)
        XCTAssertEqual(kept?.data, self.item(1).data)
        let before = try await db.byteCount()
        XCTAssertEqual(before, 4)
        try await db.storeMedia(self.item(5), for: self.key("separate", gateway: "away"))
        try client.removeGatewayData(gatewayID: "away")
        let forgotten = try await db.cachedMedia(self.key("separate", gateway: "away"))
        let retained = try await db.cachedMedia(self.key("one"))
        XCTAssertNil(forgotten)
        XCTAssertNotNil(retained)
        _ = try await db.clear()
        let removed = try await db.cachedMedia(self.key("one"))
        XCTAssertNil(removed)
    }
}
