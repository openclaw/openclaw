import Foundation
import OpenClawKit
import Synchronization
import Testing
@testable import OpenClaw
@testable import OpenClawChatUI

struct ChatHistoryWindowResetTests {
    @Test @MainActor
    func `expired older window reloads the tail before paging again`() async throws {
        let reads = Mutex<[String?]>([])
        try await self.withHistory { _, method, params in
            guard method == "chat.history" else { return [:] }
            let cursor = params["cursor"] as? String
            let tailRead = reads.withLock { reads in
                reads.append(cursor)
                return reads.filter { $0 == nil }.count
            }
            if cursor == "old-page" { return Self.expiredWindow }
            if cursor == "new-page" { return Self.page("earliest", cursor: nil) }
            guard cursor == nil else { return nil }
            return tailRead == 1
                ? Self.page("old tail", cursor: "old-page", deltaCursor: "old-live")
                : Self.page("current tail", cursor: "new-page", deltaCursor: "new-live")
        } perform: { model in
            #expect(await model.refreshHistoryAfterRun().applied)
            #expect(model.canLoadOlderHistory)

            #expect(await !(model.loadOlderHistory()))

            #expect(Self.texts(model) == ["current tail"])
            #expect(model.historyOlderCursor == "new-page")
            #expect(model.historyDeltaCursor == "new-live")
            #expect(model.canLoadOlderHistory)
            #expect(!model.isLoadingOlderHistory)
            #expect(!model.olderHistoryLoadFailed)
            #expect(reads.withLock { $0 } == [nil, "old-page", nil])

            #expect(await model.loadOlderHistory())

            #expect(Self.texts(model) == ["earliest", "current tail"])
            #expect(!model.canLoadOlderHistory)
            #expect(await !(model.loadOlderHistory()))
            #expect(reads.withLock { $0 } == [nil, "old-page", nil, "new-page"])
        }
    }

    @Test(arguments: [false, true]) @MainActor
    func `rejected page or recovery preserves the manual retry`(recovering: Bool) async throws {
        let reads = Mutex<[String?]>([])
        try await self.withHistory { _, method, params in
            guard method == "chat.history" else { return [:] }
            let cursor = params["cursor"] as? String
            let first = reads.withLock { reads in
                reads.append(cursor)
                return reads.count == 1
            }
            if first { return Self.page("old tail", cursor: "old-page", deltaCursor: "old-live") }
            return recovering && cursor == "old-page" ? Self.expiredWindow : nil
        } perform: { model in
            #expect(await model.refreshHistoryAfterRun().applied)
            for _ in 0..<2 {
                #expect(await !(model.loadOlderHistory()))
                #expect(Self.texts(model) == ["old tail"])
                #expect(model.historyOlderCursor == "old-page")
                #expect(model.canLoadOlderHistory)
                #expect(model.olderHistoryLoadFailed)
                #expect(!model.isLoadingOlderHistory)
            }
            let expected: [String?] = recovering
                ? [nil, "old-page", nil, "old-page", nil]
                : [nil, "old-page", "old-page"]
            #expect(reads.withLock { $0 } == expected)
        }
    }

    @Test @MainActor
    func `repeated window resets reload only once per reader action`() async throws {
        let reads = Mutex<[String?]>([])
        try await self.withHistory { _, method, params in
            guard method == "chat.history" else { return [:] }
            let cursor = params["cursor"] as? String
            reads.withLock { $0.append(cursor) }
            return cursor == nil ? Self.page("tail", cursor: "old-page") : Self.expiredWindow
        } perform: { model in
            #expect(await model.refreshHistoryAfterRun().applied)
            for _ in 0..<2 {
                #expect(await !(model.loadOlderHistory()))
                #expect(model.canLoadOlderHistory)
                #expect(!model.isLoadingOlderHistory)
                #expect(Self.texts(model) == ["tail"])
            }
            #expect(reads.withLock { $0 } == [nil, "old-page", nil, "old-page", nil])
        }
    }

    @Test(arguments: [false, true]) @MainActor
    func `route change discards an expired page or its recovery`(recovering: Bool) async throws {
        let reads = Mutex<[String?]>([])
        let arrivals = AsyncStream<Bool>.makeStream()
        defer { arrivals.continuation.finish() }
        let release = DispatchSemaphore(value: 0)
        defer { release.signal() }
        try await self.withHistory { _, method, params in
            guard method == "chat.history" else { return [:] }
            let cursor = params["cursor"] as? String
            let first = reads.withLock { reads in
                reads.append(cursor)
                return reads.count == 1
            }
            if first { return Self.page("old tail", cursor: "old-page", deltaCursor: "old-live") }
            if recovering == (cursor == nil) {
                arrivals.continuation.yield(true)
                release.wait()
            }
            return cursor == nil ? Self.page("stale recovery", cursor: "stale-page") : Self.expiredWindow
        } perform: { model in
            #expect(await model.refreshHistoryAfterRun().applied)
            let load = Task {
                let result = await model.loadOlderHistory()
                arrivals.continuation.yield(false)
                return result
            }
            var iterator = arrivals.stream.makeAsyncIterator()
            let waiting = await iterator.next()
            #expect(waiting == true)
            model.invalidateHistoryAfterTransportEvent(.routeChanged)
            release.signal()
            #expect(await !(load.value))
            #expect(Self.texts(model) == ["old tail"])
            #expect(model.historyOlderCursor == "old-page")
            #expect(!model.olderHistoryLoadFailed)
            #expect(!model.isLoadingOlderHistory)
            let expected: [String?] = recovering ? [nil, "old-page", nil] : [nil, "old-page"]
            #expect(reads.withLock { $0 } == expected)
        }
    }

    @MainActor
    private func withHistory(
        _ handler: @escaping NativeGatewayWebSocketFixture.RequestHandler,
        perform: @MainActor (OpenClawChatViewModel) async throws -> Void) async throws
    {
        let server = try await NativeGatewayWebSocketFixture.start(issuedDeviceTokens: [])
        defer { server.stop() }
        server.acceptedOperatorScopes = ["operator.read", "operator.write"]
        server.requestHandler = handler
        let gateway = GatewayNodeSession()
        var options = GatewayWebSocketTestSupport.identityFreeOperatorConnectOptions
        options.allowStoredDeviceAuth = false
        do {
            try await gateway.connect(
                url: server.url(),
                credentials: .init(),
                connectOptions: options,
                sessionBox: nil,
                onConnected: {},
                onDisconnected: { _ in },
                onInvoke: { BridgeInvokeResponse(id: $0.id, ok: true) })
            let model = OpenClawChatViewModel(
                sessionKey: "main",
                transport: IOSGatewayChatTransport(gateway: gateway))
            defer { model.detachTransport() }
            try await perform(model)
            await gateway.disconnect()
        } catch {
            await gateway.disconnect()
            throw error
        }
    }

    @MainActor
    private static func texts(_ model: OpenClawChatViewModel) -> [String] {
        model.messages.flatMap { $0.content.compactMap(\.text) }
    }

    private static var expiredWindow: [String: Any] {
        ["sessionKey": "main", "sessionId": "history", "messages": [], "windowReset": true, "hasMore": false]
    }

    private static func page(_ text: String, cursor: String?, deltaCursor: String? = nil) -> [String: Any] {
        var page: [String: Any] = [
            "sessionKey": "main",
            "sessionId": "history",
            "messages": [[
                "role": "assistant",
                "content": [["type": "text", "text": text]],
                "__openclaw": ["id": text],
            ]],
            "hasMore": cursor != nil,
        ]
        page["olderCursor"] = cursor
        page["deltaCursor"] = deltaCursor
        return page
    }
}
