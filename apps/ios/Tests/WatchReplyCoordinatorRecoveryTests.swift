import Foundation
import OpenClawChatUI
import OpenClawKit
import Synchronization
import Testing
@testable import OpenClaw

struct WatchReplyCoordinatorRecoveryTests {
    enum Interruption: CaseIterable {
        case none, appClosed, commandCutOff, appClosedOnOlderGateway, appClosedWithoutRouting, connectionLost
        case targetChanged
    }

    @MainActor
    @Test(arguments: Interruption.allCases)
    func `an interrupted Watch message is sent again with its own ID`(_ interruption: Interruption) async throws {
        let fixture = try await WatchDeliveryFixture()
        do {
            let body: OpenClawWatchChatDeliveryBody = switch interruption {
            case .none: .chat(text: "Hello")
            case .commandCutOff: .chat(text: " ! date")
            default: .quickReply(promptId: "issued-prompt", actionId: "done", actionLabel: nil, note: nil)
            }
            let command = fixture.command(body: body)
            let now = WatchMessagingPayloadCodec.nowMs()
            _ = try await fixture.journal.admit(command, nowMs: now, destination: .phone)
            if ![.none, .connectionLost, .targetChanged].contains(interruption) {
                _ = try #require(try await fixture.journal.claim(command, nowMs: now))
            }
            let sent = Mutex([String]())
            let catalogReads = Mutex(0)
            let makeSocket = { @Sendable in GatewayTestWebSocketTask(sendHook: { socket, message, _ in
                let data: Data = switch message {
                case let .data(value): value
                case let .string(value): Data(value.utf8)
                @unknown default: Data()
                }
                let frame = try #require(JSONSerialization.jsonObject(with: data) as? [String: Any])
                let payload: [String: Any]
                switch frame["method"] as? String {
                case "agents.list":
                    catalogReads.withLock { $0 += 1 }
                    payload = ["scope": "per-sender", "mainKey": "main", "defaultId": "main", "agents": []]
                case "chat.send":
                    let params = try #require(frame["params"] as? [String: Any])
                    let id = try #require(params["idempotencyKey"] as? String)
                    let attempt = sent.withLock { $0.append(id)
                        return $0.count
                    }
                    #expect(params["expectedSessionRoutingContract"] as? String
                        == command.context.sessionRoutingContract)
                    if interruption == .connectionLost, attempt == 1 {
                        socket.emitReceiveFailure()
                        return
                    }
                    if interruption == .targetChanged {
                        let refusal: [String: Any] = try [
                            "type": "res", "id": #require(frame["id"] as? String), "ok": false,
                            "error": [
                                "code": "INVALID_REQUEST", "message": "Target changed",
                                "details": ["reason": OpenClawChatSessionRoutingContract.changedErrorReason],
                            ],
                        ]
                        try socket.emitReceiveSuccess(.data(JSONSerialization.data(withJSONObject: refusal)))
                        return
                    }
                    let replay: [Interruption: String] = [.connectionLost: "accepted", .appClosed: "completed"]
                    payload = ["runId": id, "status": replay[interruption] ?? "ok"]
                default:
                    return
                }
                let response: [String: Any] = try [
                    "type": "res", "id": #require(frame["id"] as? String), "ok": true, "payload": payload,
                ]
                try socket.emitReceiveSuccess(.data(JSONSerialization.data(withJSONObject: response)))
            }, receiveHook: { socket, index in
                if index == 0 { return .data(GatewayWebSocketTestSupport.connectChallengeData()) }
                let capabilities: [GatewayServerCapability] = switch interruption {
                case .appClosedWithoutRouting: []
                case .appClosedOnOlderGateway: [.chatSendRoutingContract]
                default: [.chatSendRoutingContract, .chatInputCustody]
                }
                return .data(GatewayWebSocketTestSupport.connectOkData(
                    id: socket.snapshotConnectRequestID() ?? "connect",
                    capabilities: capabilities.map(\.rawValue)))
            }) }
            var options = GatewayWebSocketTestSupport.identityFreeOperatorConnectOptions
            options.deviceAuthGatewayID = fixture.context.gatewayStableID
            options.allowStoredDeviceAuth = false
            try await fixture.gateway.connect(
                url: #require(URL(string: "ws://watch-recovery-test.invalid")),
                credentials: .init(),
                connectOptions: options,
                sessionBox: WebSocketSessionBox(session: GatewayTestWebSocketSession(taskFactory: makeSocket)),
                onConnected: {
                    await fixture.coordinator.resume(gatewayStableID: fixture.context.gatewayStableID)
                },
                onDisconnected: { _ in },
                onInvoke: { BridgeInvokeResponse(id: $0.id, ok: true) })
            await fixture.coordinator.resume(gatewayStableID: fixture.context.gatewayStableID)

            var entry: OpenClawWatchMessageEntry?
            for _ in 0..<1000 {
                entry = try await fixture.journal.entries().first
                if entry?.receipt?.terminal != nil || interruption == .none && !fixture.chatChanges.isEmpty { break }
                try await Task.sleep(for: .milliseconds(10))
            }
            let sends = switch interruption {
            case .none, .appClosed, .targetChanged: 1
            case .commandCutOff, .appClosedOnOlderGateway, .appClosedWithoutRouting: 0
            case .connectionLost: 2
            }
            #expect(sent.withLock { $0 } == Array(repeating: command.commandId, count: sends))
            #expect(catalogReads.withLock { $0 } == (interruption == .appClosedOnOlderGateway ? 1 : 0))
            switch (sends, entry?.receipt?.terminal?.outcome) {
            case (1, nil) where interruption == .none: #expect(fixture.chatChanges == [fixture.context])
            case (1, .failed("routing_changed", _)) where interruption == .targetChanged: break
            case (1..., .forwarded) where ![.none, .targetChanged].contains(interruption): break
            case (0, .uncertain): break
            default: Issue.record("unexpected outcome")
            }
        } catch {
            await fixture.close()
            throw error
        }
        await fixture.close()
    }

    @MainActor
    @Test func `recovery snapshot preserves phone work and excludes acknowledged Watch receipts`() async throws {
        let fixture = try await WatchDeliveryFixture()
        do {
            let queuedPhone = fixture.command()
            let terminalPhone = fixture.command()
            let terminalWatch = fixture.command()
            let acknowledgedWatch = fixture.command()
            let now = WatchMessagingPayloadCodec.nowMs()
            _ = try await fixture.journal.admit(queuedPhone, nowMs: now, destination: .phone)
            for (command, destination) in [
                (terminalPhone, OpenClawWatchMessageReceiptDestination.phone),
                (terminalWatch, .watch),
                (acknowledgedWatch, .watch),
            ] {
                _ = try await fixture.journal.admit(command, nowMs: now, destination: destination)
                let claim = try #require(try await fixture.journal.claim(command, nowMs: now))
                #expect(try await fixture.journal.recordTerminal(
                    claim, outcome: .uncertain(message: "Synthetic interruption"), nowMs: now) == .applied)
            }
            let receipt = try #require(try await fixture.journal.pendingReceipts().first {
                $0.commandId == acknowledgedWatch.commandId
            }?.receipt)
            let terminal = try #require(receipt.terminal)
            try await fixture.coordinator.acknowledge(.init(
                context: acknowledgedWatch.context,
                commandId: acknowledgedWatch.commandId,
                receiptId: terminal.receiptId))

            let snapshot = try await fixture.journal.recoverySnapshot()
            #expect(Set(snapshot.entries.map(\.commandId)) == Set([
                queuedPhone.commandId, terminalPhone.commandId, terminalWatch.commandId, acknowledgedWatch.commandId,
            ]))
            #expect(snapshot.pendingReceipts.map(\.commandId) == [terminalWatch.commandId])
            let phone = try #require(snapshot.entries.first { $0.commandId == queuedPhone.commandId })
            #expect(phone.phase == .queued)
            #expect(phone.destination == .phone)
        } catch {
            await fixture.close()
            throw error
        }
        await fixture.close()
    }
}
