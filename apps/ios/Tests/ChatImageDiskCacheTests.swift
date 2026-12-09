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
        agent: String = "main") -> OpenClawChatImageKey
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
        let db = try OpenClawClientDatabases(directoryURL: root)
        for (n, variant) in [OpenClawChatImageVariant.thumbnail, .intermediate, .original].enumerated() {
            try await db.storeImage(self.item(UInt8(n)), for: self.key("photo", variant))
        }
        let reopened = try OpenClawClientDatabases(directoryURL: root)
        for (n, variant) in [OpenClawChatImageVariant.thumbnail, .intermediate, .original].enumerated() {
            let stored = try await reopened.cachedImage(self.key("photo", variant))
            XCTAssertEqual(stored?.data, self.item(UInt8(n)).data)
            XCTAssertEqual(stored?.etag, "v\(n)")
        }
        let otherAccount = try await reopened.cachedImage(self.key("photo", account: "b"))
        let otherGateway = try await reopened.cachedImage(self.key("photo", gateway: "work"))
        let otherSession = try await reopened.cachedImage(self.key("photo", session: "next"))
        let otherAgent = try await reopened.cachedImage(self.key("photo", agent: "next"))
        XCTAssertNil(otherSession)
        XCTAssertNil(otherAgent)
        try await db.storeImage(self.item(7), for: self.key("photo"), replacing: true)
        let stale = try await reopened.cachedImage(self.key("photo", .intermediate))
        XCTAssertNil(stale)
        let replacement = try await reopened.cachedImage(self.key("photo"))
        XCTAssertEqual(replacement?.data, self.item(7).data)
        XCTAssertNil(otherAccount)
        XCTAssertNil(otherGateway)
        try await reopened.removeImages(for: self.key("photo"))
        for variant in [OpenClawChatImageVariant.thumbnail, .intermediate, .original] {
            let missing = try await reopened.cachedImage(self.key("photo", variant))
            XCTAssertNil(missing)
        }
    }

    func testTouchEvictionOversizeAndClear() async throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let db = try OpenClawClientDatabases(directoryURL: root)
        try await db.storeImage(self.item(1), for: self.key("one"), byteLimit: 8)
        try await db.storeImage(self.item(2), for: self.key("two"), byteLimit: 8)
        _ = try await db.cachedImage(self.key("one"))
        try await db.storeImage(self.item(3), for: self.key("three"), byteLimit: 8)
        let evicted = try await db.cachedImage(self.key("two"))
        XCTAssertNil(evicted)
        try await db.storeImage(self.item(4, 9), for: self.key("three"), byteLimit: 8)
        let oversized = try await db.cachedImage(self.key("three"))
        let kept = try await db.cachedImage(self.key("one"))
        XCTAssertNil(oversized)
        XCTAssertEqual(kept?.data, self.item(1).data)
        let before = try await db.gatewayCacheUsage()
        XCTAssertTrue(before.hasCachedData)
        try await db.storeImage(self.item(5), for: self.key("separate", gateway: "away"))
        try db.removeGatewayData(gatewayID: "away")
        let forgotten = try await db.cachedImage(self.key("separate", gateway: "away"))
        let retained = try await db.cachedImage(self.key("one"))
        XCTAssertNil(forgotten)
        XCTAssertNotNil(retained)
        _ = try await db.clearGatewayCache()
        let removed = try await db.cachedImage(self.key("one"))
        XCTAssertNil(removed)
    }
}
