import Foundation
import GRDB
import OpenClawKit
import Testing
@testable import OpenClawChatUI

final class ChatHistoryPageCacheTests: ClientDatabaseTestSuite, @unchecked Sendable {
    @Test func `opened history connections receive the configured lock wait`() throws {
        let suite = "ChatHistoryPageCacheTests.\(UUID().uuidString)"
        let defaults = try #require(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        for (setting, expected) in [(nil, 5000), (750, 750), (90000, 90000)] as [(Int?, Int)] {
            defaults.set(setting.map { ["chat.sqliteBusy": $0] } ?? [:], forKey: "timeouts")
            let queue = try OpenClawClientDatabases.openHistoryPageCache(
                at: self.directory.appending(path: "busy.sqlite"), defaults: defaults)
            defer { try? queue.close() }
            let actual = try queue.read { db in try Int.fetchOne(db, sql: "PRAGMA busy_timeout") }
            #expect(actual == expected)
        }
    }

    @Test(arguments: [0, 128])
    func `mixed transcripts honor row and disk budgets across fifty conversations`(extraBytes: Int) async throws {
        let sizes = Array(repeating: 84, count: 70) + Array(repeating: 620, count: 20) +
            Array(repeating: 3200, count: 8) + [8000, 12000]
        let messages = (0..<200).map { index in
            cacheMessage(
                role: index.isMultiple(of: 2) ? "user" : "assistant",
                text: "\(index) " + String(repeating: "a", count: sizes[index % sizes.count] + extraBytes),
                timestamp: Double(index))
        }
        for chat in 0..<50 {
            for page in 0..<3 {
                await store.storeHistoryPage(
                    messages,
                    sessionKey: "chat-\(chat)", agentID: nil, cursor: "page-\(page)", depth: page)
            }
        }
        let queue = try #require(databases.historyPageQueue)
        let stats = try await queue.read { db in
            let stored = try Row.fetchOne(db, sql: """
            SELECT COUNT(DISTINCT session_key) AS chats, SUM(message_count) AS messages,
                SUM(length(payload)) AS bytes, COUNT(*) AS pages FROM history_pages
            """)
            let row = try #require(stored)
            return (
                chats: row["chats"] as Int,
                messages: row["messages"] as Int,
                bytes: row["bytes"] as Int,
                pages: row["pages"] as Int)
        }
        let file = directory.appendingPathComponent(OpenClawClientDatabases.historyPageCacheFilename)
        let fileSize = try file.resourceValues(forKeys: [.fileSizeKey]).fileSize
        let disk = try #require(fileSize)
        #expect(stats.chats == 50)
        if extraBytes == 0 {
            #expect(stats.messages == 30000)
        } else {
            #expect(stats.messages < 30000)
            #expect(stats.bytes > 23 * 1024 * 1024)
        }
        #expect(stats.bytes <= OpenClawChatSQLiteTranscriptCache.maxHistoryPageBytesPerInstallation)
        #expect(disk <= OpenClawClientDatabases.historyPageDatabaseBytes)
        print(
            "HISTORY_PAGE_SIZE extra=\(extraBytes) chats=\(stats.chats) messages=\(stats.messages) pages=\(stats.pages) json=\(stats.bytes) sqlite=\(disk)")

        _ = try await databases.clearGatewayCache()
        #expect(await store.loadHistoryPage(sessionKey: "chat-49", agentID: nil, cursor: "page-2") == nil)
    }

    @Test func `a page beyond the session budget skips writing and can replace a nearer cursor`() async throws {
        let messages = (0..<200).map { cacheMessage(role: "assistant", text: "line", timestamp: Double($0)) }
        for depth in 0..<3 {
            await store.storeHistoryPage(
                messages, sessionKey: "chat", agentID: nil, cursor: "page-\(depth)", depth: depth)
        }
        let queue = try #require(databases.historyPageQueue)
        let before = try await queue.read { $0.totalChangesCount }
        await store.storeHistoryPage(messages, sessionKey: "chat", agentID: nil, cursor: "page-3", depth: 3)
        let after = try await queue.read { $0.totalChangesCount }
        #expect(before == after)

        await store.storeHistoryPage(messages, sessionKey: "chat", agentID: nil, cursor: "page-1", depth: 3)
        #expect(await store.loadHistoryPage(sessionKey: "chat", agentID: nil, cursor: "page-1")?.count == 200)
        await store.storeHistoryPage(messages, sessionKey: "chat", agentID: nil, cursor: "new", depth: 1)
        #expect(await store.loadHistoryPage(sessionKey: "chat", agentID: nil, cursor: "page-1") == nil)
    }

    @Test func `deep reads keep the first cached pages reachable`() async {
        let messages = (0..<200).map { cacheMessage(role: "user", text: "message", timestamp: Double($0)) }
        for depth in 0..<4 {
            await store.storeHistoryPage(
                messages,
                sessionKey: "chat",
                agentID: nil,
                cursor: "page-\(depth)",
                depth: depth)
        }
        #expect(await store.loadHistoryPage(sessionKey: "chat", agentID: nil, cursor: "page-0")?.count == 200)
        #expect(await store.loadHistoryPage(sessionKey: "chat", agentID: nil, cursor: "page-2")?.count == 200)
        #expect(await store.loadHistoryPage(sessionKey: "chat", agentID: nil, cursor: "page-3") == nil)
        await store.storeHistoryPage(messages, sessionKey: "chat", agentID: nil, cursor: "shifted", depth: 0)
        #expect(await store.loadHistoryPage(sessionKey: "chat", agentID: nil, cursor: "page-0") == nil)
        #expect(await store.loadHistoryPage(sessionKey: "chat", agentID: nil, cursor: "shifted")?.count == 200)
    }

    @Test func `media clear preserves older history while gateway removal clears both caches`() async throws {
        let directory = self.directory.appending(path: "Combined")
        let databases = try OpenClawClientDatabases(
            directoryURL: directory,
            mediaCacheDirectoryURL: directory.appending(path: "Media"))
        defer { try? databases.close() }
        let media = try #require(databases.mediaCache)
        let message = cacheMessage(role: "user", text: "older", timestamp: 1)
        let item = OpenClawChatMediaData(data: Data([1]), mimeType: "image/png", etag: nil)
        let keys = ["home", "away"].map { gateway in
            OpenClawChatMediaCacheKey(
                gatewayID: gateway,
                credentialBinding: "account",
                sessionKey: "chat",
                agentID: "main",
                artifactID: "photo",
                variant: .original)
        }
        for key in keys {
            let store = databases.store(gatewayID: key.gatewayID)
            await store.storeHistoryPage([message], sessionKey: "chat", agentID: nil, cursor: "older", depth: 0)
            try await media.storeMedia(item, for: key, byteLimit: 8)
            #expect(try await media.cachedMedia(key)?.data == item.data)
        }
        #expect(try await media.clear() == 0)
        for key in keys {
            let store = databases.store(gatewayID: key.gatewayID)
            #expect(try await media.cachedMedia(key) == nil)
            #expect(await store.loadHistoryPage(sessionKey: "chat", agentID: nil, cursor: "older")?.count == 1)
            try await media.storeMedia(item, for: key, byteLimit: 8)
        }
        try databases.removeGatewayData(gatewayID: "away")
        for key in keys {
            let store = databases.store(gatewayID: key.gatewayID)
            let page = await store.loadHistoryPage(sessionKey: "chat", agentID: nil, cursor: "older")
            let cached = try await media.cachedMedia(key)
            #expect((page != nil) == (key.gatewayID == "home"))
            #expect((cached != nil) == (key.gatewayID == "home"))
        }
    }

    @Test func `two pages of links fit the session budget and round trip offline`() async throws {
        let text = String(repeating: "https://example.org/apps/chat/old/page/01/part/2 ", count: 24)
        for depth in 0...1 {
            let messages = (0..<200).map {
                cacheMessage(role: "assistant", text: text, timestamp: Double($0 - depth * 200))
            }
            await store.storeHistoryPage(
                messages, sessionKey: "chat", agentID: nil, cursor: "page-\(depth)", depth: depth)
        }
        for depth in 0...1 {
            let cached = await store.loadHistoryPage(sessionKey: "chat", agentID: nil, cursor: "page-\(depth)")
            let messages = try #require(cached)
            #expect(messages.count == 200)
            #expect(messages.first?.timestamp == Double(-depth * 200))
            #expect(messages.allSatisfy { $0.content.first?.text == text })
        }
    }

    @Test func `older pages persist attachment references without inline media`() async throws {
        let inline = "data:image/png;base64,b2xkZXItaGlzdG9yeS1pbWFnZQ=="
        let reference = "https://example.invalid/media-reference"
        let image = OpenClawChatMessageContent(
            type: "image",
            mimeType: "image/png",
            artifactId: "image-reference",
            url: inline,
            openUrl: " \(inline)",
            content: AnyCodable("inline-media-payload"))
        let file = OpenClawChatMessageContent(type: "attachment", url: reference)
        let message = OpenClawChatMessage(role: "assistant", content: [image, file], timestamp: 1)
        await store.storeHistoryPage([message], sessionKey: "chat", agentID: nil, cursor: "older", depth: 0)
        let stored = await store.loadHistoryPage(sessionKey: "chat", agentID: nil, cursor: "older")
        let content = try #require(stored?.first?.content)
        #expect(content.count == 2)
        #expect(content.first?.artifactId == "image-reference")
        #expect(content.first?.content == nil)
        #expect(content.first?.url == nil)
        #expect(content.first?.openUrl == nil)
        #expect(content.last?.url == reference)
    }
}
