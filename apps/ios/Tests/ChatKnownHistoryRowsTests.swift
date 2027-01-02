import Foundation
import OpenClawKit
import Synchronization
import Testing
@testable import OpenClaw
@testable import OpenClawChatUI

struct ChatKnownHistoryRowsTests {
    /// Answers like a Gateway for a chat without a `deltaCursor`: a row the request lists comes back as its position.
    private struct Server {
        var rows = ["one", "two"]
        var refusesKnownState = false
        var requests: [[String]?] = []
        var fullRows = 0

        mutating func page(key: String, known: [String]?) -> Data? {
            self.requests.append(known)
            if self.refusesKnownState, known != nil { return nil }
            var page: [String: Any] = ["sessionKey": key, "sessionId": "stored"]
            page["messages"] = self.rows.map { text -> Any in
                if let position = known?.firstIndex(of: "digest-\(text)") { return position }
                self.fullRows += 1
                return ["role": "assistant", "content": [["type": "text", "text": text]]]
            }
            if known != nil { page["stateRevision"] = ["messages": self.rows.map { "digest-\($0)" }] }
            return try? JSONSerialization.data(withJSONObject: page)
        }
    }

    @Test func `a page repeats only new rows`() async throws {
        let server = Mutex(Server())
        try await self.withTransport(answer: { method, params in
            let key = (params["sessionKey"] ?? params["key"]) as? String ?? ""
            let opening = params["initialHistory"] as? [String: Any]
            guard method == "chat.history" || opening != nil else { return ["subscribed": true, "key": key] }
            let page = self.page(from: server, key: key, params: opening ?? params)
            guard let page else { return nil }
            return opening == nil ? page : [
                "subscribed": true, "key": key, "initialHistory": ["ok": true, "payload": page],
            ]
        }, run: { transport in
            let chat = "agent:main:notes"
            let first = try await transport.requestHistory(sessionKey: chat)
            #expect(self.texts(first) == ["one", "two"])
            server.withLock { $0.rows.append("three") }
            let second = try await transport.requestHistory(sessionKey: chat)
            #expect(self.texts(second) == ["one", "two", "three"])
            #expect(server.withLock { $0.fullRows } == 3)

            let opening = try await transport.subscribeWithOpeningPage(sessionKey: chat)
            let page = try #require(await opening?())
            #expect(self.texts(page) == ["one", "two", "three"])
            #expect(server.withLock { $0.fullRows } == 3)

            let confirmation = try await transport.requestHistory(
                sessionKey: chat, agentID: "main", ifCurrentRoute: nil)
            #expect(self.texts(confirmation).count == 3)
            #expect(server.withLock { $0.fullRows } == 3)

            let other = try await transport.requestHistory(sessionKey: "agent:main:other")
            #expect(self.texts(other).count == 3)
            #expect(server.withLock { $0.fullRows } == 6)
            #expect(server.withLock { $0.requests } == [
                [], ["digest-one", "digest-two"], ["digest-one", "digest-two", "digest-three"],
                ["digest-one", "digest-two", "digest-three"], [],
            ])
        })
    }

    @Test func `an older Gateway is asked about known rows once`() async throws {
        let server = Mutex(Server(refusesKnownState: true))
        try await self.withTransport(answer: { _, params in
            self.page(from: server, key: params["sessionKey"] as? String ?? "", params: params)
        }, run: { transport in
            for _ in 0..<2 {
                let page = try await transport.requestHistory(sessionKey: "agent:main:notes")
                #expect(self.texts(page) == ["one", "two"])
            }
            #expect(server.withLock { $0.requests } == [[], nil, nil])
        })
    }

    private func page(from server: borrowing Mutex<Server>, key: String, params: [String: Any]) -> [String: Any]? {
        let known = (params["knownState"] as? [String: Any]).map { $0["messages"] as? [String] ?? [] }
        guard let page = server.withLock({ $0.page(key: key, known: known) }) else { return nil }
        return try? JSONSerialization.jsonObject(with: page) as? [String: Any]
    }

    private func texts(_ page: OpenClawChatHistoryPayload) -> [String] {
        (page.messages ?? []).compactMap {
            $0.dictionaryValue?["content"]?.arrayValue?.first?.dictionaryValue?["text"]?.stringValue
        }
    }

    private func withTransport(
        answer: @escaping @Sendable (String, [String: Any]) -> [String: Any]?,
        run: (IOSGatewayChatTransport) async throws -> Void) async throws
    {
        let session = GatewayTestWebSocketSession(taskFactory: {
            GatewayTestWebSocketTask(sendHook: { socket, message, sendIndex in
                guard sendIndex > 0 else { return }
                let data: Data = switch message {
                case let .data(value): value
                case let .string(value): Data(value.utf8)
                @unknown default: throw URLError(.cannotParseResponse)
                }
                let frame = try #require(JSONSerialization.jsonObject(with: data) as? [String: Any])
                let id = try #require(frame["id"] as? String)
                let method = try #require(frame["method"] as? String)
                guard let payload = answer(method, frame["params"] as? [String: Any] ?? [:]) else {
                    return try socket.emitReceiveSuccess(.data(GatewayWebSocketTestSupport.errorResponseData(
                        id: id,
                        code: "INVALID_REQUEST",
                        message: "invalid chat.history params: at root: unexpected property 'knownState'",
                        details: [:])))
                }
                try socket.emitReceiveSuccess(.data(JSONSerialization.data(withJSONObject: [
                    "type": "res", "id": id, "ok": true, "payload": payload,
                ])))
            }, receiveHook: { socket, receiveIndex in
                if receiveIndex == 0 { return .data(GatewayWebSocketTestSupport.connectChallengeData()) }
                return .data(GatewayWebSocketTestSupport.connectOkData(
                    id: socket.snapshotConnectRequestID() ?? "connect", methods: ["chat.history"]))
            })
        })
        let gateway = GatewayNodeSession()
        var options = GatewayWebSocketTestSupport.identityFreeOperatorConnectOptions
        options.allowStoredDeviceAuth = false
        try await gateway.connect(
            url: #require(URL(string: "ws://known-rows-test.invalid")),
            credentials: .init(),
            connectOptions: options,
            sessionBox: WebSocketSessionBox(session: session),
            onConnected: {},
            onDisconnected: { _ in },
            onInvoke: { BridgeInvokeResponse(id: $0.id, ok: true) })
        let result = await Result { try await run(IOSGatewayChatTransport(gateway: gateway, globalAgentId: "main")) }
        await gateway.disconnect()
        try result.get()
    }
}

extension Result where Failure == any Error {
    fileprivate init(_ body: () async throws -> Success) async {
        do { self = try await .success(body()) } catch { self = .failure(error) }
    }
}
