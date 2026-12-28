import Foundation
import Observation
import OpenClawProtocol
import SwiftUI
import XCTest
@testable import OpenClaw
@testable import OpenClawChatUI
@testable import OpenClawKit

private actor ChatSendHydrationGateway {
    private struct SentMessage {
        let id: String
        let text: String
        let runID: String
        let sessionKey: String
        let timestamp: Double
    }

    enum OpeningHistory: CaseIterable {
        case bundled, unavailable, unsupported, legacy, offsetOnly, active, oversized
    }

    private let openingHistory: OpeningHistory?
    private(set) var subscriptionReads = 0
    private(set) var bundledHistoryMaxBytes: [Int] = []
    private var releaseStarted: XCTestExpectation?
    private var heldRelease: (GatewayTestWebSocketTask, String)?
    private var omitsConfig = false
    private var agentsStarted: XCTestExpectation?
    private var heldAgents: (GatewayTestWebSocketTask, String)?
    private var agentIDs: [String] = []

    private var defaultID: String?
    private var profile: String?
    private(set) var rosterReads = 0

    func setProfile(_ profile: String) {
        self.profile = profile
    }

    func setAgentIDs(_ ids: [String], defaultID: String? = nil) {
        self.defaultID = defaultID
        self.agentIDs = ids
    }

    private var holdNextHealth = false
    private var healthReleased = false
    private var heldHealth: (GatewayTestWebSocketTask, String)?
    private var healthEntered: CheckedContinuation<Void, Never>?
    private var messages: [SentMessage] = []
    private let acknowledgesStartedRun: Bool
    private var runCompleted = false
    private var heldRunWaits: [(GatewayTestWebSocketTask, String)] = []
    private var runWaitEntered: CheckedContinuation<Void, Never>?
    private let initialHistory: String?
    private let reportsHistoryIdentity: Bool
    private var historyRefusalsRemaining = 0
    private(set) var historyReads = 0
    private(set) var historyCursors: [String] = []
    private(set) var historyMaxBytes: [Int?] = []
    private var holdNextHistory = false
    private var heldHistory: (GatewayTestWebSocketTask, String, [String: Any])?
    private var historyEntered: CheckedContinuation<Void, Never>?

    init(
        acknowledgesStartedRun: Bool = false,
        initialHistory: String? = nil,
        reportsHistoryIdentity: Bool = true,
        openingHistory: OpeningHistory? = nil)
    {
        self.openingHistory = openingHistory
        self.acknowledgesStartedRun = acknowledgesStartedRun
        self.initialHistory = initialHistory
        self.reportsHistoryIdentity = reportsHistoryIdentity
    }

    private var receiptStarted: XCTestExpectation?
    private var followUpSent: XCTestExpectation?

    func holdReceipt(_ started: XCTestExpectation, followUp: XCTestExpectation) {
        self.receiptStarted = started
        self.followUpSent = followUp
    }

    func resumeReceipt() throws {
        let (socket, id, payload) = try XCTUnwrap(self.heldHistory)
        self.heldHistory = nil
        try self.respond(socket: socket, id: id, payload: payload)
    }

    func refuseHistoryReads(_ count: Int) {
        self.historyRefusalsRemaining = count
    }

    func holdNextRelease(_ started: XCTestExpectation) {
        self.releaseStarted = started
    }

    func failHeldRelease() throws {
        let (socket, id) = try XCTUnwrap(self.heldRelease)
        self.heldRelease = nil
        let frame: [String: Any] = [
            "type": "res", "id": id, "ok": false,
            "error": ["code": "UNAVAILABLE", "message": "Previous chat unavailable"],
        ]
        try socket.emitReceiveSuccess(.data(JSONSerialization.data(withJSONObject: frame)))
    }

    func armHistory() {
        self.holdNextHistory = true
    }

    func waitForHeldHistory() async {
        if self.heldHistory != nil { return }
        await withCheckedContinuation { self.historyEntered = $0 }
    }

    func releaseHistory(text: String? = nil) throws {
        guard let (socket, id, held) = self.heldHistory else { return }
        self.heldHistory = nil
        var payload = held
        payload["messages"] = text.map { [["role": "assistant", "content": [["type": "text", "text": $0]]]] } ?? []
        try self.respond(socket: socket, id: id, payload: payload)
    }

    private func respondToAgents(socket: GatewayTestWebSocketTask, id: String) throws {
        if let agentsStarted {
            self.heldAgents = (socket, id)
            agentsStarted.fulfill()
            self.agentsStarted = nil
            return
        }
        self.rosterReads += 1
        try self.respond(socket: socket, id: id, payload: [
            "scope": "per-sender", "mainKey": "main", "defaultId": self.defaultID ?? self.agentIDs.first ?? "main",
            "agents": self.agentIDs.map { ["id": $0, "name": $0] },
        ])
    }

    func holdNextAgents(_ started: XCTestExpectation) {
        self.agentsStarted = started
    }

    func setOmitsConfig(_ omits: Bool) {
        self.omitsConfig = omits
    }

    func releaseAgents() throws {
        let (socket, id) = try XCTUnwrap(self.heldAgents)
        self.heldAgents = nil
        try self.respond(socket: socket, id: id, payload: [
            "scope": "per-sender", "mainKey": "main", "defaultId": "research", "agents": [],
        ])
    }

    func armHealth() {
        self.holdNextHealth = true
    }

    func waitForHeldHealth() async {
        if self.heldHealth != nil { return }
        await withCheckedContinuation { self.healthEntered = $0 }
    }

    func releaseHealth(ok: Bool = true) throws {
        self.healthReleased = true
        guard let (socket, id) = self.heldHealth else { return }
        self.heldHealth = nil
        try self.respond(socket: socket, id: id, payload: ["ok": ok])
    }

    func sentTexts() -> [String] {
        self.messages.map(\.text)
    }

    func waitForRunObservation() async {
        if !self.heldRunWaits.isEmpty { return }
        await withCheckedContinuation { self.runWaitEntered = $0 }
    }

    func completeRun() throws {
        self.runCompleted = true
        let waits = self.heldRunWaits
        self.heldRunWaits = []
        for (socket, id) in waits {
            try self.respond(socket: socket, id: id, payload: ["status": "completed"])
        }
    }

    func receive(socket: GatewayTestWebSocketTask, message: URLSessionWebSocketTask.Message) throws {
        let data: Data = switch message {
        case let .data(value): value
        case let .string(value): Data(value.utf8)
        @unknown default: throw URLError(.cannotParseResponse)
        }
        let frame = try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: Any])
        let method = try XCTUnwrap(frame["method"] as? String)
        if method == "connect" { return }
        let id = try XCTUnwrap(frame["id"] as? String)
        let params = frame["params"] as? [String: Any] ?? [:]
        var payload: [String: Any]
        switch method {
        case "health":
            if self.holdNextHealth {
                self.holdNextHealth = false
                self.heldHealth = (socket, id)
                self.healthEntered?.resume()
                self.healthEntered = nil
                return
            }
            payload = ["ok": self.healthReleased]
        case "sessions.messages.unsubscribe" where self.releaseStarted != nil:
            self.heldRelease = (socket, id)
            self.releaseStarted?.fulfill()
            self.releaseStarted = nil
            return
        case "sessions.messages.subscribe":
            try self.respondToSubscription(socket: socket, id: id, params: params)
            return
        case "chat.history":
            try self.respondToHistory(socket: socket, id: id, params: params)
            return
        case "chat.send":
            let text = try XCTUnwrap(params["message"] as? String)
            let runID = try XCTUnwrap(params["idempotencyKey"] as? String)
            self.messages.append(SentMessage(
                id: UUID().uuidString,
                text: text,
                runID: runID,
                sessionKey: Self.sessionKey(params),
                timestamp: Date().timeIntervalSince1970 * 1000))
            if self.messages.count == 2 { self.followUpSent?.fulfill() }
            payload = ["runId": runID, "status": self.acknowledgesStartedRun ? "started" : "ok"]
        case "agent.wait":
            if !self.runCompleted {
                self.heldRunWaits.append((socket, id))
                self.runWaitEntered?.resume()
                self.runWaitEntered = nil
                return
            }
            payload = ["status": "completed"]
        case "sessions.list":
            payload = ["sessions": []]
        case "models.list":
            payload = ["models": []]
        case "config.get":
            payload = self.omitsConfig ? [:] : ["config": ["session": ["scope": "per-sender", "mainKey": "main"]]]
        case "users.self":
            payload = self.profile.map { ["profile": ["id": $0]] } ?? [:]
        case "agents.list":
            try self.respondToAgents(socket: socket, id: id)
            return
        case "question.list":
            payload = ["questions": []]
        default:
            payload = [:]
        }
        try self.respond(socket: socket, id: id, payload: payload)
    }

    private func respondToSubscription(
        socket: GatewayTestWebSocketTask, id: String, params: [String: Any]) throws
    {
        self.subscriptionReads += 1
        if let openingOptions = params["initialHistory"] as? [String: Any] {
            self.bundledHistoryMaxBytes.append(openingOptions["maxBytes"] as? Int ?? 0)
        }
        var payload: [String: Any] = ["subscribed": true]
        if params["includeApprovals"] as? Bool == true {
            payload["approvalReplay"] = ["participantApprovals": [["id": "opening-approval"]]]
        }
        if let cursor = (params["initialHistory"] as? [String: Any])?["cursor"] as? String {
            payload["key"] = try XCTUnwrap(params["key"] as? String)
            var history: [String: Any] = cursor == "rewritten"
                ? ["kind": "reset"] : ["kind": "delta", "messages": [], "deltaCursor": "tip"]
            if cursor == "crowded" {
                let budget = (params["initialHistory"] as? [String: Any])?["maxBytes"] as? Int ?? 512 * 1024
                history["inFlightRun"] = ["runId": "run-a", "text": budget < 512 * 1024 ? "" : "Still writing"]
            }
            payload["initialHistory"] = ["ok": true, "payload": history] as [String: Any]
        } else if let openingHistory, params["initialHistory"] != nil {
            switch openingHistory {
            case .bundled, .active:
                let key = try XCTUnwrap(params["key"] as? String)
                payload["key"] = key
                var history: [String: Any] = [
                    "sessionKey": key, "sessionId": "readiness-session", "deltaCursor": "opening-tip",
                    "hasMore": true, "olderCursor": "opening-older",
                    "messages": self.historyMessages(sessionKey: "agent:main:main"),
                ]
                if openingHistory == .active {
                    history["hasMore"] = false
                    history.removeValue(forKey: "olderCursor")
                    history["inFlightRun"] = ["runId": "active-opening-run", "text": ""]
                }
                payload["initialHistory"] = ["ok": true, "payload": history] as [String: Any]
            case .offsetOnly, .oversized:
                let key = try XCTUnwrap(params["key"] as? String)
                payload["key"] = key
                payload["initialHistory"] = ["ok": true, "payload": self.clippedOpeningHistory(sessionKey: key)]
            case .unavailable:
                payload["initialHistory"] = ["ok": false, "error": ["code": "UNAVAILABLE"]] as [String: Any]
            case .unsupported, .legacy:
                let frame: [String: Any] = ["type": "res", "id": id, "ok": false, "error": [
                    "code": "INVALID_REQUEST",
                    "message": "invalid sessions.messages.subscribe params: " +
                        "at root: unexpected property 'initialHistory'",
                ]]
                try socket.emitReceiveSuccess(.data(JSONSerialization.data(withJSONObject: frame)))
                return
            }
        }
        try self.respond(socket: socket, id: id, payload: payload)
    }

    private func respondToHistory(socket: GatewayTestWebSocketTask, id: String, params: [String: Any]) throws {
        self.historyReads += 1
        if let cursor = params["cursor"] as? String { self.historyCursors.append(cursor) }
        self.historyMaxBytes.append(params["maxBytes"] as? Int)
        if self.openingHistory == .legacy, params["maxBytes"] != nil {
            try socket.emitReceiveSuccess(.data(GatewayWebSocketTestSupport.errorResponseData(
                id: id,
                code: "INVALID_REQUEST",
                message: "invalid chat.history params: at root: unexpected property 'maxBytes'",
                details: [:])))
            return
        }
        if self.openingHistory == .offsetOnly || self.openingHistory == .oversized, params["maxBytes"] != nil {
            try self.respond(
                socket: socket, id: id, payload: self.clippedOpeningHistory(sessionKey: Self.sessionKey(params)))
            return
        }
        if self.historyRefusalsRemaining > 0 {
            self.historyRefusalsRemaining -= 1
            let frame: [String: Any] = [
                "type": "res", "id": id, "ok": false,
                "error": [
                    "code": "UNAVAILABLE", "message": "Session run changed while reading history",
                    "retryable": true, "retryAfterMs": 1,
                ],
            ]
            try socket.emitReceiveSuccess(.data(JSONSerialization.data(withJSONObject: frame)))
            return
        }
        var payload: [String: Any] = [
            "sessionKey": params["sessionKey"] as? String ?? "main",
            "sessionId": "readiness-session",
            "messages": self.historyMessages(sessionKey: Self.sessionKey(params)),
        ]
        if self.reportsHistoryIdentity {
            payload["sessionInfo"] = [
                "key": Self.sessionKey(params),
                "agentId": OpenClawChatSessionKey.agentID(from: Self.sessionKey(params)) ?? "main",
            ]
        }
        if self.openingHistory == .active {
            payload["inFlightRun"] = [
                "runId": "active-opening-run", "text": params["maxBytes"] == nil ? "Buffered reply" : "",
            ]
        }
        if self.acknowledgesStartedRun, let message = self.messages.last {
            var info = payload["sessionInfo"] as? [String: Any] ?? [:]
            info["hasActiveRun"] = !self.runCompleted
            payload["sessionInfo"] = info
            if !self.runCompleted {
                payload["inFlightRun"] = ["runId": message.runID, "text": ""]
            }
        }
        if let receiptStarted, let first = self.messages.first, params["inputRunIds"] as? [String] == [first.runID] {
            self.receiptStarted = nil
            self.heldHistory = (socket, id, payload)
            receiptStarted.fulfill()
            return
        }
        if self.holdNextHistory {
            self.holdNextHistory = false
            self.heldHistory = (socket, id, payload)
            self.historyEntered?.resume()
            self.historyEntered = nil
            return
        }
        try self.respond(socket: socket, id: id, payload: payload)
    }

    private func clippedOpeningHistory(sessionKey: String) -> [String: Any] {
        let oversized = self.openingHistory == .oversized
        var message: [String: Any] = [
            "role": "assistant", "content": [["type": "text", "text": "Recent reply"]],
        ]
        if oversized { message["__openclaw"] = ["truncated": true, "reason": "oversized"] }
        var payload: [String: Any] = ["sessionKey": sessionKey, "hasMore": !oversized, "messages": [message]]
        if !oversized { payload["nextOffset"] = 32 }
        return payload
    }

    private func respond(socket: GatewayTestWebSocketTask, id: String, payload: [String: Any]) throws {
        let frame: [String: Any] = ["type": "res", "id": id, "ok": true, "payload": payload]
        try socket.emitReceiveSuccess(.data(JSONSerialization.data(withJSONObject: frame)))
    }

    private static func sessionKey(_ params: [String: Any]) -> String {
        let key = params["sessionKey"] as? String ?? "main"
        // The Gateway's default main alias and its explicit agent key are the same conversation.
        return key == "main" ? "agent:\(params["agentId"] as? String ?? "main"):main" : key
    }

    private func historyMessages(sessionKey: String) -> [[String: Any]] {
        guard !self.acknowledgesStartedRun || self.runCompleted else { return [] }
        if let initialHistory, sessionKey == "agent:main:main" {
            return [["role": "assistant", "content": [["type": "text", "text": initialHistory]]]]
        }
        return self.messages.filter { $0.sessionKey == sessionKey }.flatMap { message in
            let user: [String: Any] = [
                "id": message.id,
                "role": "user",
                "content": [["type": "text", "text": message.text]],
                "idempotencyKey": message.runID + ":user",
                "timestamp": message.timestamp,
            ]
            guard self.acknowledgesStartedRun else { return [user] }
            let assistant: [String: Any] = [
                "role": "assistant",
                "content": [["type": "text", "text": "Completed the requested turn"]],
                "timestamp": message.timestamp + 1,
            ]
            return [user, assistant]
        }
    }
}

@MainActor
final class ChatSendHydrationTests: XCTestCase {
    private enum TranscriptTransition: CaseIterable {
        case hydration, differentAgent, differentAccount, differentGateway
        case unknownHistory, unresolvedRouting, rapidSwitch, pendingAttachment
    }

    func testHydrationRetainsOnlyProvenConversationWhileReplacementHistoryWaits() async throws {
        for transition in TranscriptTransition.allCases where transition != .rapidSwitch {
            try await self.checkTranscriptHandoff(transition)
        }
    }

    func testOpeningChatConsumesHistoryOnlyFromANewSuccessfulSubscription() async throws {
        for outcome in ChatSendHydrationGateway.OpeningHistory.allCases {
            for approvals in [false, true] {
                try await self.checkOpeningChat(outcome: outcome, approvals: approvals)
            }
        }
    }

    func testReturningToAChatReadsTheCursorAnswerFromTheSubscription() async throws {
        for (cursor, kind, reply) in [
            ("current", "delta", nil), ("rewritten", "reset", nil), ("crowded", "delta", "Still writing"),
        ] as [(String, String, String?)] {
            let fixture = ChatSendHydrationGateway(initialHistory: "Stored reply", openingHistory: .bundled)
            let gateway = try await self.connectOpeningChat(fixture, approvals: false)
            let transport = IOSGatewayChatTransport(gateway: gateway)
            let read = try await transport.subscribeWithOpeningPage(sessionKey: "agent:main:main", cursor: cursor)
            let page = try await XCTUnwrap(read)()
            XCTAssertEqual(page?.kind, kind)
            XCTAssertEqual(page?.inFlightRun?.text, reply)
            let historyReads = await fixture.historyReads
            XCTAssertEqual(historyReads, 0)
            await gateway.disconnect()
        }
    }

    func testOpeningHistoryDoesNotWaitForThePreviousChatToRelease() async throws {
        for (opening, reads) in [(ChatSendHydrationGateway.OpeningHistory.bundled, 0), (.unsupported, 1)] {
            let fixture = ChatSendHydrationGateway(initialHistory: "Stored reply", openingHistory: opening)
            let gateway = try await self.connectOpeningChat(fixture, approvals: false)
            let transport = IOSGatewayChatTransport(gateway: gateway)
            try await transport.setActiveSessionKey("agent:main:previous")
            let release = expectation(description: "Previous chat is being released")
            await fixture.holdNextRelease(release)
            let model = OpenClawChatViewModel(sessionKey: "main", transport: transport)
            model.load()
            let opened = expectation(description: "New chat shows its history while release is pending")
            let observer = Task {
                await model.bootstrapTask?.value
                opened.fulfill()
            }
            await self.fulfillment(of: [release, opened], timeout: 3)
            XCTAssertEqual(model.messages.flatMap { $0.content.compactMap(\.text) }, ["Stored reply"])
            try await fixture.failHeldRelease()
            await observer.value
            let standalone = await fixture.historyReads
            XCTAssertEqual(standalone, reads)
            model.detachTransport()
            await gateway.disconnect()
        }
    }

    func testTokenlessHomeSendWaitsForItsOwner() async throws {
        for bare in [true, false] {
            try await self.checkColdReply(parked: false, profile: "owner", bare: bare)
            try await self.checkColdReply(parked: false, profile: "replacement", bare: bare)
        }
    }

    func testTokenlessHomeRetryWaitsForItsOwner() async throws {
        for bare in [true, false] {
            try await self.checkColdReply(parked: true, profile: "owner", bare: bare)
            try await self.checkColdReply(parked: true, profile: "replacement", bare: bare)
        }
    }

    func testTokenlessHomeWithoutAnyProfileCanReplyAfterList() async throws {
        try await self.checkColdReply(parked: false, profile: nil, bare: false)
    }

    func testBoundHomeSendWaitsForItsOwner() async throws {
        try await self.checkBoundReplies(parked: false)
    }

    func testBoundHomeRetryWaitsForItsOwner() async throws {
        try await self.checkBoundReplies(parked: true)
    }

    func testBoundHomeWithoutAnyProfileCanReplyAfterList() async throws {
        try await self.checkColdReply(parked: false, profile: nil, bare: false, bound: true)
    }

    private func checkBoundReplies(parked: Bool) async throws {
        for bare in [true, false] {
            for profile in ["owner", "replacement"] {
                try await self.checkColdReply(parked: parked, profile: profile, bare: bare, bound: true)
                try await self.checkColdReply(parked: parked, profile: profile, bare: bare, bound: true, reopened: true)
            }
        }
    }

    private func checkColdReply(
        parked: Bool, profile: String?, bare: Bool, bound: Bool = false, reopened: Bool = false) async throws
    {
        let app = NodeAppModel()
        let gatewayID = "cold-reply-" + UUID().uuidString
        let deviceID = DeviceIdentityStore.loadOrCreate().deviceId
        if bound {
            DeviceAuthStore.storeToken(
                deviceId: deviceID, role: "operator", token: UUID().uuidString, gatewayID: gatewayID)
        }
        defer {
            if bound { DeviceAuthStore.clearToken(deviceId: deviceID, role: "operator", gatewayID: gatewayID) }
        }
        app.connectedGatewayID = gatewayID
        let binding = app.sidebarCredentialBinding
        XCTAssertEqual(binding != nil, bound)
        let prepared = await app.prepareClientDatabases()
        let databases = try XCTUnwrap(prepared)
        let owner = app.chatPresentation
        defer {
            owner.viewModel?.detachTransport()
            app.voiceWake.stop()
            GatewaySettingsStore.clearGatewayChatSelection(stableID: gatewayID)
            try? databases.removeGatewayData(gatewayID: gatewayID)
        }
        let defaultID = bare && !reopened ? "bravo" : "alpha"
        let base = reopened ? "reopened" : "main"
        let deliveryKey = "agent:bravo:\(base)"
        let key = bare ? base : deliveryKey
        let route = try XCTUnwrap(OpenClawChatSessionRoutingIdentity(
            scope: "per-sender", mainSessionKey: "main", defaultAgentID: defaultID))
        let savedProfile = profile == nil ? nil : "owner"
        try databases.saveSessionRoutingState(
            gatewayID: gatewayID,
            identity: route,
            roster: .connectionLocal(profileID: savedProfile, credentialBinding: binding, homeAgentID: "bravo"))
        let store = databases.store(gatewayID: gatewayID)
        if parked {
            let command = OpenClawChatOutboxCommand(
                id: "refused",
                sessionKey: key,
                deliverySessionKey: deliveryKey,
                routingContract: route.contract,
                agentID: "bravo",
                text: "First",
                thinking: "off",
                createdAt: Date().timeIntervalSince1970,
                status: .failed,
                retryCount: 3,
                lastError: "Refused")
            let saved = await store.enqueueCommand(command)
            XCTAssertTrue(saved)
        }
        await app.restoreChatSessionRoutingIdentityIfNeeded()
        if reopened {
            app.openChat(sessionKey: key, preview: .init(key: key, agentId: "bravo"))
        }
        owner.sync(appModel: app)
        let chat = try XCTUnwrap(owner.viewModel)
        await chat.bootstrapTask?.value
        await chat.composerDraftSync.load?.value
        if parked { await chat.restoreOutboxMessages(session: chat.currentSessionSnapshot())?.value }
        XCTAssertEqual(app.sidebarCredentialBinding, binding)
        if !bound { XCTAssertNil(app.sidebarCredentialBinding) }
        XCTAssertNil(app.sidebarProfileID)
        XCTAssertEqual(chat.sessionKey, key)
        XCTAssertTrue(app.allowsChatSubmission(in: chat))
        let actions = chat.messages.first.flatMap { ChatUserSendPresentation(message: $0, viewModel: chat)?.actions }
        let offlineRetry = actions?.retryAction(allowing: app.chatRetryAuthorization)
        if parked {
            XCTAssertNotNil(offlineRetry)
        } else {
            chat.input = "Reply for Bravo"
            XCTAssertTrue(chat.canSend)
        }
        let original = await store.loadCommands()
        XCTAssertEqual(original.map(\.status), parked ? [.failed] : [])
        let fixture = ChatSendHydrationGateway()
        await fixture.setAgentIDs(["bravo"], defaultID: defaultID)
        let gateway = try await self.connectOpeningChat(
            fixture, approvals: false, outboxID: gatewayID, gateway: app.operatorSession, supportsProfile: true)
        app.apply(.connected(.init()), to: .operator, route: nil)
        XCTAssertFalse(app.allowsChatSubmission(in: chat))
        XCTAssertNil(app.chatRetryAuthorization(in: chat))
        func tryAgain(_ actions: ChatOutboxMessageActions, allowed: Bool) async {
            let retry = actions.retryAction(allowing: app.chatRetryAuthorization)
            XCTAssertEqual(retry != nil, allowed)
            guard let retry else { return }
            chat.errorText = nil
            retry()
            await ChatSendHydrationObservation.wait {
                chat.outboxState(for: actions.messageID) != .failed(reason: "Refused") || chat.errorText != nil
            }
        }
        func checkBlockedActions() async throws {
            if parked {
                let actions = try XCTUnwrap(actions)
                offlineRetry?()
                await tryAgain(actions, allowed: false)
                XCTAssertTrue(chat.canEditOutboxMessage(actions.messageID))
                XCTAssertEqual(chat.outboxState(for: actions.messageID), .failed(reason: "Refused"))
                XCTAssertFalse(actions.state.preventsDeletion)
            } else {
                let enabled = app.allowsChatSubmission(in: chat)
                let composer = OpenClawChatComposer(
                    viewModel: chat,
                    style: .standard,
                    showsSessionSwitcher: false,
                    userAccent: nil,
                    composerChrome: .clean,
                    isComposerEnabled: enabled,
                    isAttachmentInputEnabled: enabled,
                    messagePlaceholder: nil,
                    talkControl: nil,
                    dictationControl: nil,
                    voiceNoteControl: nil,
                    resolveInputModel: owner.composerModelResolver())
                composer.sendDraftIfEnabled()
                await chat.composerDraftSync.send?.value
                XCTAssertEqual(chat.input, "Reply for Bravo")
            }
            let pending = await store.loadCommands()
            let sent = await fixture.sentTexts()
            XCTAssertEqual(pending, original)
            XCTAssertTrue(sent.isEmpty)
        }
        if profile != nil { try await checkBlockedActions() }
        await app.refreshGatewayOverviewIfConnected()
        guard let profile else {
            owner.sync(appModel: app)
            XCTAssertNil(app.sidebarProfileID)
            XCTAssertFalse(app.showsGatewayAgentRosterRetry)
            XCTAssertTrue(owner.viewModel === chat)
            XCTAssertTrue(app.allowsChatSubmission(in: chat))
            await chat.send()?.value
            let queued = await store.loadCommands()
            XCTAssertEqual(queued.map(\.deliverySessionKey), ["agent:bravo:main"])
            return await gateway.disconnect()
        }
        for attempt in 1...2 {
            if attempt == 2 { await app.refreshSidebarAgentRoster() }
            owner.sync(appModel: app)
            let reads = await fixture.rosterReads
            XCTAssertEqual(reads, attempt)
            XCTAssertNil(app.sidebarProfileID)
            XCTAssertTrue(app.showsGatewayAgentRosterRetry)
            XCTAssertEqual(app.canStartNewChat, reopened)
            XCTAssertTrue(owner.viewModel === chat)
            XCTAssertEqual(chat.sessionKey, key)
            XCTAssertEqual(app.chatDeliveryAgentId, "bravo")
            XCTAssertFalse(app.allowsChatSubmission(in: chat))
            XCTAssertNil(app.chatRetryAuthorization(in: chat))
            try await checkBlockedActions()
        }
        await fixture.setProfile(profile)
        await app.refreshSidebarAgentRoster()
        owner.sync(appModel: app)
        XCTAssertEqual(app.sidebarProfileID, profile)
        XCTAssertFalse(app.showsGatewayAgentRosterRetry)
        XCTAssertEqual(app.chatSessionKey, reopened && profile != "owner" ? "agent:bravo:main" : key)
        XCTAssertEqual(app.chatDeliveryAgentId, "bravo")
        let recovered = await store.loadCommands()
        XCTAssertEqual(recovered, original)
        if profile == "owner" {
            XCTAssertTrue(owner.viewModel === chat)
            XCTAssertTrue(app.allowsChatSubmission(in: chat))
            if parked {
                try await tryAgain(XCTUnwrap(actions), allowed: true)
                XCTAssertNil(chat.errorText)
            } else {
                XCTAssertEqual(chat.input, "Reply for Bravo")
                await chat.send()?.value
            }
            let queued = await store.loadCommands()
            XCTAssertEqual(queued.map(\.status), [.queued])
            XCTAssertEqual(queued.map(\.text), [parked ? "First" : "Reply for Bravo"])
            XCTAssertEqual(queued.map(\.sessionKey), [key])
            XCTAssertEqual(queued.map(\.agentID), ["bravo"])
            XCTAssertEqual(queued.map(\.deliverySessionKey), [deliveryKey])
        } else {
            let replacement = try XCTUnwrap(owner.viewModel)
            XCTAssertTrue(replacement !== chat)
            XCTAssertFalse(app.allowsChatSubmission(in: chat))
            XCTAssertNil(app.chatRetryAuthorization(in: chat))
            XCTAssertTrue(app.allowsChatSubmission(in: replacement))
            offlineRetry?()
            let unchanged = await store.loadCommands()
            XCTAssertEqual(unchanged, original)
            if reopened {
                await replacement.bootstrapTask?.value
                await replacement.composerDraftSync.load?.value
                XCTAssertTrue(replacement.input.isEmpty)
                XCTAssertTrue(replacement.outboxStatesByMessageID.isEmpty)
            }
        }
        await gateway.disconnect()
    }

    func testMountedBareHomeRestoresSubmissionAndRetryWhenDefaultReturns() async throws {
        let app = NodeAppModel()
        let gatewayID = "empty-home-" + UUID().uuidString
        app.connectedGatewayID = gatewayID
        let prepared = await app.prepareClientDatabases()
        let databases = try XCTUnwrap(prepared)
        let owner = app.chatPresentation
        defer {
            owner.viewModel?.detachTransport()
            app.voiceWake.stop()
            GatewaySettingsStore.clearGatewayChatSelection(stableID: gatewayID)
            try? databases.removeGatewayData(gatewayID: gatewayID)
        }
        let fixture = ChatSendHydrationGateway()
        let gateway = try await self.connectOpeningChat(
            fixture, approvals: false, outboxID: gatewayID, gateway: app.operatorSession)
        app.apply(.connected(.init()), to: .operator, route: nil)
        await app.refreshGatewayOverviewIfConnected()
        let store = try XCTUnwrap(app.makeChatOfflineStore())
        let failed = OpenClawChatOutboxCommand(
            id: "refused", sessionKey: "main", deliverySessionKey: "agent:main:main",
            routingContract: "per-sender|main|main", agentID: "main", text: "First", thinking: "off",
            createdAt: Date().timeIntervalSince1970, status: .failed, retryCount: 3, lastError: "Refused")
        let enqueued = await store.enqueueCommand(failed)
        XCTAssertTrue(enqueued)
        owner.sync(appModel: app)
        let model = try XCTUnwrap(owner.viewModel)
        await model.bootstrapTask?.value
        await model.composerDraftSync.load?.value
        XCTAssertEqual(model.sessionKey, "main")
        XCTAssertEqual(app.newChatAgents?.count, 0)
        XCTAssertNil(app.chatDeliveryAgentId)
        XCTAssertFalse(app.allowsChatSubmission(in: model))
        XCTAssertNil(app.chatRetryAuthorization(in: model))
        model.input = "Second"

        func refresh(_ ids: [String]) async {
            let composer = owner.composerModelResolver()
            let input = model.input
            await fixture.setAgentIDs(ids)
            await app.refreshSidebarAgentRoster()
            owner.sync(appModel: app)
            await model.bootstrapTask?.value
            await model.composerDraftSync.load?.value
            XCTAssertTrue(owner.viewModel === model)
            XCTAssertTrue(composer() === model)
            XCTAssertEqual(model.input, input)
            XCTAssertEqual(app.newChatAgents?.map(\.id), ids)
        }

        await refresh(["main"])
        XCTAssertEqual(app.chatDeliveryAgentId, "main")
        XCTAssertEqual(model.currentSessionTarget.agentID, "main")
        XCTAssertTrue(app.allowsChatSubmission(in: model))
        let message = try XCTUnwrap(model.messages.first)
        let actions = try XCTUnwrap(ChatUserSendPresentation(message: message, viewModel: model)?.actions)
        let staleRetry = try XCTUnwrap(actions.retryAction(allowing: app.chatRetryAuthorization))
        await refresh([])
        XCTAssertFalse(app.allowsChatSubmission(in: model))
        XCTAssertNil(actions.retryAction(allowing: app.chatRetryAuthorization))
        staleRetry()
        let parked = await store.loadCommands()
        XCTAssertEqual(parked.map(\.status), [.failed])

        await refresh(["main"])
        XCTAssertTrue(app.allowsChatSubmission(in: model))
        let retry = try XCTUnwrap(actions.retryAction(allowing: app.chatRetryAuthorization))
        retry()
        await ChatSendHydrationObservation.wait {
            model.outboxState(for: message.id) != .failed(reason: "Refused") || model.errorText != nil
        }
        await model.send()?.value
        let queued = await store.loadCommands()
        XCTAssertEqual(queued.map(\.text), ["First", "Second"])
        XCTAssertEqual(queued.map(\.status), [.queued, .queued])
        XCTAssertEqual(queued.map(\.agentID), ["main", "main"])
        XCTAssertEqual(queued.map(\.deliverySessionKey), ["agent:main:main", "agent:main:main"])

        app.openChat(sessionKey: "agent:main:saved")
        await model.pendingCachedSelection?.task.value
        await model.bootstrapTask?.value
        await model.composerDraftSync.load?.value
        XCTAssertEqual(model.sessionKey, "agent:main:saved")
        model.input = "Other draft"
        await refresh([])
        XCTAssertTrue(app.allowsChatSubmission(in: model))
        await refresh(["main"])
        XCTAssertEqual(model.sessionKey, "agent:main:saved")
        await gateway.disconnect()
    }

    func testFocusedSecondHomeRetryNeedsTheCurrentConnectionLocalList() async throws {
        let app = NodeAppModel()
        let gatewayID = "retry-home-" + UUID().uuidString
        app.connectedGatewayID = gatewayID
        let prepared = await app.prepareClientDatabases()
        let databases = try XCTUnwrap(prepared)
        defer {
            app.voiceWake.stop()
            GatewaySettingsStore.clearGatewayChatSelection(stableID: gatewayID)
            try? databases.removeGatewayData(gatewayID: gatewayID)
        }
        let fixture = ChatSendHydrationGateway()
        await fixture.setAgentIDs(["alpha", "bravo"])
        let gateway = try await self.connectOpeningChat(
            fixture, approvals: false, outboxID: gatewayID, gateway: app.operatorSession)
        app.apply(.connected(.init()), to: .operator, route: nil)
        await app.refreshGatewayOverviewIfConnected()
        let key = "agent:bravo:main"
        app.openChat(sessionKey: key)
        XCTAssertEqual(app.activeAgentID, "alpha")
        XCTAssertEqual(app.chatDeliveryAgentId, "bravo")
        let store = try XCTUnwrap(app.makeChatOfflineStore())
        let route = "per-sender|main|alpha"
        let command = OpenClawChatOutboxCommand(
            id: "refused", sessionKey: key, deliverySessionKey: key, routingContract: route, agentID: "bravo",
            text: "Keep this", thinking: "off", createdAt: Date().timeIntervalSince1970,
            status: .failed, retryCount: 3, lastError: "Refused")
        let enqueued = await store.enqueueCommand(command)
        XCTAssertTrue(enqueued)
        let model = OpenClawChatViewModel(
            sessionKey: key, transport: IOSGatewayChatTransport(gateway: gateway), activeAgentId: "bravo",
            sessionRoutingContract: route, transcriptCache: store, outbox: store)
        defer { model.detachTransport() }
        model.syncComposerDraftKey()
        await model.composerDraftSync.load?.value
        await model.restoreOutboxMessages(session: model.currentSessionSnapshot())?.value
        let message = try XCTUnwrap(model.messages.first)
        let actions = try XCTUnwrap(ChatUserSendPresentation(message: message, viewModel: model)?.actions)
        let staleAction = try XCTUnwrap(actions.retryAction(allowing: app.chatRetryAuthorization))
        var stale = OpenClawChatOutboxRetryExpectation(
            attemptVersion: command.attemptVersion, retryCount: 3, lastError: "Refused")
        stale.homeRoster = await store.loadHomeRetryRoster()
        stale.authorization = try XCTUnwrap(app.chatRetryAuthorization(in: model))
        XCTAssertEqual(stale.homeRoster, .connectionLocal(profileID: nil, credentialBinding: nil, homeAgentID: "alpha"))
        await fixture.setAgentIDs(["alpha"])
        await app.refreshSidebarAgentRoster()
        XCTAssertEqual(app.newChatAgents?.map(\.id), ["alpha"])
        XCTAssertEqual(try databases.loadSessionRoutingState(gatewayID: gatewayID).roster, stale.homeRoster)
        XCTAssertNil(actions.retryAction(allowing: app.chatRetryAuthorization))
        staleAction()
        let result = await store.markCommandRetriedIfPresent(
            id: command.id, expectation: stale, agentID: "bravo", deliverySessionKey: key, routingContract: route,
            expectedSessionSettings: .init(permissionMode: nil, toolOverrides: nil), replacementID: nil)
        XCTAssertEqual(result, .unavailable)
        let parked = await store.loadCommands()
        XCTAssertEqual(parked.map(\.status), [.failed])
        await fixture.setAgentIDs(["alpha", "bravo"])
        await app.refreshSidebarAgentRoster()
        let retry = try XCTUnwrap(actions.retryAction(allowing: app.chatRetryAuthorization))
        retry()
        await ChatSendHydrationObservation.wait {
            model.outboxState(for: message.id) != .failed(reason: "Refused") || model.errorText != nil
        }
        let queued = await store.loadCommands()
        XCTAssertEqual(queued.map(\.status), [.queued])
        XCTAssertEqual(queued.map(\.deliverySessionKey), [key])
        XCTAssertEqual(queued.map(\.retryCount), [0])
        XCTAssertEqual(try databases.loadSessionRoutingState(gatewayID: gatewayID).roster, stale.homeRoster)
        await gateway.disconnect()
        app.apply(.dropped, to: .operator, route: nil)
        let cold = NodeAppModel()
        defer { cold.voiceWake.stop() }
        cold.connectedGatewayID = gatewayID
        await cold.restoreChatSessionRoutingIdentityIfNeeded()
        cold.openChat(sessionKey: key)
        XCTAssertEqual(cold.chatDeliveryAgentId, "bravo")
        XCTAssertNil(cold.chatRetryAuthorization(in: model))
    }

    func testRemovedDraftAgentBlocksRetryButKeepsEdit() async throws {
        try await self.checkFailedRetry(.draft)
    }

    func testRetiredHomeBlocksRetryButKeepsEdit() async throws {
        try await self.checkFailedRetry(.home)
    }

    func testHomeRetiredAfterRetryTapStaysFailed() async throws {
        try await self.checkFailedRetry(.home, retireAfterTap: true)
    }

    func testRetiredHomeBlocksQualifiedMainRetryWithCustomMainKey() async throws {
        try await self.checkFailedRetry(.customHome)
    }

    func testBareHomeOwnerReplacedAfterRetryTapStaysFailed() async throws {
        try await self.checkFailedRetry(.bareHome, retireAfterTap: true)
    }

    private enum RetryRoute { case draft, home, customHome, bareHome }

    private func checkFailedRetry(_ target: RetryRoute, retireAfterTap: Bool = false) async throws {
        let isDraft = target == .draft
        let app = NodeAppModel()
        defer { app.voiceWake.stop() }
        app.apply(.connected(GatewaySessionInfo()), to: .operator, route: nil)
        app.applyGatewayAgentRoster([AgentSummary(id: "bravo", name: "Bravo")])
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: directory) }
        let databases = try OpenClawClientDatabases(directoryURL: directory)
        defer { try? databases.close() }
        let store = databases.store(gatewayID: "retry")
        let key = switch target {
        case .draft: "agent:bravo:ios-draft"
        case .bareHome: "main"
        case .home, .customHome: "agent:bravo:main"
        }
        let route = target == .customHome ? "per-sender|port|main" : "per-sender|main|main"
        if target == .customHome {
            app.applyMainSessionKey("port")
            app.focusChatSession(key)
        } else if target == .bareHome {
            app.gatewayDefaultAgentId = "main"
            app.setSelectedAgentId("bravo")
            app.focusChatSession(key)
            XCTAssertEqual(app.chatDeliveryAgentId, "bravo")
        }
        let command = OpenClawChatOutboxCommand(
            id: "refused",
            sessionKey: key,
            deliverySessionKey: target == .bareHome ? "agent:bravo:main" : key,
            routingContract: route,
            agentID: "bravo",
            text: "Keep this",
            thinking: "off",
            newChatSettings: isDraft ? .init() : nil,
            createdAt: Date().timeIntervalSince1970,
            status: .failed,
            retryCount: OpenClawChatViewModel.maxOutboxSendAttempts,
            lastError: "Refused")
        let enqueued = await store.enqueueCommand(command)
        XCTAssertTrue(enqueued)
        let model = OpenClawChatViewModel(
            sessionKey: key,
            transport: IOSGatewayChatTransport(gateway: app.operatorSession),
            activeAgentId: "bravo",
            sessionRoutingContract: route,
            transcriptCache: store,
            outbox: store)
        defer { model.detachTransport() }
        model.syncComposerDraftKey()
        await model.composerDraftSync.load?.value
        await model.restoreOutboxMessages(session: model.currentSessionSnapshot())?.value
        if isDraft {
            XCTAssertTrue(model.ownsNewChatDraft)
            XCTAssertTrue(model.startNewChatDraft(agentID: "bravo"))
            XCTAssertNotEqual(model.sessionKey, key)
            let pending = await store.pendingChats(agentID: "bravo")
            try model.syncSession(to: XCTUnwrap(pending.first).session.key)
            await model.pendingCachedSelection?.task.value
            XCTAssertEqual(model.sessionKey, key)
            await model.composerDraftSync.load?.value
            await ChatSendHydrationObservation.wait { !model.messages.isEmpty }
            XCTAssertTrue(model.ownsNewChatDraft)
        } else {
            XCTAssertFalse(model.ownsNewChatDraft)
            XCTAssertFalse(app.awaitingHomeRoster)
        }
        let message = try XCTUnwrap(model.messages.first)
        let actions = try XCTUnwrap(ChatUserSendPresentation(message: message, viewModel: model)?.actions)
        var checkedKey: String?
        let rechecked = retireAfterTap ? self.expectation(description: "Retry checked after retirement") : nil
        let retry = try XCTUnwrap(actions.retryAction { chat in
            checkedKey = chat.sessionKey
            let authorization = app.chatRetryAuthorization(in: chat)
            if authorization == nil { rechecked?.fulfill() }
            return authorization
        })
        // On the main actor, retire after the tap but before its asynchronous queue update.
        if retireAfterTap { retry() }
        if isDraft {
            app.applyGatewayAgentRoster([AgentSummary(id: "charlie", name: "Charlie")])
        } else if target == .bareHome {
            app.applyGatewayAgentRoster([AgentSummary(id: "main", name: "Main")])
            XCTAssertEqual(app.chatSessionKey, model.sessionKey)
            XCTAssertEqual(app.chatDeliveryAgentId, "main")
            XCTAssertEqual(model.currentSessionTarget.agentID, "bravo")
            XCTAssertFalse(app.awaitingHomeRoster)
        } else {
            app.apply(.connected(.init(profileID: "replacement")), to: .operator, route: nil)
            XCTAssertTrue(app.awaitingHomeRoster)
        }
        XCTAssertNil(actions.retryAction(allowing: app.chatRetryAuthorization))
        checkedKey = nil
        if let rechecked {
            await self.fulfillment(of: [rechecked], timeout: 3)
        } else {
            retry()
        }
        XCTAssertEqual(checkedKey, key)
        let parked = await store.loadCommands()
        XCTAssertEqual(parked.map(\.status), [.failed])
        XCTAssertTrue(model.canEditOutboxMessage(message.id))
        model.editOutboxMessage(message.id)
        await ChatSendHydrationObservation.wait { !model.input.isEmpty || model.outboxState(for: message.id) == nil }
        XCTAssertEqual(model.input, "Keep this")
        await model.composerDraftWrites?.value
        let saved = try await store.loadComposerDraft(key: XCTUnwrap(model.composerDraftKey))
        XCTAssertEqual(saved?.text, "Keep this")
        let remaining = await store.loadCommands()
        XCTAssertTrue(remaining.isEmpty)
    }

    func testFollowUpDoesNotWaitForReconnectReceiptHistory() async throws {
        let fixture = ChatSendHydrationGateway()
        let gatewayID = "chat-receipt-\(UUID().uuidString)"
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(gatewayID, isDirectory: true)
        defer { try? FileManager.default.removeItem(at: directory) }
        let databases = try OpenClawClientDatabases(directoryURL: directory)
        defer { try? databases.close() }
        let store = databases.store(gatewayID: gatewayID)
        let gateway = try await self.connectOpeningChat(fixture, approvals: false, outboxID: gatewayID)
        let model = OpenClawChatViewModel(
            sessionKey: "main",
            transport: IOSGatewayChatTransport(gateway: gateway, globalAgentId: "main", outboxGatewayID: gatewayID),
            activeAgentId: "main",
            sessionRoutingContract: "per-sender|main|main",
            transcriptCache: store,
            outbox: store)
        defer { model.detachTransport() }
        model.load()
        await model.bootstrapTask?.value
        model.input = "First"
        await model.send()?.value
        let queued = await store.loadCommands()
        XCTAssertEqual(queued.map(\.status), [.queued])
        let receipt = expectation(description: "First send acknowledged; receipt read pending")
        let followUp = expectation(description: "Second send arrives before history is released")
        await fixture.holdReceipt(receipt, followUp: followUp)
        try await fixture.releaseHealth()
        await model.pollHealthIfNeeded(force: true)
        await self.fulfillment(of: [receipt], timeout: 3)
        model.input = "Second"
        await model.send()?.value
        await self.fulfillment(of: [followUp], timeout: 3)
        let early = await fixture.sentTexts()
        XCTAssertEqual(early, ["First", "Second"])
        try await fixture.resumeReceipt()
        while let flush = model.outboxFlushTask {
            await flush.value
        }
        let delivered = await fixture.sentTexts()
        let remaining = await store.loadCommands()
        XCTAssertEqual(delivered, ["First", "Second"])
        XCTAssertEqual(model.messages.map(\.rawText), ["First", "Second"])
        XCTAssertTrue(remaining.isEmpty)
        await gateway.disconnect()
    }

    private func connectOpeningChat(
        _ fixture: ChatSendHydrationGateway,
        approvals: Bool,
        outboxID: String? = nil,
        gateway: GatewayNodeSession = GatewayNodeSession(),
        supportsProfile: Bool = false) async throws -> GatewayNodeSession
    {
        let scopes = approvals ? ["operator.approvals"] : []
        let socket = GatewayTestWebSocketTask(sendHook: { socket, message, _ in
            try await fixture.receive(socket: socket, message: message)
        }, receiveHook: { socket, index in
            if index == 0 { return .data(GatewayWebSocketTestSupport.connectChallengeData()) }
            return .data(GatewayWebSocketTestSupport.connectOkData(
                id: socket.snapshotConnectRequestID() ?? "connect",
                methods: outboxID == nil ? [] :
                    ["agents.list", "sessions.list", "chat.history", "chat.send", "health"] +
                    (supportsProfile ? ["users.self"] : []),
                capabilities: outboxID == nil ? [] : ["chat-send-routing-contract", "session-settings-cas-v1"],
                scopes: outboxID == nil ? scopes : ["operator.read", "operator.write"]))
        })
        var options = GatewayWebSocketTestSupport.identityFreeOperatorConnectOptions
        options.allowStoredDeviceAuth = false
        if let outboxID { options.deviceAuthGatewayID = outboxID }
        try await gateway.connect(
            url: XCTUnwrap(URL(string: "ws://127.0.0.1:29474")),
            credentials: .init(),
            connectOptions: options,
            sessionBox: WebSocketSessionBox(session: GatewayTestWebSocketSession(taskFactory: { socket })),
            onConnected: {},
            onDisconnected: { _ in },
            onInvoke: { BridgeInvokeResponse(id: $0.id, ok: true) })
        return gateway
    }

    private func checkOpeningChat(
        outcome: ChatSendHydrationGateway.OpeningHistory, approvals: Bool) async throws
    {
        let fixture = ChatSendHydrationGateway(initialHistory: "Stored reply", openingHistory: outcome)
        let gateway = try await self.connectOpeningChat(fixture, approvals: approvals)
        let replayed = XCTestExpectation(description: "Approval replay survives bundled history and fallback")
        let events = await gateway.subscribeServerEvents()
        let observer = Task {
            for await event in events where event.event == "session.approval" {
                replayed.fulfill()
                return
            }
        }
        defer { observer.cancel() }
        let model = OpenClawChatViewModel(sessionKey: "main", transport: IOSGatewayChatTransport(gateway: gateway))
        if outcome == .active { model.pendingRunRefreshDelaysMs = [60000] }
        model.load()
        await model.bootstrapTask?.value
        let subscriptions = await fixture.subscriptionReads
        let standalone = await fixture.historyReads
        let legacy = outcome == .legacy
        let retriesHistory = legacy || outcome == .offsetOnly || outcome == .active || outcome == .oversized
        XCTAssertEqual(subscriptions, outcome == .unsupported || legacy ? 2 : 1, "subscription frames: \(outcome)")
        XCTAssertEqual(standalone, outcome == .bundled ? 0 : (retriesHistory ? 2 : 1), "history frames: \(outcome)")
        let openingBudgets = await fixture.bundledHistoryMaxBytes
        XCTAssertEqual(openingBudgets, [256 * 1024], "bundled opening must carry the history byte cap")
        if retriesHistory {
            let historyBudgets = await fixture.historyMaxBytes
            XCTAssertEqual(historyBudgets, [256 * 1024, nil])
        }
        XCTAssertEqual(model.messages.flatMap { $0.content.compactMap(\.text) }, ["Stored reply"])
        if outcome == .active {
            XCTAssertEqual(model.streamingAssistantText, "Buffered reply")
        }
        if approvals { await self.fulfillment(of: [replayed], timeout: 2) }
        print("Opening RPCs: \(outcome), approvals=\(approvals), subscribe=\(subscriptions), history=\(standalone)")

        model.load()
        await model.bootstrapTask?.value
        let repeatedSubscriptions = await fixture.subscriptionReads
        let repeatedReads = await fixture.historyReads
        let cursors = await fixture.historyCursors
        XCTAssertEqual(repeatedSubscriptions, subscriptions)
        XCTAssertEqual(repeatedReads, standalone + (retriesHistory ? 2 : 1), "Reload must read fresh history")
        XCTAssertEqual(cursors, outcome == .bundled ? ["opening-tip"] : [])
        model.detachTransport()
        await gateway.disconnect()
    }

    func testAnEmptyChatSharesTheReadItsReconnectStarted() throws {
        for (loadedBefore, recovering) in [(true, true), (true, false), (false, true)] {
            let app = NodeAppModel()
            app.connectedGatewayID = ""
            app.apply(.connected(GatewaySessionInfo()), to: .operator, route: nil)
            app.chatPresentation.sync(appModel: app)
            let model = try XCTUnwrap(app.chatPresentation.viewModel)
            defer {
                model.detachTransport()
                app.voiceWake.stop()
            }
            XCTAssertNil(model.sessionId)
            model.hasAppliedLiveHistory = loadedBefore
            app.apply(.dropped, to: .operator, route: nil)
            app.chatPresentation.sync(appModel: app)
            if recovering { model.recoverAfterReconnect() }
            let reads = model.lastIssuedHistoryRequestID

            app.apply(.connected(GatewaySessionInfo()), to: .operator, route: nil)
            app.chatPresentation.sync(appModel: app)
            XCTAssertTrue(model.messages.isEmpty)
            XCTAssertEqual(model.lastIssuedHistoryRequestID, loadedBefore && recovering ? reads : reads + 1)
        }
    }

    func testReconnectingKeepsTheFirstReplyOnScreen() throws {
        let app = NodeAppModel()
        app.connectedGatewayID = ""
        XCTAssertNil(app.chatTranscriptCacheGatewayID)
        app.apply(.connected(GatewaySessionInfo()), to: .operator, route: nil)
        app.chatPresentation.sync(appModel: app)
        let model = try XCTUnwrap(app.chatPresentation.viewModel)
        defer {
            model.detachTransport()
            app.voiceWake.stop()
        }
        model.pendingRuns.insert("first-reply")
        model.updateStreamingAssistantText("Still writing")

        app.apply(.dropped, to: .operator, route: nil)
        app.chatPresentation.sync(appModel: app)
        app.apply(.connected(GatewaySessionInfo()), to: .operator, route: nil)
        app.chatPresentation.sync(appModel: app)

        XCTAssertTrue(model.messages.isEmpty)
        XCTAssertEqual(model.pendingRuns, ["first-reply"])
        XCTAssertEqual(model.streamingAssistantText, "Still writing")
    }

    func testReturningToChatCancelsPendingBackgroundDisconnect() async throws {
        let app = NodeAppModel()
        let fixture = ChatSendHydrationGateway(initialHistory: "Stored reply")
        try await fixture.releaseHealth()
        let socket = GatewayTestWebSocketTask(sendHook: { socket, message, _ in
            try await fixture.receive(socket: socket, message: message)
        })
        let gateway = app.operatorSession
        var options = GatewayWebSocketTestSupport.identityFreeOperatorConnectOptions
        options.allowStoredDeviceAuth = false
        try await gateway.connect(
            url: XCTUnwrap(URL(string: "ws://return-to-chat.invalid")),
            credentials: .init(),
            connectOptions: options,
            sessionBox: WebSocketSessionBox(session: GatewayTestWebSocketSession(taskFactory: { socket })),
            onConnected: {},
            onDisconnected: { _ in },
            onInvoke: { BridgeInvokeResponse(id: $0.id, ok: true) },
            onRouteInvalidated: { await app.invalidateOperatorTalkRoute() })
        app.apply(.connected(GatewaySessionInfo()), to: .operator, route: nil)
        app.talkMode.updateGatewayConnected(true)
        let route = await gateway.currentRoute()
        XCTAssertNotNil(route)
        let model = OpenClawChatViewModel(sessionKey: "main", transport: IOSGatewayChatTransport(gateway: gateway))
        defer {
            model.detachTransport()
            app.suspendGatewayForTargetReview()
            app.voiceWake.stop()
        }

        app.setScenePhase(.background)
        app.suppressBackgroundReconnect(reason: "expired")
        XCTAssertTrue(app.backgroundReconnectSuppressed)
        app.setScenePhase(.active)
        await model.resumeFromForeground().value

        let resumed = await gateway.currentRoute()
        XCTAssertEqual(resumed, route)
        XCTAssertTrue(app.isOperatorGatewayConnected)
        XCTAssertTrue(app.talkMode.isGatewayConnected)
        XCTAssertEqual(model.messages.flatMap { $0.content.compactMap(\.text) }, ["Stored reply"])
    }

    func testOpeningChatRecoversTransientHistoryAndKeepsRowsOnPersistentFailure() async throws {
        let fixture = ChatSendHydrationGateway(initialHistory: "Stored reply")
        let socket = GatewayTestWebSocketTask(sendHook: { socket, message, _ in
            try await fixture.receive(socket: socket, message: message)
        })
        let gateway = GatewayNodeSession()
        var options = GatewayWebSocketTestSupport.identityFreeOperatorConnectOptions
        options.allowStoredDeviceAuth = false
        try await gateway.connect(
            url: XCTUnwrap(URL(string: "ws://history-retry.invalid")),
            credentials: .init(),
            connectOptions: options,
            sessionBox: WebSocketSessionBox(session: GatewayTestWebSocketSession(taskFactory: { socket })),
            onConnected: {},
            onDisconnected: { _ in },
            onInvoke: { BridgeInvokeResponse(id: $0.id, ok: true) })
        let model = OpenClawChatViewModel(sessionKey: "main", transport: IOSGatewayChatTransport(gateway: gateway))
        await fixture.refuseHistoryReads(1)
        model.load()
        await model.bootstrapTask?.value
        let recoveredReads = await fixture.historyReads
        XCTAssertEqual(recoveredReads, 2)
        XCTAssertNil(model.errorText)
        XCTAssertEqual(model.messages.flatMap { $0.content.compactMap(\.text) }, ["Stored reply"])

        let rows = model.messages.map(\.id)
        await fixture.refuseHistoryReads(10)
        model.load()
        await model.bootstrapTask?.value
        let totalReads = await fixture.historyReads
        XCTAssertEqual(totalReads - recoveredReads, 3)
        XCTAssertEqual(model.messages.map(\.id), rows)
        XCTAssertEqual(model.errorText, "Couldn’t load this chat.")
        XCTAssertFalse(model.isLoading)
        model.detachTransport()
        await gateway.disconnect()
    }

    func testRapidChatSelectionKeepsLateHistoryOutOfTheReturnedChat() async throws {
        try await self.checkTranscriptHandoff(.rapidSwitch)
    }

    private func checkTranscriptHandoff(_ transition: TranscriptTransition) async throws {
        let appModel = NodeAppModel()
        let gateway = ChatSendHydrationGateway(
            initialHistory: "Previously accepted answer", reportsHistoryIdentity: transition != .unknownHistory)
        let socket = GatewayTestWebSocketTask(sendHook: { socket, message, _ in
            try await gateway.receive(socket: socket, message: message)
        })
        let session = GatewayTestWebSocketSession(taskFactory: { socket })
        let stableID = "transcript-hydration-\(UUID().uuidString)"
        let url = try XCTUnwrap(URL(string: "ws://transcript-hydration.invalid"))
        var options = GatewayWebSocketTestSupport.identityFreeOperatorConnectOptions
        options.allowStoredDeviceAuth = false
        options.deviceAuthGatewayID = stableID
        func config(stableID: String, token: String = "synthetic-account") -> GatewayConnectConfig {
            GatewayConnectConfig(
                url: url,
                stableID: stableID,
                tls: nil,
                token: token,
                bootstrapToken: nil,
                password: nil,
                nodeOptions: options)
        }
        appModel.activeGatewayConnectConfig = config(stableID: stableID)
        await appModel.prepareClientDatabases()
        let owner = appModel.chatPresentation
        let (cacheGate, releaseCache) = AsyncStream<Void>.makeStream()
        defer {
            releaseCache.finish()
            owner.viewModel?.detachTransport()
            appModel.voiceWake.stop()
        }
        do {
            try await appModel.operatorSession.connect(
                url: url,
                credentials: .init(),
                connectOptions: options,
                sessionBox: WebSocketSessionBox(session: session),
                onConnected: {},
                onDisconnected: { _ in },
                onInvoke: { BridgeInvokeResponse(id: $0.id, ok: true) })
            owner.sync(appModel: appModel)
            let original = try XCTUnwrap(owner.viewModel)
            // Hold write-through, not history: this handoff cannot be rescued by disk prepaint.
            original.pendingCacheWriteTask = Task {
                for await _ in cacheGate {
                    break
                }
            }
            await original.bootstrapTask?.value
            let store = try XCTUnwrap(original.transcriptCache as? OpenClawChatSQLiteTranscriptCache)
            let cached = await store.loadTranscript(sessionKey: "main")
            XCTAssertTrue(cached.isEmpty)
            XCTAssertEqual(original.messages.flatMap { $0.content.compactMap(\.text) }, ["Previously accepted answer"])
            let rows = original.messages.map(\.id)
            let presentationID = owner.presentationID
            let editor = owner.composerModelResolver()
            original.input = "Still typing"
            if transition == .pendingAttachment {
                original.attachments.append(.init(
                    url: nil, data: Data([1]), fileName: "synthetic.png", mimeType: "image/png", preview: nil))
            }
            if transition == .unresolvedRouting {
                appModel.gatewayDefaultAgentId = "main"
            } else {
                appModel.apply(
                    .connected(.init(serverName: "Fixture", remoteAddress: "fixture")), to: .operator, route: nil)
                await appModel.refreshGatewayOverviewIfConnected()
                XCTAssertEqual(appModel.chatSessionRoutingContract, "per-sender|main|main")
            }
            switch transition {
            case .differentAgent: appModel.selectedAgentId = "research"
            case .differentAccount: appModel.activeGatewayConnectConfig = config(stableID: stableID, token: "other")
            case .differentGateway: appModel.activeGatewayConnectConfig = config(stableID: stableID + "-other")
            default: break
            }
            await gateway.armHistory()
            owner.sync(appModel: appModel)
            if transition == .pendingAttachment {
                XCTAssertTrue(owner.viewModel === original)
                XCTAssertEqual(original.attachments.map(\.fileName), ["synthetic.png"])
                try original.removeAttachment(XCTUnwrap(original.attachments.first?.id))
                owner.sync(appModel: appModel)
            }
            let replacement = try XCTUnwrap(owner.viewModel)
            let replacementBootstrap = replacement.bootstrapTask
            await gateway.waitForHeldHistory()
            XCTAssertTrue(original.isTransportDetached)
            XCTAssertFalse(replacement === original)
            let preserves = transition == .hydration || transition == .rapidSwitch || transition == .pendingAttachment
            XCTAssertEqual(replacement.messages.map(\.id), preserves ? rows : [], "\(transition)")
            XCTAssertFalse(replacement.hasAppliedLiveHistory)
            XCTAssertNil(replacement.historyDeltaCursor)
            XCTAssertEqual(replacement.pendingRunCount, 0)
            if preserves {
                XCTAssertEqual(owner.presentationID, presentationID)
                XCTAssertEqual(replacement.input, "Still typing")
                editor()?.input += " through handoff"
                XCTAssertEqual(replacement.input, "Still typing through handoff")
                XCTAssertEqual(original.input, "Still typing")
            }
            if transition == .rapidSwitch {
                try await gateway.releaseHistory(text: "Previously accepted answer")
                await replacementBootstrap?.value
                let home = replacement.sessionKey
                let other = "agent:main:other"
                await gateway.armHistory()
                appModel.openChat(sessionKey: other)
                await replacement.pendingCachedSelection?.task.value
                XCTAssertEqual(replacement.sessionKey, other)
                guard replacement.sessionKey == other else { throw CancellationError() }
                XCTAssertTrue(replacement.messages.isEmpty)
                let otherBootstrap = replacement.bootstrapTask
                await gateway.waitForHeldHistory()
                appModel.openChat(sessionKey: home)
                await replacement.pendingCachedSelection?.task.value
                XCTAssertEqual(replacement.sessionKey, home)
                guard replacement.sessionKey == home else { throw CancellationError() }
                await replacement.bootstrapTask?.value
                XCTAssertEqual(
                    replacement.messages.flatMap { $0.content.compactMap(\.text) },
                    ["Previously accepted answer"])
                try await gateway.releaseHistory(text: "Late answer from the other chat")
                await otherBootstrap?.value
                XCTAssertEqual(
                    replacement.messages.flatMap { $0.content.compactMap(\.text) },
                    ["Previously accepted answer"])
            } else {
                try await gateway.releaseHistory()
                await replacementBootstrap?.value
                XCTAssertTrue(replacement.messages.isEmpty, "Fresh empty history replaces retained display")
            }
            releaseCache.finish()
            await original.pendingCacheWriteTask?.value
            owner.viewModel?.detachTransport()
            await replacement.persistComposerDraft()
            await appModel.operatorSession.disconnect()
            _ = await appModel.purgeChatTranscriptCache(gatewayID: stableID)
            if transition == .differentGateway {
                _ = await appModel.purgeChatTranscriptCache(gatewayID: stableID + "-other")
            }
        } catch {
            try? await gateway.releaseHistory()
            await appModel.operatorSession.disconnect()
            throw error
        }
    }

    private enum Transition: String {
        case unchanged
        case beforeTask
        case pendingHealth
        case startedAcknowledgement
        case differentAccount
        case explicitAgent
        case differentSession

        var permitsSend: Bool {
            switch self {
            case .unchanged, .beforeTask, .pendingHealth, .startedAcknowledgement: true
            case .differentAccount, .explicitAgent, .differentSession: false
            }
        }
    }

    private func holdForegroundHealth(
        _ app: NodeAppModel,
        phase: ScenePhase = .active) async throws -> ChatSendHydrationGateway
    {
        let fixture = ChatSendHydrationGateway()
        let url = try XCTUnwrap(URL(string: "ws://resume-chat.invalid"))
        let stableID = "overview-\(UUID().uuidString)"
        var options = GatewayWebSocketTestSupport.identityFreeOperatorConnectOptions
        options.allowStoredDeviceAuth = false
        options.deviceAuthGatewayID = stableID
        app.activeGatewayConnectConfig = GatewayConnectConfig(
            url: url,
            stableID: stableID,
            tls: nil,
            token: nil,
            bootstrapToken: nil,
            password: nil,
            nodeOptions: options)
        self.addTeardownBlock {
            await MainActor.run {
                app.suspendGatewayForTargetReview()
                app.voiceWake.stop()
            }
        }
        await app.prepareClientDatabases()
        try await app.operatorSession.connect(
            url: url,
            credentials: .init(),
            connectOptions: options,
            sessionBox: WebSocketSessionBox(session: GatewayTestWebSocketSession(taskFactory: {
                GatewayTestWebSocketTask(sendHook: { socket, message, _ in
                    try await fixture.receive(socket: socket, message: message)
                })
            })),
            onConnected: {},
            onDisconnected: { _ in },
            onInvoke: { BridgeInvokeResponse(id: $0.id, ok: true) })
        app.apply(.connected(GatewaySessionInfo()), to: .operator, route: nil)
        app.setScenePhase(.background)
        try await Task.sleep(for: .milliseconds(3100))
        await fixture.armHealth()
        app.setScenePhase(phase)
        await fixture.waitForHeldHealth()
        return fixture
    }

    func testOpeningTheAppReplacesAnUnresponsiveSocketWithoutRestartingTheRoute() async throws {
        let app = NodeAppModel()
        let fixture = try await self.holdForegroundHealth(app, phase: .inactive)
        app.focusChatSession("agent:main:focused")
        let loop = Task<Void, Never> { _ = try? await Task.sleep(for: .seconds(60)) }
        defer { loop.cancel() }
        app._test_setGatewayLoopTasks(node: loop, operator: loop)
        let stale = await app.operatorSession.currentRoute()
        XCTAssertNotNil(stale)

        for _ in 0..<300 {
            if let route = await app.operatorSession.currentRoute(), route != stale { break }
            try await Task.sleep(for: .milliseconds(10))
        }
        let replacement = await app.operatorSession.currentRoute()
        XCTAssertNotNil(replacement)
        XCTAssertNotEqual(replacement, stale)
        XCTAssertTrue(app.isBackgrounded, "Opening is not microphone admission")
        XCTAssertFalse(loop.isCancelled)
        XCTAssertEqual(app.chatSessionKey, "agent:main:focused")
        try await fixture.releaseHealth()
    }

    func testRetiredHealthCheckCannotRefreshChatRoutingForANewActivation() async throws {
        let app = NodeAppModel()
        let fixture = try await self.holdForegroundHealth(app)
        let retire = Task {
            app.setScenePhase(.inactive)
            try await fixture.releaseHealth()
        }
        await app.refreshGatewayOverviewIfConnected()
        try await retire.value
        XCTAssertNil(app.chatSessionRoutingContract)
        XCTAssertTrue(app.isOperatorGatewayConnected)

        await fixture.armHealth()
        app.setScenePhase(.active)
        await fixture.waitForHeldHealth()
        app.setScenePhase(.inactive)
        app.setScenePhase(.background)
        try await fixture.releaseHealth()

        await fixture.armHealth()
        app.setScenePhase(.active)
        await fixture.waitForHeldHealth()
        app._test_setGatewayLoopTasks(node: Task {}, operator: Task {})
        try app.applyGatewayConnectConfig(XCTUnwrap(app.activeGatewayConnectConfig))
        XCTAssertTrue(app.isOperatorGatewayConnected)
        try await fixture.releaseHealth(ok: false)

        let pending = expectation(description: "The first activation is waiting for its agent list")
        await fixture.holdNextAgents(pending)
        let earlier = Task { await app.refreshGatewayOverviewIfConnected() }
        await self.fulfillment(of: [pending], timeout: 3)
        app.setScenePhase(.inactive)
        app.setScenePhase(.active)
        XCTAssertTrue(app.isGatewayOverviewStale)
        await app.refreshGatewayOverviewIfConnected()
        XCTAssertEqual(app.chatSessionRoutingContract, "per-sender|main|main")
        app.setScenePhase(.inactive)
        app.setScenePhase(.active)
        XCTAssertFalse(app.isGatewayOverviewStale)

        try await fixture.releaseAgents()
        await earlier.value
        XCTAssertEqual(app.chatSessionRoutingContract, "per-sender|main|main")
        app.setScenePhase(.background)
        await app.refreshGatewayOverviewIfConnected()
        XCTAssertTrue(app.isGatewayOverviewStale)
        app.setScenePhase(.active)
        await app.refreshGatewayOverviewIfConnected()
        XCTAssertFalse(app.isGatewayOverviewStale)
        await fixture.setOmitsConfig(true)
        await app.refreshGatewayOverviewIfConnected()
        XCTAssertTrue(app.isGatewayOverviewStale)
        await fixture.setOmitsConfig(false)
        await app.refreshGatewayOverviewIfConnected()
        XCTAssertFalse(app.isGatewayOverviewStale)
        await app.handleOperatorGatewayServerEvent(EventFrame(
            type: "event", event: "config.changed", payload: AnyCodable(["changedPaths": ["agents.entries"]])))
        XCTAssertTrue(app.isGatewayOverviewStale)
        await app.refreshGatewayOverviewIfConnected()
        XCTAssertFalse(app.isGatewayOverviewStale)
        app.prepareForGatewayConnect(stableID: "other")
        XCTAssertTrue(app.isGatewayOverviewStale)
    }

    func testDefaultAgentHydrationPreservesAcceptedSend() async throws {
        for transition in [Transition.unchanged, .beforeTask, .pendingHealth] {
            try await self.checkSend(transition)
        }
    }

    func testExplicitRoutingChangesInvalidatePendingSend() async throws {
        for transition in [Transition.differentAccount, .explicitAgent, .differentSession] {
            try await self.checkSend(transition)
        }
    }

    func testStartedRunKeepsOptimisticTurnUntilCompletion() async throws {
        try await self.checkSend(.startedAcknowledgement)
    }

    private func checkSend(_ transition: Transition) async throws {
        let appModel = NodeAppModel()
        let gateway = ChatSendHydrationGateway(acknowledgesStartedRun: transition == .startedAcknowledgement)
        let socket = GatewayTestWebSocketTask(sendHook: { socket, message, _ in
            try await gateway.receive(socket: socket, message: message)
        })
        let socketSession = GatewayTestWebSocketSession(taskFactory: { socket })
        let stableID = "send-hydration-\(UUID().uuidString)"
        let url = try XCTUnwrap(URL(string: "ws://send-hydration.invalid"))
        var options = GatewayWebSocketTestSupport.identityFreeOperatorConnectOptions
        options.allowStoredDeviceAuth = false
        options.deviceAuthGatewayID = stableID
        func config(token: String) -> GatewayConnectConfig {
            GatewayConnectConfig(
                url: url,
                stableID: stableID,
                tls: nil,
                token: token,
                bootstrapToken: nil,
                password: nil,
                nodeOptions: options)
        }
        appModel.activeGatewayConnectConfig = config(token: "synthetic-first-account")
        await appModel.prepareClientDatabases()
        let owner = appModel.chatPresentation
        do {
            try await appModel.operatorSession.connect(
                url: url,
                credentials: .init(),
                connectOptions: options,
                sessionBox: WebSocketSessionBox(session: socketSession),
                onConnected: {},
                onDisconnected: { _ in },
                onInvoke: { BridgeInvokeResponse(id: $0.id, ok: true) })
            owner.sync(appModel: appModel)
            let original = try XCTUnwrap(owner.viewModel)
            defer { original.detachTransport() }
            await ChatSendHydrationObservation.wait {
                !original.isLoading && original.hasRestoredOutboxMessages
            }
            XCTAssertNil(appModel.chatDeliveryAgentId)
            XCTAssertFalse(original.healthOK)
            let text = "Deliver this accepted send while the default agent resolves"
            let composer = try XCTUnwrap(owner.composerModelResolver()())
            composer.input = text
            XCTAssertTrue(composer.canSend)
            let ownerID = appModel.chatViewModelOwnerID
            let sessionKey = appModel.chatSessionKey
            if transition == .beforeTask {
                try await gateway.releaseHealth()
                let (entered, entry) = AsyncStream<Void>.makeStream()
                defer { entry.finish() }
                withObservationTracking {
                    _ = original.isSubmittingDraft
                } onChange: {
                    entry.yield()
                    entry.finish()
                }
                composer.send()
                // Keep this transition synchronous: the send's scheduled task has not started yet.
                appModel.gatewayDefaultAgentId = "main"
                owner.sync(appModel: appModel)
                var enteredIterator = entered.makeAsyncIterator()
                guard await enteredIterator.next() != nil else {
                    XCTFail("The accepted send never entered submission.")
                    throw CancellationError()
                }
            } else {
                await gateway.armHealth()
                composer.send()
                let atTap = original.messages
                XCTAssertEqual(atTap.map(\.role), ["user"])
                XCTAssertEqual(atTap.map(\.rawText), [text])
                XCTAssertEqual(composer.input, "")
                await gateway.waitForHeldHealth()
                XCTAssertEqual(original.messages.map(\.id), atTap.map(\.id))
                XCTAssertTrue(original.isSending)
                XCTAssertTrue(original.isSubmittingDraft)
                let before = await gateway.sentTexts()
                XCTAssertTrue(before.isEmpty)
                switch transition {
                case .unchanged, .beforeTask:
                    break
                case .pendingHealth, .startedAcknowledgement:
                    appModel.gatewayDefaultAgentId = "main"
                case .differentAccount:
                    appModel.gatewayDefaultAgentId = "main"
                    appModel.activeGatewayConnectConfig = config(token: "synthetic-second-account")
                case .explicitAgent:
                    appModel.gatewayDefaultAgentId = "main"
                    appModel.selectedAgentId = "main"
                case .differentSession:
                    appModel.gatewayDefaultAgentId = "main"
                    appModel.focusChatSession("other")
                }
                owner.sync(appModel: appModel)
                try await gateway.releaseHealth()
            }
            XCTAssertEqual(appModel.chatViewModelOwnerID, ownerID)
            XCTAssertEqual(appModel.chatSessionKey, transition == .differentSession ? "other" : sessionKey)
            // Entry was observed above; initial false flags cannot masquerade as task completion.
            await ChatSendHydrationObservation.wait {
                !original.isSending && !original.isSubmittingDraft
            }
            if transition == .startedAcknowledgement {
                XCTAssertEqual(original.pendingRunCount, 1)
                XCTAssertEqual(original.messages.filter { $0.role == "user" }.count, 1)
            }
            if transition == .startedAcknowledgement {
                let pendingModel = try XCTUnwrap(owner.viewModel)
                XCTAssertEqual(pendingModel.pendingRunCount, 1)
                XCTAssertEqual(
                    pendingModel.messages.filter { $0.role == "user" && $0.content.contains { $0.text == text } }.count,
                    1,
                    "A started acknowledgement must retain the submitted turn while canonical history lags.")
                await gateway.waitForRunObservation()
                try await gateway.completeRun()
            }
            // The owner must apply deferred identity itself after accepted send activity settles.
            await ChatSendHydrationObservation.wait {
                guard let current = owner.viewModel, !current.isLoading else { return false }
                return transition == .unchanged || current.activeAgentId == "main"
            }
            let current = try XCTUnwrap(owner.viewModel)
            if transition == .startedAcknowledgement {
                XCTAssertEqual(current.pendingRunCount, 0)
                XCTAssertTrue(current.messages.contains {
                    $0.role == "assistant" && $0.content.contains { $0.text == "Completed the requested turn" }
                })
            }
            let sent = await gateway.sentTexts()
            let userRows = current.messages.filter { message in
                message.role == "user" && message.content.contains { $0.text == text }
            }
            XCTAssertEqual(sent, transition.permitsSend ? [text] : [], transition.rawValue)
            XCTAssertEqual(userRows.count, transition.permitsSend ? 1 : 0, transition.rawValue)
            XCTAssertEqual(current.input, transition == .explicitAgent ? text : "", transition.rawValue)
            owner.viewModel?.detachTransport()
            await appModel.operatorSession.disconnect()
        } catch {
            try? await gateway.releaseHealth()
            try? await gateway.completeRun()
            owner.viewModel?.detachTransport()
            await appModel.operatorSession.disconnect()
            throw error
        }
    }
}

@MainActor
private final class ChatSendHydrationObservation {
    private let condition: @MainActor () -> Bool
    private var continuation: CheckedContinuation<Void, Never>?

    private init(condition: @escaping @MainActor () -> Bool) {
        self.condition = condition
    }

    static func wait(until condition: @escaping @MainActor () -> Bool) async {
        let observation = ChatSendHydrationObservation(condition: condition)
        await withCheckedContinuation { continuation in
            observation.continuation = continuation
            observation.observe()
        }
        withExtendedLifetime(observation) {}
    }

    private func observe() {
        guard self.continuation != nil else { return }
        if self.condition() {
            let continuation = self.continuation
            self.continuation = nil
            continuation?.resume()
            return
        }
        withObservationTracking {
            _ = self.condition()
        } onChange: { [weak self] in
            Task { @MainActor in self?.observe() }
        }
    }
}
