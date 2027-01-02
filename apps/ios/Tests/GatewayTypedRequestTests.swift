import Foundation
import Synchronization
import Testing
@testable import OpenClaw
@testable import OpenClawKit

struct GatewayTypedRequestTests {
    private struct TypedPayload: Decodable, Sendable {
        let decimal: Decimal
        let large: UInt64
        let zero: Int
        let flag: Bool
        let nullable: String?
        let absent: String?
    }

    private struct LegacyPayload: Decodable {
        let text: String
        let zero: Int
        let flag: Bool
    }

    private struct NumberPayload: Decodable, Sendable {
        let value: Int
    }

    enum Outcome: CaseIterable, Sendable {
        case denied, missing, null, cancelled, timeout, retired, retiredDenial
    }

    @Test func `typed and legacy replies preserve correlation and event order`() async throws {
        let requests = Mutex<[(method: String, id: String)]>([])
        let sockets = GatewayTestWebSocketSession {
            GatewayTestWebSocketTask(sendHook: { socket, message, index in
                guard index > 0 else { return }
                let method = try #require(GatewayWebSocketTestSupport.requestMethod(from: message))
                let id = try #require(GatewayWebSocketTestSupport.requestID(from: message))
                let ready = requests.withLock { requests in
                    requests.append((method, id))
                    return requests.count == 2 ? requests : []
                }
                guard ready.count == 2 else { return }
                socket.emitReceiveSuccess(.data(GatewayWebSocketTestSupport.eventData(event: "proof", seq: 1)))
                for request in ready.reversed() {
                    let payload = request.method == "proof.typed"
                        ? #"""
                        {"decimal":0.1234567890123456789012345678,"large":18446744073709551615,
                         "zero":0,"flag":false,"nullable":null}
                        """#
                        : #"{"text":"legacy","zero":0,"flag":false}"#
                    socket.emitReceiveSuccess(.data(GatewayWebSocketTestSupport.okResponseData(
                        id: request.id, payload: payload)))
                }
                socket.emitReceiveSuccess(.data(GatewayWebSocketTestSupport.eventData(event: "proof", seq: 2)))
            })
        }
        try await self.withGateway(sockets) { gateway in
            let route = try #require(await gateway.currentRoute())
            let stream = await gateway.subscribeServerEvents()
            let events = Task {
                var sequence: [Int] = []
                for await event in stream where event.event == "proof" {
                    if let seq = event.seq { sequence.append(seq) }
                    if sequence.count == 2 { break }
                }
                return sequence
            }
            defer { events.cancel() }
            async let typed = gateway.request(
                method: "proof.typed", params: nil, ifCurrentRoute: route, as: TypedPayload.self)
            async let legacy = gateway.request(method: "proof.legacy", params: nil)
            let value = try await typed
            let legacyValue = try await JSONDecoder().decode(LegacyPayload.self, from: legacy)
            #expect(value.decimal == Decimal(string: "0.1234567890123456789012345678"))
            #expect(value.large == UInt64.max)
            #expect(value.zero == 0 && !value.flag)
            #expect(value.nullable == nil && value.absent == nil)
            #expect(legacyValue.text == "legacy" && legacyValue.zero == 0 && !legacyValue.flag)
            #expect(await events.value == [1, 2])
        }
    }

    @Test(arguments: Outcome.allCases)
    func `typed replies preserve failure and lifetime contracts`(outcome: Outcome) async throws {
        let sent = AsyncTestGate()
        let requestID = Mutex<String?>(nil)
        let sockets = GatewayTestWebSocketSession {
            GatewayTestWebSocketTask(sendHook: { _, message, index in
                guard index > 0 else { return }
                let id = try #require(GatewayWebSocketTestSupport.requestID(from: message))
                requestID.withLock { $0 = id }
                sent.open()
            })
        }
        try await self.withGateway(sockets) { gateway in
            let route = try #require(await gateway.currentRoute())
            let pending = Task {
                try await gateway.request(
                    method: "proof.read",
                    params: nil,
                    timeoutMs: outcome == .timeout ? 1 : 15000,
                    ifCurrentRoute: route,
                    as: NumberPayload.self)
            }
            defer { pending.cancel() }
            if outcome != .timeout {
                await sent.wait()
                let id = try #require(requestID.withLock { $0 })
                let socket = try #require(sockets.latestTask())
                if outcome == .retired || outcome == .retiredDenial {
                    await gateway._test_handleChannelDisconnected("retired", socketGeneration: 1)
                    #expect(await gateway.currentRoute() != route)
                }
                if outcome == .cancelled {
                    pending.cancel()
                } else {
                    let response = switch outcome {
                    case .denied, .retiredDenial:
                        #"""
                        {"type":"res","id":"\#(id)","ok":false,
                         "error":{"code":"FORBIDDEN","message":"Missing scope",
                                  "retryable":true,"details":{"code":"MISSING_SCOPE"}}}
                        """#
                    case .missing:
                        #"{"type":"res","id":"\#(id)","ok":true}"#
                    case .null:
                        #"{"type":"res","id":"\#(id)","ok":true,"payload":null}"#
                    default:
                        #"{"type":"res","id":"\#(id)","ok":true,"payload":{"value":42}}"#
                    }
                    socket.emitReceiveSuccess(.data(Data(response.utf8)))
                }
            }
            do {
                _ = try await pending.value
                Issue.record("An invalid or retired response must not succeed")
            } catch is CancellationError {
                #expect(outcome == .cancelled || outcome == .retired || outcome == .retiredDenial)
            } catch let error as GatewayResponseError {
                #expect(outcome == .denied)
                #expect(error.method == "proof.read" && error.code == "FORBIDDEN")
                #expect(error.retryable == true && error.details["code"]?.stringValue == "MISSING_SCOPE")
            } catch DecodingError.keyNotFound {
                #expect(outcome == .missing)
            } catch DecodingError.valueNotFound {
                #expect(outcome == .null)
            } catch {
                #expect(outcome == .timeout)
                #expect((error as NSError).domain == "Gateway" && (error as NSError).code == 5)
            }
            if outcome == .cancelled || outcome == .timeout {
                if let id = requestID.withLock({ $0 }), let socket = sockets.latestTask() {
                    socket.emitReceiveSuccess(.data(GatewayWebSocketTestSupport.okResponseData(
                        id: id, payload: #"{"value":42}"#)))
                }
                #expect(await gateway.currentRoute() == route)
            }
        }
    }

    @Test func `a refused side chat lookup is an error and not an empty list`() async throws {
        let refuses = Mutex(true)
        let sockets = GatewayTestWebSocketSession {
            GatewayTestWebSocketTask(sendHook: { socket, message, index in
                guard index > 0 else { return }
                let id = try #require(GatewayWebSocketTestSupport.requestID(from: message))
                let response = refuses.withLock { $0 }
                    ? Data(#"""
                    {"type":"res","id":"\#(id)","ok":false,"error":{"code":"UNAVAILABLE","message":"Busy"}}
                    """#.utf8)
                    : GatewayWebSocketTestSupport.okResponseData(id: id, payload: #"{"sessions":[]}"#)
                socket.emitReceiveSuccess(.data(response))
            })
        }
        try await self.withGateway(sockets) { gateway in
            let route = try #require(await gateway.currentRoute())
            await #expect(throws: GatewayResponseError.self) {
                try await ChatSideChat.findExisting(parentKey: "main", on: gateway, route: route)
            }
            refuses.withLock { $0 = false }
            #expect(try await ChatSideChat.findExisting(parentKey: "main", on: gateway, route: route).isEmpty)
        }
    }

    private func withGateway(
        _ sockets: GatewayTestWebSocketSession,
        _ body: (GatewayNodeSession) async throws -> Void) async throws
    {
        let gateway = GatewayNodeSession()
        var options = GatewayWebSocketTestSupport.identityFreeOperatorConnectOptions
        options.allowStoredDeviceAuth = false
        try await gateway.connect(
            url: #require(URL(string: "ws://typed-gateway.example.invalid")),
            credentials: .init(),
            connectOptions: options,
            sessionBox: WebSocketSessionBox(session: sockets),
            onConnected: {},
            onDisconnected: { _ in },
            onInvoke: { BridgeInvokeResponse(id: $0.id, ok: true) })
        do {
            try await body(gateway)
            await gateway.disconnect()
        } catch {
            await gateway.disconnect()
            throw error
        }
    }
}
