import Foundation
import Testing
@testable import OpenClaw
@testable import OpenClawKit

private func remoteProbeHealthResponse(id: String) -> Data {
    Data(
        """
        {"type":"res","id":"\(
            id)","ok":true,"payload":{"ts":0,"durationMs":0,"channels":{},"sessions":{"path":"","count":0,"recent":[]}}}
        """.utf8)
}

@Suite(.serialized)
struct RemoteGatewayProbeTests {
    @Test func `direct probe starts websocket and health request`() async {
        let session = GatewayTestWebSocketSession(taskFactory: {
            GatewayTestWebSocketTask(sendHook: { task, message, sendIndex in
                guard sendIndex == 1,
                      let id = GatewayWebSocketTestSupport.requestID(from: message)
                else { return }
                task.emitReceiveSuccess(.data(remoteProbeHealthResponse(id: id)))
            })
        })
        let gateway = GatewayConnection(
            configProvider: {
                try (url: #require(URL(string: "ws://gateway.example.test")), token: nil, password: nil)
            },
            sessionBox: WebSocketSessionBox(session: session))

        let result = await RemoteGatewayProbe.probeGateway(
            connection: gateway,
            timeoutMs: 0)

        #expect(result == .ready(RemoteGatewayProbeSuccess(authSource: GatewayAuthSource.none)))
        #expect(session.snapshotMakeCount() == 1)
        #expect(session.latestTask()?.state == .running)
        #expect(session.latestTask()?.snapshotSendCount() == 2)
        await gateway.shutdown()
    }

    @Test(arguments: [false, true])
    func `protocol mismatch remains actionable on the next probe`(structured: Bool) async {
        let session = GatewayTestWebSocketSession(taskFactory: {
            GatewayTestWebSocketTask(receiveHook: { task, receiveIndex in
                if receiveIndex == 0 {
                    return .data(GatewayWebSocketTestSupport.connectChallengeData())
                }
                let id = task.snapshotConnectRequestID() ?? "connect"
                let detail = structured ? #""code":"PROTOCOL_MISMATCH","# : ""
                return .data(Data(
                    """
                    {"type":"res","id":"\(id)","ok":false,"error":{"code":"INVALID_REQUEST",
                    "message":"protocol mismatch","details":{\(detail)"expectedProtocol":3}}}
                    """.utf8))
            })
        })
        let gateway = GatewayConnection(
            configProvider: {
                try (url: #require(URL(string: "ws://gateway.example.test")), token: nil, password: nil)
            },
            sessionBox: WebSocketSessionBox(session: session))

        let first = await RemoteGatewayProbe.probeGateway(connection: gateway, timeoutMs: 0)
        // A short probe must receive the same rejection, not spend its budget
        // behind the prior handshake's shared transport backoff (initially 500ms).
        let second = await RemoteGatewayProbe.probeGateway(connection: gateway, timeoutMs: 250)
        #expect(first == second)
        if case let .failed(message) = second {
            #expect(message.contains("Gateway update required"))
        } else {
            Issue.record("incompatible Gateway unexpectedly passed the probe")
        }
        #expect(session.snapshotMakeCount() == 2)
        await gateway.shutdown()
    }

    @Test func `trusted proxy rejection remains actionable during reconnect backoff`() async {
        let session = GatewayTestWebSocketSession(taskFactory: {
            GatewayTestWebSocketTask(receiveHook: { task, receiveIndex in
                if receiveIndex == 0 {
                    return .data(GatewayWebSocketTestSupport.connectChallengeData())
                }
                let id = task.snapshotConnectRequestID() ?? "connect"
                return .data(Data(
                    """
                    {"type":"res","id":"\(id)","ok":false,"error":{"code":"INVALID_REQUEST",
                    "message":"proxy authentication required","details":{"code":"AUTH_IDENTITY_HEADER_REQUIRED"}}}
                    """.utf8))
            })
        })
        let gateway = GatewayConnection(
            configProvider: {
                try (url: #require(URL(string: "ws://gateway.example.test")), token: nil, password: nil)
            },
            sessionBox: WebSocketSessionBox(session: session))

        let first = await RemoteGatewayProbe.probeGateway(connection: gateway, timeoutMs: 0)
        let second = await RemoteGatewayProbe.probeGateway(connection: gateway, timeoutMs: 200)
        #expect(first == .authIssue(.trustedProxyIdentityRequired))
        #expect(second == .authIssue(.trustedProxyIdentityRequired))
        #expect(session.snapshotMakeCount() == 1)
        await gateway.shutdown()
    }

    @Test func `direct probe timeout reaches terminal failure`() async {
        let session = GatewayTestWebSocketSession(taskFactory: {
            GatewayTestWebSocketTask(receiveHook: { _, _ in
                try await Task.sleep(nanoseconds: 60 * 1_000_000_000)
                throw URLError(.timedOut)
            })
        })
        let gateway = GatewayConnection(
            configProvider: {
                try (url: #require(URL(string: "ws://gateway.example.test")), token: nil, password: nil)
            },
            sessionBox: WebSocketSessionBox(session: session))

        let result = await RemoteGatewayProbe.probeGateway(
            connection: gateway,
            timeoutMs: 10)

        #expect(result == .failed("Remote gateway check timed out after 10ms"))
        #expect(session.snapshotMakeCount() == 1)
        await gateway.shutdown()
    }
}

private actor RemoteProbeFixture {
    enum Change: CaseIterable, Sendable {
        case endpoint, routeAuthority, token, password
    }

    private var change: Change?
    private var accepted = false

    func recover(after change: Change? = nil) {
        self.change = change
        self.accepted = true
    }

    func endpoint() throws -> GatewayConnection.EndpointSnapshot {
        let address = self.change == .endpoint ? "ws://after.example.test" : "ws://before.example.test"
        let url = try #require(URL(string: address))
        return GatewayConnection.EndpointSnapshot(
            config: (url, self.change == .token ? "fixture" : nil, self.change == .password ? "fixture" : nil),
            routeAuthority: self.change == .routeAuthority ? 2 : 1)
    }

    func hello(id: String) -> Data {
        if self.accepted { return GatewayWebSocketTestSupport.connectOkData(id: id) }
        return GatewayWebSocketTestSupport.connectAuthFailureData(id: id, detailCode: "AUTH_IDENTITY_HEADER_REQUIRED")
    }

    nonisolated func connection() -> (GatewayConnection, GatewayTestWebSocketSession) {
        let session = GatewayTestWebSocketSession(taskFactory: {
            GatewayTestWebSocketTask(sendHook: { task, message, index in
                guard index == 1, let id = GatewayWebSocketTestSupport.requestID(from: message) else { return }
                task.emitReceiveSuccess(.data(remoteProbeHealthResponse(id: id)))
            }, receiveHook: { task, index in
                if index == 0 { return .data(GatewayWebSocketTestSupport.connectChallengeData()) }
                let id = try #require(task.snapshotConnectRequestID())
                return await .data(self.hello(id: id))
            })
        })
        return (GatewayConnection(
            testEndpointProvider: { try await self.endpoint() },
            sessionBox: WebSocketSessionBox(session: session)), session)
    }
}

extension RemoteGatewayProbeTests {
    @Test private func `configuration change clears probe rejection`() async {
        for change in RemoteProbeFixture.Change.allCases {
            let fixture = RemoteProbeFixture()
            let (gateway, session) = fixture.connection()
            let denied = await RemoteGatewayProbe.probeGateway(connection: gateway, timeoutMs: 2000)
            #expect(denied == .authIssue(.trustedProxyIdentityRequired))
            await fixture.recover(after: change)
            let next = await RemoteGatewayProbe.probeGateway(connection: gateway, timeoutMs: 200)
            guard case .ready = next else {
                Issue.record("New configuration did not recover for \(change): \(next)")
                await gateway.shutdown()
                continue
            }
            #expect(session.snapshotMakeCount() == 2)
            await gateway.shutdown()
        }
    }

    @Test func `ordinary health request waits for reconnect after denial`() async throws {
        let fixture = RemoteProbeFixture()
        let (gateway, session) = fixture.connection()
        let denied = await RemoteGatewayProbe.probeGateway(connection: gateway, timeoutMs: 2000)
        #expect(denied == .authIssue(.trustedProxyIdentityRequired))
        await fixture.recover()
        let health = try await gateway.request(
            method: "health",
            params: nil,
            timeoutMs: 2000,
            retryTransportFailures: false)
        #expect(!health.isEmpty)
        #expect(session.snapshotMakeCount() == 2)
        await gateway.shutdown()
    }

    @Test func `explicit probe retries after backoff expires`() async throws {
        let fixture = RemoteProbeFixture()
        let (gateway, session) = fixture.connection()
        let denied = await RemoteGatewayProbe.probeGateway(connection: gateway, timeoutMs: 2000)
        #expect(denied == .authIssue(.trustedProxyIdentityRequired))
        await fixture.recover()
        for _ in 0..<3 {
            #expect(await RemoteGatewayProbe.probeGateway(connection: gateway, timeoutMs: 200) == denied)
        }
        #expect(session.snapshotMakeCount() == 1)
        try await Task.sleep(for: .milliseconds(550))
        let next = await RemoteGatewayProbe.probeGateway(connection: gateway, timeoutMs: 2000)
        guard case .ready = next else {
            Issue.record("Expired diagnostic masked recovered gateway: \(next)")
            await gateway.shutdown()
            return
        }
        #expect(session.snapshotMakeCount() == 2)
        await gateway.shutdown()
    }
}
