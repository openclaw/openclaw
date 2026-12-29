import Foundation
import GRDB
import Testing
@testable import OpenClawChatUI
@testable import OpenClawKit

func makeOutboxStore() throws -> (
    store: OpenClawChatSQLiteTranscriptCache,
    databases: OpenClawClientDatabases,
    directory: URL)
{
    let directory = FileManager.default.temporaryDirectory
        .appendingPathComponent("chat-outbox-tests-\(UUID().uuidString)", isDirectory: true)
    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    let databases = try OpenClawClientDatabases(directoryURL: directory)
    return (databases.store(gatewayID: "gw-test"), databases, directory)
}

func outboxTestCommand(
    id: String,
    text: String,
    createdAt: Double,
    sessionKey: String = "main",
    queueMode: OpenClawChatQueueMode? = nil,
    expectedSessionSettings: OpenClawChatSessionSettingsExpectation? = OpenClawChatSessionSettingsExpectation(
        permissionMode: nil,
        toolOverrides: nil)) -> OpenClawChatOutboxCommand
{
    OpenClawChatOutboxCommand(
        id: id,
        sessionKey: sessionKey,
        deliverySessionKey: "agent:main:\(sessionKey)",
        routingContract: "per-sender|main|main",
        agentID: "main",
        text: text,
        thinking: "off",
        queueMode: queueMode,
        expectedSessionSettings: expectedSessionSettings,
        createdAt: createdAt,
        status: .queued,
        retryCount: 0,
        lastError: nil)
}

private func userTexts(_ vm: OpenClawChatViewModel) async -> [String] {
    await MainActor.run {
        vm.messages
            .filter { $0.role == "user" }
            .map { $0.content.compactMap(\.text).joined() }
    }
}

private func startupAdmissionRefusalFromWire() async throws -> GatewayResponseError {
    let socketSession = FakeGatewayWebSocketSession()
    let gateway = GatewayNodeSession()
    try await gateway.connect(
        url: #require(URL(string: "ws://startup-outbox-test.invalid")),
        credentials: .init(),
        connectOptions: GatewayConnectOptions(
            role: "operator",
            scopes: ["operator.read", "operator.write"],
            caps: [],
            commands: [],
            permissions: [:],
            clientId: "openclaw-ios-test",
            clientMode: "ui",
            clientDisplayName: "Outbox Test",
            includeDeviceIdentity: false,
            allowStoredDeviceAuth: false),
        sessionBox: WebSocketSessionBox(session: socketSession),
        onConnected: {},
        onDisconnected: { _ in },
        onInvoke: { BridgeInvokeResponse(id: $0.id, ok: true) })
    let socket = try #require(socketSession.latestTask())
    let request = Task { try await gateway.request(method: "chat.send", paramsJSON: "{}") }
    await socket.waitForSentRequests(method: "chat.send", count: 1)
    let frame = try #require(socket.sentRequests(method: "chat.send").first)
    try socket.emitResponse(id: #require(frame["id"] as? String), payload: [:], error: [
        "code": "UNAVAILABLE", "message": "Agent is preparing", "retryable": true,
        "details": ["reason": "startup-sidecars", "method": "chat.send"],
    ])
    let result = await request.result
    await gateway.disconnect()
    let error: Error? = if case let .failure(error) = result {
        error
    } else { nil }
    return try #require(error as? GatewayResponseError)
}

private struct OutboxSendError: Error, LocalizedError {
    var errorDescription: String? {
        "transport unreachable"
    }
}

actor OutboxTransportState {
    enum BranchListingBehavior: Sendable {
        case branches([OpenClawChatSessionBranch])
        case unsupportedTransport
        case legacyAdminScopeRejection
        case unknownMethodRejection
        case unsupportedTextRejection
    }

    var sessionRoutingContract = "per-sender|main|main"
    var healthy: Bool
    var withdrawsPendingInput = true
    var withdrawnRunIDs: [String] = []
    var advertisedMethods: Set<String>?
    var branchListingBehavior: BranchListingBehavior = .unsupportedTransport
    var branchListGate: OutboxTestGate?
    var branchListCalls = 0
    var routeGeneration = 0
    var sendFails: Bool
    var sendFailsAfterRecording = false
    var supportsInputCustody = false
    var activePathEntryIDs: Set<String>?
    var socketLossesRemaining = 0
    var socketLossKeys: [String] = []
    var sendRejects = false
    var sendResponseErrors = false
    var sendRestartRejections = false
    var sendStartupRejections = false
    var restartRejectedKeys: [String] = []
    var sendRoutingChanged = false
    var sendSettingsChanged = false
    var historyFails = false
    /// A slow health answer that still honors the request timeout, like the gateway request does.
    var healthDelayMs: Int?
    var healthTimeoutsMs: [Int] = []
    var activeRun: OpenClawChatInFlightRun?
    var sessionListFails = false
    var historyRequestCount = 0
    var heldSendGate: DeleteGate?
    var sendGate: OutboxTestGate?
    var sendGatesByMessage: [String: OutboxTestGate] = [:]
    var rejectedMessages: Set<String> = []
    var startedMessages: [String] = []
    var historyGate: OutboxTestGate?
    var routeLeaseGate: OutboxTestGate?
    var collaborationLease: OpenClawChatCollaborationRouteLease?
    var commandListGate: DeleteGate?
    let commandListStarted = DeleteGate()
    var sessionListGate: DeleteGate?
    let sessionListStarted = DeleteGate()
    var staleHistoryRows: [AnyCodable]?
    var historyForRequestedInput: (id: String, payload: Data)?
    /// With `staleHistoryRows`, full pages carry this cursor and cursor reads
    /// answer with an empty delta at the same tip.
    var historyDeltaCursor: String?
    private var stateWaiters: [(
        condition: @Sendable (isolated OutboxTransportState) -> Bool,
        continuation: CheckedContinuation<Void, Never>)] = []

    func withdraw(_ runID: String) -> Bool {
        self.withdrawnRunIDs.append(runID)
        return self.withdrawsPendingInput
    }

    func update(_ operation: @Sendable (isolated OutboxTransportState) -> Void) {
        operation(self)
        self.resumeStateWaiters()
    }

    func takeReceiptHistory(for ids: [String]) throws -> OpenClawChatHistoryPayload? {
        guard let fixture = self.historyForRequestedInput, ids.contains(fixture.id) else { return nil }
        self.historyForRequestedInput = nil
        return try JSONDecoder().decode(OpenClawChatHistoryPayload.self, from: fixture.payload)
    }

    func waitForState(_ condition: @escaping @Sendable (isolated OutboxTransportState) -> Bool) async {
        guard !condition(self) else { return }
        await withCheckedContinuation { continuation in
            self.stateWaiters.append((condition, continuation))
        }
    }

    private func resumeStateWaiters() {
        self.stateWaiters.removeAll { waiter in
            guard waiter.condition(self) else { return false }
            waiter.continuation.resume()
            return true
        }
    }

    func awaitCommandListGate() async {
        await self.commandListStarted.open()
        if let commandListGate {
            await commandListGate.wait()
        }
    }

    func awaitSessionListGate() async {
        await self.sessionListStarted.open()
        if let sessionListGate {
            await sessionListGate.wait()
        }
    }

    var sentIdempotencyKeys: [String] = []
    var sentMessages: [String] = []
    var patchedModels: [String?] = []
    var sentSessionKeys: [String] = []
    var sentAgentIDs: [String?] = []
    var historyRequestSessionKeys: [String] = []
    var historyRequestAgentIDs: [String?] = []
    var sentThinkingLevels: [String] = []
    var sentQueueModes: [OpenClawChatQueueMode?] = []
    var sentExpectedLeafEntryIDs: [String?] = []
    var sentReplyToIds: [String?] = []
    var sentAttachmentFileNames: [[String]] = []
    var sentSessionSettings: [OpenClawChatSessionSettingsExpectation?] = []

    init(healthy: Bool, sendFails: Bool) {
        self.healthy = healthy
        self.sendFails = sendFails
    }

    func recordHistoryRequest(sessionKey: String, agentID: String?) {
        self.historyRequestCount += 1
        self.historyRequestSessionKeys.append(sessionKey)
        self.historyRequestAgentIDs.append(agentID)
        self.resumeStateWaiters()
    }

    func recordBranchListing() -> BranchListingBehavior {
        self.branchListCalls += 1
        self.resumeStateWaiters()
        return self.branchListingBehavior
    }

    func recordStart(_ message: String) {
        self.startedMessages.append(message)
        self.resumeStateWaiters()
    }

    func recordSend(
        sessionKey: String,
        agentID: String?,
        message: String,
        idempotencyKey: String,
        thinking: String,
        expectedSessionSettings: OpenClawChatSessionSettingsExpectation? = nil,
        queueMode: OpenClawChatQueueMode? = nil,
        replyToId: String? = nil)
    {
        self.sentReplyToIds.append(replyToId)
        self.sentSessionKeys.append(sessionKey)
        self.sentAgentIDs.append(agentID)
        self.sentMessages.append(message)
        self.sentIdempotencyKeys.append(idempotencyKey)
        self.sentThinkingLevels.append(thinking)
        self.sentSessionSettings.append(expectedSessionSettings)
        self.sentQueueModes.append(queueMode)
        self.resumeStateWaiters()
    }
}

/// Scripted transport for offline-outbox flows: health is switchable, sends
/// can be forced to fail, and history synthesizes the durable user rows for
/// every accepted send (what the gateway would persist).
final class OutboxTestTransport: @unchecked Sendable, OpenClawChatTransport {
    let state: OutboxTransportState
    private let sessions: [OpenClawChatSessionEntry]
    private let supportsSlashCommands: Bool
    private let requiresRoutingContract: Bool
    private let routeUnavailableReason: String?
    private let supportsSessionSettingsCAS: Bool
    private let composerCapabilityCatalog: OpenClawChatComposerCapabilityCatalog?
    private let sessionSettingsPatchHook: (@Sendable () async throws -> Void)?
    private let stream: AsyncStream<OpenClawChatTransportEvent>
    private let continuation: AsyncStream<OpenClawChatTransportEvent>.Continuation

    init(
        healthy: Bool,
        sendFails: Bool = false,
        sessions: [OpenClawChatSessionEntry] = [],
        supportsSlashCommands: Bool = false,
        requiresRoutingContract: Bool = true,
        supportsSessionSettingsCAS: Bool = true,
        composerCapabilityCatalog: OpenClawChatComposerCapabilityCatalog? = nil,
        sessionSettingsPatchHook: (@Sendable () async throws -> Void)? = nil,
        routeUnavailableReason: String? = nil)
    {
        self.state = OutboxTransportState(healthy: healthy, sendFails: sendFails)
        self.sessions = sessions
        self.supportsSlashCommands = supportsSlashCommands
        self.requiresRoutingContract = requiresRoutingContract
        self.supportsSessionSettingsCAS = supportsSessionSettingsCAS
        self.composerCapabilityCatalog = composerCapabilityCatalog
        self.sessionSettingsPatchHook = sessionSettingsPatchHook
        self.routeUnavailableReason = routeUnavailableReason
        var cont: AsyncStream<OpenClawChatTransportEvent>.Continuation!
        self.stream = AsyncStream { c in cont = c }
        self.continuation = cont
    }

    func goOnline() async {
        await self.state.update { $0.healthy = true }
        self.continuation.yield(.health(ok: true))
    }

    func emit(_ event: OpenClawChatTransportEvent) {
        self.continuation.yield(event)
    }

    func requestHistory(sessionKey: String) async throws -> OpenClawChatHistoryPayload {
        try await self.requestHistory(sessionKey: sessionKey, agentID: nil, expectedRoute: nil)
    }

    func requestHistory(
        sessionKey: String,
        cursor: String?,
        inputRunIDs: [String]) async throws -> OpenClawChatHistoryPayload
    {
        if let history = try await self.state.takeReceiptHistory(for: inputRunIDs) { return history }
        if let cursor { return try await self.requestHistory(sessionKey: sessionKey, cursor: cursor) }
        return try await self.requestHistory(sessionKey: sessionKey)
    }

    func requestHistory(sessionKey: String, cursor: String) async throws -> OpenClawChatHistoryPayload {
        guard await self.state.historyDeltaCursor == cursor else {
            return try await self.requestHistory(sessionKey: sessionKey)
        }
        guard await self.state.healthy, await !self.state.historyFails else { throw OutboxSendError() }
        return OpenClawChatHistoryPayload(
            sessionKey: sessionKey,
            sessionId: "sess-live",
            messages: [],
            thinkingLevel: "off",
            kind: "delta",
            deltaCursor: cursor)
    }

    func gatewayAdvertisesMethod(_ method: String) async -> Bool? {
        let advertisedMethods = await state.advertisedMethods
        return advertisedMethods.map { $0.contains(method) }
    }

    var supportsSlashCommandCatalog: Bool {
        self.supportsSlashCommands
    }

    var supportsComposerCapabilities: Bool {
        self.composerCapabilityCatalog != nil
    }

    func loadComposerCapabilityCatalog(
        sessionKey _: String,
        agentID _: String?,
        isLocalDraft _: Bool) async -> OpenClawChatComposerCapabilityCatalog
    {
        self.composerCapabilityCatalog ?? OpenClawChatComposerCapabilityCatalog()
    }

    func patchSessionSettings(
        sessionKey: String,
        agentID _: String?,
        patch: OpenClawChatSessionSettingsPatch) async throws -> OpenClawChatModelPatchResult?
    {
        try await self.sessionSettingsPatchHook?()
        if let model = patch.model {
            await self.state.update { $0.patchedModels.append(model) }
            try await self.setSessionModel(sessionKey: sessionKey, model: model)
        }
        return nil
    }

    var outboxRequiresSessionRoutingContract: Bool {
        self.requiresRoutingContract
    }

    func listCommands(sessionKey _: String) async throws -> [OpenClawChatCommandChoice] {
        await self.state.awaitCommandListGate()
        return []
    }

    func listSessionBranches(
        sessionKey _: String,
        agentID _: String?) async throws -> OpenClawChatSessionBranchesResponse
    {
        await self.state.branchListGate?.wait()
        switch await self.state.recordBranchListing() {
        case let .branches(branches):
            return OpenClawChatSessionBranchesResponse(branches: branches)
        case .unsupportedTransport:
            throw NSError(
                domain: "OpenClawChatTransport",
                code: 0,
                userInfo: [NSLocalizedDescriptionKey: "sessions.branches.list not supported by this transport"])
        case .legacyAdminScopeRejection:
            throw GatewayResponseError(
                method: "sessions.branches.list",
                code: "INVALID_REQUEST",
                message: "missing scope: operator.admin",
                details: nil)
        case .unknownMethodRejection:
            throw GatewayResponseError(
                method: "sessions.branches.list",
                code: "INVALID_REQUEST",
                message: "unknown method: sessions.branches.list",
                details: nil)
        case .unsupportedTextRejection:
            throw GatewayResponseError(
                method: "sessions.branches.list",
                code: "UNSUPPORTED",
                message: "sessions.branches.list is unsupported on this gateway",
                details: nil)
        }
    }

    private func requestHistory(
        sessionKey: String,
        agentID: String?,
        expectedRoute: Int?) async throws -> OpenClawChatHistoryPayload
    {
        await self.state.recordHistoryRequest(sessionKey: sessionKey, agentID: agentID)
        await self.state.historyGate?.wait()
        if let expectedRoute, await state.routeGeneration != expectedRoute {
            throw CancellationError()
        }
        guard await self.state.healthy, await !self.state.historyFails else { throw OutboxSendError() }
        if let stale = await state.staleHistoryRows {
            // Gateway lag: the snapshot predates the just-acked send.
            return await OpenClawChatHistoryPayload(
                sessionKey: sessionKey,
                sessionId: "sess-live",
                messages: stale,
                thinkingLevel: "off",
                deltaCursor: self.state.historyDeltaCursor)
        }
        let keys = await state.sentIdempotencyKeys
        let texts = await state.sentMessages
        let sessions = await state.sentSessionKeys
        let agents = await state.sentAgentIDs
        let durableUserRows = keys.indices.compactMap { index -> AnyCodable? in
            guard index < sessions.count,
                  index < agents.count,
                  sessions[index] == sessionKey,
                  agents[index] == agentID
            else { return nil }
            let key = keys[index]
            return AnyCodable([
                "role": "user",
                "content": [["type": "text", "text": index < texts.count ? texts[index] : ""]],
                "timestamp": Double(1000 + index),
                "__openclaw": ["idempotencyKey": "\(key):user"],
            ] as [String: Any])
        }
        let activeRun = await state.activeRun
        return OpenClawChatHistoryPayload(
            sessionKey: sessionKey,
            sessionId: "sess-live",
            messages: durableUserRows,
            thinkingLevel: "off",
            sessionInfo: activeRun.map { OpenClawChatSessionInfo(hasActiveRun: true, activeRunIds: [$0.runId]) },
            inFlightRun: activeRun)
    }

    func sendMessage(
        sessionKey: String,
        message: String,
        thinking: String,
        idempotencyKey: String,
        attachments _: [OpenClawChatAttachmentPayload]) async throws -> OpenClawChatSendResponse
    {
        try await self.sendMessage(
            sessionKey: sessionKey,
            agentID: nil,
            message: message,
            thinking: thinking,
            idempotencyKey: idempotencyKey,
            expectedSessionSettings: nil,
            expectedRoute: nil)
    }

    private func sendMessage(
        sessionKey: String,
        agentID: String?,
        message: String,
        thinking: String,
        idempotencyKey: String,
        expectedSessionSettings: OpenClawChatSessionSettingsExpectation?,
        queueMode: OpenClawChatQueueMode? = nil,
        replyToId: String? = nil,
        expectedRoute: Int?) async throws -> OpenClawChatSendResponse
    {
        if let expectedRoute, await state.routeGeneration != expectedRoute {
            throw OpenClawChatTransportSendError.notDispatched
        }
        await self.state.recordStart(message)
        await self.state.sendGatesByMessage[message]?.wait()
        await self.state.sendGate?.wait()
        if let gate = await state.heldSendGate {
            // One-shot: only the first send is held so tests can pin the
            // window where the flush is mid-drain.
            await self.state.update { $0.heldSendGate = nil }
            await gate.wait()
        }
        if let expectedRoute, await state.routeGeneration != expectedRoute {
            throw OpenClawChatTransportSendError.notDispatched
        }
        if await self.state.socketLossesRemaining > 0 {
            await self.state.update {
                $0.socketLossesRemaining -= 1
                $0.socketLossKeys.append(idempotencyKey)
            }
            throw GatewayRequestSocketLost()
        }
        if await self.state.sendFails {
            throw OutboxSendError()
        }
        let isRejected = await self.state.rejectedMessages.contains(message)
        if await self.state.sendResponseErrors || isRejected {
            throw GatewayResponseError(
                method: "chat.send",
                code: "INVALID_REQUEST",
                message: "rejected",
                details: nil)
        }
        if await self.state.sendStartupRejections {
            await self.state.update { $0.restartRejectedKeys.append(idempotencyKey) }
            throw try await startupAdmissionRefusalFromWire()
        }
        if await self.state.sendRestartRejections {
            await self.state.update { $0.restartRejectedKeys.append(idempotencyKey) }
            throw GatewayResponseError(
                method: "chat.send",
                code: "UNAVAILABLE",
                message: "Gateway is restarting",
                details: ["reason": AnyCodable("gateway-restarting"), "retryable": AnyCodable(true)])
        }
        if await self.state.sendRoutingChanged {
            throw GatewayResponseError(
                method: "chat.send",
                code: "INVALID_REQUEST",
                message: "session routing changed; review and retry",
                details: [
                    "reason": AnyCodable(OpenClawChatSessionRoutingContract.changedErrorReason),
                ])
        }
        if await self.state.sendSettingsChanged {
            throw GatewayResponseError(
                method: "chat.send",
                code: "INVALID_REQUEST",
                message: "session settings changed; review and retry",
                details: ["reason": AnyCodable(OpenClawChatSessionSettingsContract.changedErrorReason)])
        }
        if await self.state.sendRejects {
            // Gateway responded but refused to start the run.
            return OpenClawChatSendResponse(runId: idempotencyKey, status: "error")
        }
        await self.state.recordSend(
            sessionKey: sessionKey,
            agentID: agentID,
            message: message,
            idempotencyKey: idempotencyKey,
            thinking: thinking,
            expectedSessionSettings: expectedSessionSettings,
            queueMode: queueMode,
            replyToId: replyToId)
        if await self.state.sendFailsAfterRecording {
            throw OutboxSendError()
        }
        return OpenClawChatSendResponse(runId: idempotencyKey, status: "accepted")
    }

    func acquireCollaborationRouteLease() async -> OpenClawChatCollaborationRouteLease? {
        await self.state.collaborationLease
    }

    func gatewayChecksExpectedLeaf() async -> Bool? {
        await self.state.supportsInputCustody
    }

    func acquireOutboxRouteLease() async -> OpenClawChatTransportRouteLeaseResult {
        await self.state.routeLeaseGate?.wait()
        if let routeUnavailableReason {
            return .unavailable(reason: routeUnavailableReason)
        }
        if !self.requiresRoutingContract {
            let transport = self
            return .available(OpenClawChatTransportRouteLease(
                sendTargetedMessage: { sessionKey, target, message, thinking, idempotencyKey, attachments in
                    try await transport.sendMessage(
                        sessionKey: sessionKey,
                        target: target,
                        message: message,
                        thinking: thinking,
                        idempotencyKey: idempotencyKey,
                        attachments: attachments)
                },
                requestHistoryWithReceipts: { sessionKey, _, ids in
                    try await transport.requestHistory(sessionKey: sessionKey, cursor: nil, inputRunIDs: ids)
                }))
        }
        let expectedRoute = await state.routeGeneration
        let routingContract = await state.sessionRoutingContract
        let transport = self
        return await .available(OpenClawChatTransportRouteLease(
            sendTargetedMessage: {
                sessionKey, target, message, thinking, idempotencyKey, attachments in
                await transport.state.update {
                    $0.sentAttachmentFileNames.append(attachments.map(\.fileName))
                    $0.sentExpectedLeafEntryIDs.append(target.expectedLeafEntryID)
                }
                if let entryID = target.expectedLeafEntryID,
                   await transport.state.activePathEntryIDs?.contains(entryID) == false
                {
                    await transport.state.sendGate?.wait()
                    throw GatewayResponseError(
                        method: "chat.send",
                        code: "INVALID_REQUEST",
                        message: "active branch changed",
                        details: ["reason": AnyCodable("active-leaf-changed")])
                }
                return try await transport.sendMessage(
                    sessionKey: sessionKey,
                    agentID: target.agentID,
                    message: message,
                    thinking: thinking,
                    idempotencyKey: idempotencyKey,
                    expectedSessionSettings: target.expectedSessionSettings,
                    queueMode: target.queueMode,
                    replyToId: target.replyToId,
                    expectedRoute: expectedRoute)
            },
            requestHistoryWithReceipts: { sessionKey, agentID, ids in
                let history = try await transport.requestHistory(
                    sessionKey: sessionKey,
                    agentID: agentID,
                    expectedRoute: expectedRoute)
                return try await transport.state.takeReceiptHistory(for: ids) ?? history
            },
            sessionRoutingContract: routingContract,
            supportsSessionSettingsCAS: self.supportsSessionSettingsCAS,
            supportsInputCustody: self.state.supportsInputCustody,
            withdrawPendingInput: { _, _, runID in await transport.state.withdraw(runID) }))
    }

    /// Gated model patch: `setSessionModel` blocks until `releaseModelPatch`
    /// so tests can hold a patch in flight while the outbox flushes.
    private let modelPatchGate = AsyncStream<Void>.makeStream()
    private let modelPatchStarted = DeleteGate()

    func releaseModelPatch() {
        self.modelPatchGate.continuation.yield(())
    }

    func modelPatchHasStarted() async -> Bool {
        await self.modelPatchStarted.opened()
    }

    func waitUntilModelPatchStarted() async {
        await self.modelPatchStarted.wait()
    }

    func setSessionModel(sessionKey _: String, model _: String?) async throws {
        await self.modelPatchStarted.open()
        var iterator = self.modelPatchGate.stream.makeAsyncIterator()
        _ = await iterator.next()
    }

    func listSessions(
        limit _: Int?,
        search _: String?,
        archived _: Bool) async throws -> OpenClawChatSessionsListResponse
    {
        await self.state.awaitSessionListGate()
        guard await !self.state.sessionListFails else { throw OutboxSendError() }
        return OpenClawChatSessionsListResponse(
            ts: nil,
            path: nil,
            count: self.sessions.count,
            defaults: nil,
            sessions: self.sessions)
    }

    func requestHealth(timeoutMs: Int) async throws -> Bool {
        await self.state.update { $0.healthTimeoutsMs.append(timeoutMs) }
        if let delayMs = await self.state.healthDelayMs {
            try await Task.sleep(nanoseconds: UInt64(min(delayMs, timeoutMs)) * 1_000_000)
            if delayMs > timeoutMs { throw URLError(.timedOut) }
        }
        return await self.state.healthy
    }

    func events() -> AsyncStream<OpenClawChatTransportEvent> {
        self.stream
    }
}

func outboxHistoryRows(_ entryIDs: [String]) -> [AnyCodable] {
    entryIDs.enumerated().map { index, id in
        AnyCodable([
            "role": "assistant",
            "content": [["type": "text", "text": id]],
            "timestamp": 500.0 + Double(index),
            "__openclaw": ["id": id],
        ] as [String: Any])
    }
}

func outboxSessionEntry(
    key: String,
    thinkingLevels: [String],
    sessionID: String? = nil,
    permissionMode: OpenClawChatPermissionMode? = nil) -> OpenClawChatSessionEntry
{
    OpenClawChatSessionEntry(
        key: key,
        kind: nil,
        displayName: nil,
        surface: nil,
        subject: nil,
        room: nil,
        space: nil,
        updatedAt: nil,
        sessionId: sessionID,
        systemSent: nil,
        abortedLastRun: nil,
        thinkingLevel: nil,
        verboseLevel: nil,
        inputTokens: nil,
        outputTokens: nil,
        totalTokens: nil,
        modelProvider: nil,
        model: nil,
        contextTokens: nil,
        thinkingLevels: thinkingLevels.map { OpenClawChatThinkingLevelOption(id: $0, label: $0) },
        permissionMode: permissionMode)
}

func makeOutboxViewModel(
    transport: OutboxTestTransport,
    outbox: any OpenClawChatCommandOutbox,
    transcriptCache: (any OpenClawChatTranscriptCache)? = nil,
    retryDelaysMs: [UInt64] = [1, 1],
    sessionKey: String = "main",
    activeAgentID: String? = "main",
    sessionRoutingContract: String? = "per-sender|main|main") async -> OpenClawChatViewModel
{
    await MainActor.run {
        let vm = OpenClawChatViewModel(
            sessionKey: sessionKey,
            transport: transport,
            activeAgentId: activeAgentID,
            sessionRoutingContract: sessionRoutingContract,
            transcriptCache: transcriptCache,
            outbox: outbox,
            modelPickerStore: ChatModelPickerStore(
                defaults: UserDefaults(
                    suiteName: "ChatViewModelOutboxTests.\(UUID().uuidString)") ?? .standard))
        vm.outboxRetryDelaysMs = retryDelaysMs
        return vm
    }
}

private func sendWhileOffline(_ vm: OpenClawChatViewModel, text: String) async throws {
    await MainActor.run {
        vm.input = text
        vm.send()
    }
    try await waitForOutboxState { !vm.isSubmittingDraft }
    #expect(await MainActor.run {
        vm.messages.contains { message in
            message.role == "user" && message.content.contains { $0.text == text }
        }
    })
}

private func storeImportOnlyTranscript(in store: OpenClawChatSQLiteTranscriptCache) async {
    await store.storeCanonicalTranscript(
        sessionKey: "main",
        agentID: "main",
        messages: OpenClawChatViewModel.decodeMessages([AnyCodable([
            "role": "assistant",
            "content": [["type": "text", "text": "Working"]],
            "timestamp": 2.0,
            "__openclaw": ["id": "cli-only", "importedFrom": "claude-cli"],
        ] as [String: Any])]),
        canonicalMessageIdempotencyKeys: [])
}

private func liveOutboxMessage(id: String) -> OpenClawChatMessage {
    OpenClawChatMessage(
        role: "assistant",
        content: [OpenClawChatMessageContent(type: "text", text: id, mimeType: nil, fileName: nil, content: nil)],
        timestamp: 3,
        transcriptMessageID: id)
}

private actor CountingTranscriptCache: OpenClawChatTranscriptCache {
    private nonisolated let base: OpenClawChatSQLiteTranscriptCache
    private(set) var transcriptLoads = 0

    init(base: OpenClawChatSQLiteTranscriptCache) {
        self.base = base
    }

    func loadSessions() async -> [OpenClawChatSessionEntry] {
        await self.base.loadSessions()
    }

    func loadTranscript(sessionKey: String) async -> [OpenClawChatMessage] {
        await self.loadTranscript(sessionKey: sessionKey, agentID: nil)
    }

    func loadTranscript(sessionKey: String, agentID: String?) async -> [OpenClawChatMessage] {
        self.transcriptLoads += 1
        return await self.base.loadTranscript(sessionKey: sessionKey, agentID: agentID)
    }

    func storeSessions(_ sessions: [OpenClawChatSessionEntry]) async {
        await self.base.storeSessions(sessions)
    }

    func storeCanonicalTranscript(
        sessionKey: String,
        agentID: String?,
        messages: [OpenClawChatMessage],
        canonicalMessageIdempotencyKeys: Set<String>) async
    {
        await self.base.storeCanonicalTranscript(
            sessionKey: sessionKey,
            agentID: agentID,
            messages: messages,
            canonicalMessageIdempotencyKeys: canonicalMessageIdempotencyKeys)
    }

    nonisolated func observeCanonicalMessageIdempotencyKeys(_ keys: Set<String>) {
        self.base.observeCanonicalMessageIdempotencyKeys(keys)
    }
}

enum UnknownBranchRow: String, CaseIterable {
    case queued, queuedUnconfirmedRetry, failedUnconfirmed, failedOther, steer

    var isUnconfirmed: Bool {
        self == .queuedUnconfirmedRetry || self == .failedUnconfirmed
    }

    var command: OpenClawChatOutboxCommand {
        var command = outboxTestCommand(
            id: "follow-up",
            text: "Also check the photos folder",
            createdAt: Date().timeIntervalSince1970,
            queueMode: self == .steer ? .steer : nil)
        switch self {
        case .queued, .steer:
            break
        case .queuedUnconfirmedRetry:
            command.lastError = OpenClawChatSQLiteTranscriptCache.outboxExplicitUnconfirmedRetry
        case .failedUnconfirmed:
            command.status = .failed
            command.lastError = OpenClawChatSQLiteTranscriptCache.outboxUnconfirmedError
        case .failedOther:
            command.status = .failed
            command.lastError = "Run failed to start (error)."
        }
        return command
    }
}

/// Protocol delegation plus switches makes race windows deterministic without copying the store contract.
actor ScriptedOutbox: OpenClawChatCommandOutbox {
    enum Forwarding { case full, minimal, holdingCancellation }

    private nonisolated let base: OpenClawChatSQLiteTranscriptCache
    private let forwarding: Forwarding
    private let parkingHook: (@Sendable () async -> Void)?
    private var loadDelayNanoseconds: UInt64 = 0
    private var enqueueRelease: DeleteGate?
    private var recoveryAvailable = true
    private var terminalWriteResult: OpenClawChatOutboxUpdateResult = .updated
    private var terminalWriteGate: OutboxTestGate?
    private var parkingAvailable = true
    private var isSuperseding = false
    private var captured = DeleteGate()
    private var snapshotRelease = DeleteGate()
    private var shouldHoldNextLoad = false
    private let enqueueStarted = DeleteGate()
    private let recoveryAttempted = DeleteGate()
    private let canceled = DeleteGate()
    private let confirmed = DeleteGate()
    private let cancellationRelease = DeleteGate()

    init(
        base: OpenClawChatSQLiteTranscriptCache,
        forwarding: Forwarding = .full,
        parkingHook: (@Sendable () async -> Void)? = nil)
    {
        self.base = base
        self.forwarding = forwarding
        self.parkingHook = parkingHook
    }

    nonisolated func changes() -> AsyncStream<OpenClawChatOutboxChange> {
        self.base.changes()
    }

    func setLoadDelayNanoseconds(_ delay: UInt64) {
        self.loadDelayNanoseconds = delay
    }

    func setRecoveryAvailable(_ available: Bool) {
        self.recoveryAvailable = available
    }

    func setTerminalWritesAvailable(_ available: Bool) {
        self.terminalWriteResult = available ? .updated : .unavailable
    }

    func setTerminalWriteResult(_ result: OpenClawChatOutboxUpdateResult) {
        self.terminalWriteResult = result
    }

    func setTerminalWriteGate(_ gate: OutboxTestGate) {
        self.terminalWriteGate = gate
    }

    func waitUntilConfirmed() async {
        await self.confirmed.wait()
    }

    func setParkingAvailable(_ available: Bool) {
        self.parkingAvailable = available
    }

    func waitUntilRecoveryAttempted() async {
        await self.recoveryAttempted.wait()
    }

    func holdEnqueue() {
        self.enqueueRelease = DeleteGate()
    }

    func waitUntilEnqueueStarted() async {
        await self.enqueueStarted.wait()
    }

    func releaseEnqueue() async {
        await self.enqueueRelease?.open()
        self.enqueueRelease = nil
    }

    func holdNextLoad() {
        self.captured = DeleteGate()
        self.snapshotRelease = DeleteGate()
        self.shouldHoldNextLoad = true
    }

    func waitUntilSnapshotCaptured() async {
        await self.captured.wait()
    }

    func releaseSnapshot() async {
        await self.snapshotRelease.open()
    }

    func waitUntilCanceled() async {
        await self.canceled.wait()
    }

    func releaseCancellation() async {
        await self.cancellationRelease.open()
    }

    func enqueueCommand(_ command: OpenClawChatOutboxCommand) async -> Bool {
        if let enqueueRelease {
            await self.enqueueStarted.open()
            await enqueueRelease.wait()
        }
        return await self.base.enqueueCommand(command)
    }

    func loadCommands() async -> [OpenClawChatOutboxCommand] {
        await self.delayLoad()
        let commands = await base.loadCommands()
        await self.finishHeldLoad()
        return commands
    }

    func loadCommandsIfAvailable() async -> [OpenClawChatOutboxCommand]? {
        await self.delayLoad()
        guard let commands = await base.loadCommandsIfAvailable() else { return nil }
        await self.finishHeldLoad()
        return commands
    }

    func loadCommandStatusesIfAvailable() async -> [(id: String, status: OpenClawChatOutboxCommand.Status)]? {
        await self.base.loadCommandStatusesIfAvailable()
    }

    private func delayLoad() async {
        guard self.loadDelayNanoseconds > 0 else { return }
        try? await Task.sleep(nanoseconds: self.loadDelayNanoseconds)
    }

    private func finishHeldLoad() async {
        if self.shouldHoldNextLoad {
            self.shouldHoldNextLoad = false
            await self.captured.open()
            await self.snapshotRelease.wait()
        }
    }

    @discardableResult
    func recoverInterruptedSends() async -> Bool {
        await self.recoveryAttempted.open()
        guard self.recoveryAvailable else { return false }
        return await self.base.recoverInterruptedSends()
    }

    func claimNextCommand() async -> OpenClawChatOutboxCommand? {
        await self.base.claimNextCommand()
    }

    func claimNextCommand(in scopes: Set<OpenClawChatOutboxScope>?) async -> OpenClawChatOutboxCommand? {
        self.isSuperseding ? nil : await self.base.claimNextCommand(in: scopes)
    }

    func markCommandQueued(
        id: String,
        attemptVersion: Int,
        retryCount: Int,
        lastError: String?) async -> OpenClawChatOutboxUpdateResult
    {
        await self.base.markCommandQueued(
            id: id,
            attemptVersion: attemptVersion,
            retryCount: retryCount,
            lastError: lastError)
    }

    func markCommandAwaitingConfirmation(id: String, attemptVersion: Int) async -> OpenClawChatOutboxUpdateResult {
        await self.base.markCommandAwaitingConfirmation(id: id, attemptVersion: attemptVersion)
    }

    func markCommandFailedIfPresent(
        id: String, attemptVersion: Int,
        retryCount: Int,
        lastError: String?) async -> OpenClawChatOutboxUpdateResult
    {
        await self.terminalWriteGate?.wait()
        switch self.terminalWriteResult {
        case .unavailable:
            return .unavailable
        case .confirmed, .missing:
            _ = await self.base.confirmCommand(id: id, attemptVersion: attemptVersion)
            return self.terminalWriteResult
        case .superseded:
            self.isSuperseding = true
            defer { self.isSuperseding = false }
            _ = await self.base.markCommandQueued(
                id: id, attemptVersion: attemptVersion, retryCount: retryCount, lastError: nil)
            _ = await self.base.claimNextCommand()
            return .superseded
        case .updated:
            break
        }
        return await self.base.markCommandFailedIfPresent(
            id: id,
            attemptVersion: attemptVersion,
            retryCount: retryCount,
            lastError: lastError)
    }

    func parkQueuedCommands(
        in scope: OpenClawChatOutboxScope,
        lastError: String) async -> Bool
    {
        await self.parkingHook?()
        guard self.parkingAvailable else { return false }
        return await self.base.parkQueuedCommands(in: scope, lastError: lastError)
    }

    func markCommandRetriedIfPresent(
        id: String,
        expectation: OpenClawChatOutboxRetryExpectation,
        agentID: String?,
        deliverySessionKey: String,
        routingContract: String,
        expectedSessionSettings: OpenClawChatSessionSettingsExpectation,
        replacementID: String?) async -> OpenClawChatOutboxUpdateResult
    {
        await self.base.markCommandRetriedIfPresent(
            id: id,
            expectation: expectation,
            agentID: agentID,
            deliverySessionKey: deliverySessionKey,
            routingContract: routingContract,
            expectedSessionSettings: expectedSessionSettings,
            replacementID: replacementID)
    }

    func cancelCommand(id: String) async -> OpenClawChatOutboxUpdateResult {
        let result = await base.cancelCommand(id: id)
        if self.forwarding == .holdingCancellation {
            await self.canceled.open()
            await self.cancellationRelease.wait()
        }
        return result
    }

    func confirmCommand(id: String, attemptVersion: Int) async -> OpenClawChatOutboxUpdateResult {
        let result = await self.base.confirmCommand(id: id, attemptVersion: attemptVersion)
        await self.confirmed.open()
        return result
    }

    func branchState(for scope: OpenClawChatOutboxScope) async -> OpenClawChatOutboxBranchState? {
        guard self.forwarding == .full else { return nil }
        return await self.base.branchState(for: scope)
    }

    func beginBranchSwitch(_ scope: OpenClawChatOutboxScope) async -> Bool {
        guard self.forwarding == .full else { return false }
        return await self.base.beginBranchSwitch(scope)
    }

    func cancelBranchSwitch(_ scope: OpenClawChatOutboxScope) async -> Bool {
        guard self.forwarding == .full else { return false }
        return await self.base.cancelBranchSwitch(scope)
    }

    func reconcileBranchScope(
        _ scope: OpenClawChatOutboxScope,
        previousState: OpenClawChatOutboxBranchState,
        activeLeafEntryID: String?,
        branchLeafEntryIDs: Set<String>,
        activeTranscriptEntryIDs: Set<String>,
        lastError: String) async -> [OpenClawChatOutboxCommand]?
    {
        guard self.forwarding == .full else { return nil }
        return await self.base.reconcileBranchScope(
            scope, previousState: previousState, activeLeafEntryID: activeLeafEntryID,
            branchLeafEntryIDs: branchLeafEntryIDs,
            activeTranscriptEntryIDs: activeTranscriptEntryIDs,
            lastError: lastError)
    }

    func confirmBranchChange(
        _ scope: OpenClawChatOutboxScope,
        activeLeafEntryID: String,
        lastError: String) async -> [OpenClawChatOutboxCommand]?
    {
        guard self.forwarding == .full else { return nil }
        return await self.base.confirmBranchChange(
            scope,
            activeLeafEntryID: activeLeafEntryID,
            lastError: lastError)
    }

    func updateLastActiveLeafEntryID(
        _ leafEntryID: String,
        expectedEpoch: Int,
        for scope: OpenClawChatOutboxScope) async -> Bool
    {
        guard self.forwarding == .full else { return false }
        return await self.base.updateLastActiveLeafEntryID(
            leafEntryID,
            expectedEpoch: expectedEpoch,
            for: scope)
    }

    func replaceDisplayOnlyLeafEntryID(
        _ leafEntryID: String,
        replacing invalidLeafEntryID: String,
        expectedEpoch: Int,
        for scope: OpenClawChatOutboxScope) async -> Bool
    {
        guard self.forwarding == .full else { return false }
        return await self.base.replaceDisplayOnlyLeafEntryID(
            leafEntryID,
            replacing: invalidLeafEntryID,
            expectedEpoch: expectedEpoch,
            for: scope)
    }

    func holdCommandsForUnknownBranch(
        in scope: OpenClawChatOutboxScope,
        observed: OpenClawChatOutboxBranchState,
        lastError: String) async -> Bool
    {
        guard self.forwarding == .full, self.parkingAvailable else { return false }
        return await self.base.holdCommandsForUnknownBranch(in: scope, observed: observed, lastError: lastError)
    }
}

@Suite(.timeLimit(.minutes(1)))
struct ChatViewModelBusySendTests {
    @Test @MainActor
    func `restored run without a chat snapshot accepts a durable text followup`() async throws {
        let (store, _, databaseDirectory) = try makeOutboxStore()
        defer { try? FileManager.default.removeItem(at: databaseDirectory) }
        let transport = OutboxTestTransport(healthy: false)
        let vm = await makeOutboxViewModel(transport: transport, outbox: store)
        defer { vm.detachTransport() }
        vm.load()
        await vm.bootstrapTask?.value
        await waitForObservedState { vm.hasRestoredOutboxMessages }
        vm.updateActiveSessionRunWithoutChatSnapshot(true)
        vm.input = "next task"
        #expect(vm.canSend)
        let send = try #require(vm.send())
        await send.value
        #expect(vm.input.isEmpty)
        #expect(await store.loadCommands().map(\.text) == ["next task"])
        #expect(vm.hasActiveSessionRunWithoutChatSnapshot)
    }

    @Test @MainActor
    func `hold choices follow the current session effective default`() async throws {
        let (store, _, databaseDirectory) = try makeOutboxStore()
        defer { try? FileManager.default.removeItem(at: databaseDirectory) }
        // The saved override differs from the effective value: only the Gateway
        // projection knows which action a normal tap will actually use.
        let queueSession = try JSONDecoder().decode(OpenClawChatSessionEntry.self, from: Data(
            #"{"key":"agent:main:main","queueMode":"steer","effectiveQueueMode":"followup"}"#.utf8))
        let transport = OutboxTestTransport(healthy: true, sessions: [queueSession])
        let vm = await makeOutboxViewModel(transport: transport, outbox: store)
        vm.load()
        await vm.bootstrapTask?.value
        vm.hasActiveSessionRunWithoutChatSnapshot = true
        vm.input = "use the shorter approach"
        #expect(vm.sendModeChoices == [.steer])

        // A refreshed projection changes the menu without creating a local default.
        vm.sessions[0].effectiveQueueMode = "steer"
        #expect(vm.sendModeChoices == [.followup])
        for mode in [nil, "collect", "steer-backlog", "future-mode"] as [String?] {
            vm.sessions[0].effectiveQueueMode = mode
            #expect(vm.sendModeChoices == [.steer, .followup])
        }
        vm.defaultFollowUpMode = .followup
        #expect(vm.sendModeChoices == [.steer])
        vm.defaultFollowUpMode = .steer
        #expect(vm.sendModeChoices == [.followup])
        vm.input = "/steer use the shorter approach"
        #expect(vm.sendModeChoices.isEmpty)
        vm.input = "use the shorter approach"
        vm.hasActiveSessionRunWithoutChatSnapshot = false
        #expect(vm.sendModeChoices.isEmpty)
    }

    @Test(arguments: ["next task", "/steer use the shorter approach"])
    @MainActor
    func `busy send accepts a visible followup without retiring the active reply`(text: String) async throws {
        let (store, _, databaseDirectory) = try makeOutboxStore()
        defer { try? FileManager.default.removeItem(at: databaseDirectory) }
        let transport = OutboxTestTransport(healthy: true)
        let vm = await makeOutboxViewModel(transport: transport, outbox: store)
        vm.pendingRunRefreshDelaysMs = []
        vm.load()
        await vm.bootstrapTask?.value
        await waitForObservedState { vm.hasRestoredOutboxMessages }

        let tool = OpenClawAgentEventPayload(
            runId: "run-active",
            seq: 1,
            stream: "tool",
            ts: 1000,
            data: ["phase": AnyCodable("start"), "name": AnyCodable("lookup"), "toolCallId": AnyCodable("tool-1")])
        let activeRun = OpenClawChatInFlightRun(runId: "run-active", text: "Working", events: [tool])
        await transport.state.update { $0.activeRun = activeRun }
        vm.handleTransportEvent(.chat(OpenClawChatEventPayload(
            runId: "run-active",
            sessionKey: "main",
            state: "delta",
            message: AnyCodable([
                "role": "assistant", "content": [["type": "text", "text": "Working"]], "timestamp": 1000.0,
            ] as [String: Any]),
            errorMessage: nil)))
        vm.handleTransportEvent(.agent(tool))
        #expect(vm.streamingAssistantText == "Working")
        #expect(vm.pendingToolCalls.map(\.toolCallId) == ["tool-1"])

        let sendGate = OutboxTestGate()
        await transport.state.update { $0.sendGate = sendGate }
        vm.input = text
        #expect(vm.canSend)
        #expect(vm.canChooseSendMode == !text.hasPrefix("/"))
        // The public Send boundary rejected this draft before the fix.
        let send = try #require(vm.send())
        await send.value
        await sendGate.waitUntilStarted()
        let flush = try #require(vm.outboxFlushTask)
        #expect(vm.input.isEmpty)
        #expect(await userTexts(vm) == [text])
        #expect(vm.messages.compactMap { vm.outboxState(for: $0.id) } == [.sending])
        #expect(vm.streamingAssistantText == "Working")
        #expect(vm.pendingToolCalls.map(\.toolCallId) == ["tool-1"])
        #expect(vm.pendingRunCount == 1)

        await sendGate.release()
        await flush.value
        #expect(await transport.state.sentMessages == [text])
        #expect(await transport.state.sentQueueModes == [nil])
        #expect(vm.streamingAssistantText == "Working")
        #expect(vm.pendingToolCalls.map(\.toolCallId) == ["tool-1"])
        #expect(vm.pendingRunCount == 1)
        #expect(await userTexts(vm) == [text])

        // A steering input can finish independently of the run consuming it.
        // Its terminal event must leave that run's live presentation intact.
        let followupID = try #require(await transport.state.sentIdempotencyKeys.first)
        await vm.handleTransportEvent(.chat(OpenClawChatEventPayload(
            runId: followupID,
            sessionKey: "main",
            state: "final",
            message: nil,
            errorMessage: nil)))?.value
        #expect(vm.streamingAssistantText == "Working")
        #expect(vm.pendingRunCount == 1)
        #expect(vm.pendingToolCalls.map(\.toolCallId) == ["tool-1"])
    }

    @Test(
        arguments: [OpenClawChatQueueMode.steer, .followup],
        ["explicit", "preference", "override"])
    @MainActor
    func `send mode survives reopening and explicit choices override the host preference`(
        mode: OpenClawChatQueueMode,
        source: String) async throws
    {
        let (store, _, databaseDirectory) = try makeOutboxStore()
        defer { try? FileManager.default.removeItem(at: databaseDirectory) }
        let offline = OutboxTestTransport(healthy: false)
        let vm = await makeOutboxViewModel(transport: offline, outbox: store)
        vm.load()
        await vm.bootstrapTask?.value
        await waitForObservedState { vm.hasRestoredOutboxMessages }
        vm.input = "use the shorter approach"
        if source != "explicit" {
            vm.hasActiveSessionRunWithoutChatSnapshot = true
            vm.defaultFollowUpMode = source == "preference" ? mode : (mode == .steer ? .followup : .steer)
        }
        let explicitMode: OpenClawChatQueueMode? = source == "preference" ? nil : mode
        let send = try #require(vm.send(queueMode: explicitMode))
        #expect(vm.send(queueMode: explicitMode) == nil)
        await send.value
        #expect(vm.input.isEmpty)
        #expect(await offline.state.sentMessages.isEmpty)
        #expect(await store.loadCommands().map(\.queueMode) == [mode])
        let bubble = try #require(vm.messages.first { $0.role == "user" })
        #expect(vm.outboxState(for: bubble.id) == .queued)
        #expect(vm.outboxQueueMode(for: bubble.id) == mode)
        vm.detachTransport()

        // A fresh view model reconstructs presentation from the journal,
        // then the leased transport consumes that same persisted choice.
        let online = OutboxTestTransport(healthy: true)
        let sendGate = OutboxTestGate()
        await online.state.update { $0.sendGate = sendGate }
        let reopened = await makeOutboxViewModel(transport: online, outbox: store)
        reopened.load()
        await reopened.bootstrapTask?.value
        await sendGate.waitUntilStarted()
        let flush = try #require(reopened.outboxFlushTask)
        let restored = try #require(reopened.messages.first { $0.role == "user" })
        #expect(reopened.outboxQueueMode(for: restored.id) == mode)
        #expect(reopened.outboxState(for: restored.id) == .sending)
        await sendGate.release()
        await flush.value
        #expect(await online.state.sentMessages == ["use the shorter approach"])
        #expect(await online.state.sentQueueModes == [mode])
        #expect(await userTexts(reopened) == ["use the shorter approach"])
        #expect(await store.loadCommands().isEmpty)
    }

    @Test(arguments: [OpenClawChatQueueMode.steer, .followup])
    @MainActor
    func `unsupported transport parks explicit intent without sending it as default`(
        mode: OpenClawChatQueueMode) async throws
    {
        let (store, _, databaseDirectory) = try makeOutboxStore()
        defer { try? FileManager.default.removeItem(at: databaseDirectory) }
        let transport = OutboxTestTransport(healthy: false, requiresRoutingContract: false)
        let vm = await makeOutboxViewModel(
            transport: transport,
            outbox: store,
            activeAgentID: nil,
            sessionRoutingContract: nil)
        vm.load()
        await vm.bootstrapTask?.value
        await waitForObservedState { vm.hasRestoredOutboxMessages }
        vm.input = "preserve my explicit choice"
        let send = try #require(vm.send(queueMode: mode))
        await send.value
        let bubble = try #require(vm.messages.first { $0.role == "user" })

        await transport.goOnline()
        await waitForObservedState { vm.outboxState(for: bubble.id)?.isFailed == true }
        let command = try #require(await store.loadCommands().first)
        #expect(command.status == .failed)
        #expect(command.queueMode == mode)
        #expect(command.lastError == OpenClawChatQueueModeUnsupportedError().localizedDescription)
        #expect(await transport.state.sentMessages.isEmpty)
    }

    @Test(arguments: [
        "/new", "/reset", "/clear", "/compact",
        "/compact keep details", " /ReSeT@main keep settings ", "/new worktree:true",
    ])
    @MainActor
    func `busy session mutations keep their draft and never enter the outbox`(text: String) async throws {
        let (store, _, databaseDirectory) = try makeOutboxStore()
        defer { try? FileManager.default.removeItem(at: databaseDirectory) }
        let transport = OutboxTestTransport(healthy: true)
        let vm = await makeOutboxViewModel(transport: transport, outbox: store)
        vm.hasActiveSessionRunWithoutChatSnapshot = true
        vm.input = text
        #expect(!vm.canSend)
        #expect(vm.send() == nil)
        #expect(vm.input == text)
        #expect(await store.loadCommands().isEmpty)
        #expect(await transport.state.sentMessages.isEmpty)
    }

    @Test @MainActor
    func `busy admission still rejects branch switches`() async throws {
        let (store, _, databaseDirectory) = try makeOutboxStore()
        defer { try? FileManager.default.removeItem(at: databaseDirectory) }
        let transport = OutboxTestTransport(healthy: true)
        let vm = await makeOutboxViewModel(transport: transport, outbox: store)
        vm.hasActiveSessionRunWithoutChatSnapshot = true
        vm.input = "next task"
        #expect(vm.canSend)
        #expect(vm.canChooseSendMode)
        let branchSwitch = vm.beginSessionBranchSwitchActivity(for: vm.currentSessionSnapshot())
        #expect(!vm.canSend)
        #expect(vm.send() == nil)
        vm.endSessionBranchSwitchActivity(branchSwitch)
        #expect(vm.canSend)
        #expect(vm.input == "next task")
        #expect(await store.loadCommands().isEmpty)
        #expect(await transport.state.sentMessages.isEmpty)
    }

    /// A photo sent while a reply runs goes out behind it, or steers it, like text: the outbox keeps
    /// its bytes and its mode, and the Gateway gets both.
    @Test(arguments: [
        (OpenClawChatQueueMode?.none, "look at this"),
        (.followup, ""),
        (.steer, "use this one instead"),
    ])
    @MainActor
    func `busy attachment drafts go out with their queue mode`(
        mode: OpenClawChatQueueMode?,
        text: String) async throws
    {
        let (store, _, databaseDirectory) = try makeOutboxStore()
        defer { try? FileManager.default.removeItem(at: databaseDirectory) }
        let transport = OutboxTestTransport(healthy: true)
        let vm = await makeOutboxViewModel(transport: transport, outbox: store)
        vm.load()
        await vm.bootstrapTask?.value
        await waitForObservedState { vm.hasRestoredOutboxMessages }
        vm.hasActiveSessionRunWithoutChatSnapshot = true
        vm.defaultFollowUpMode = .followup
        vm.input = text
        vm.attachments = [OpenClawPendingAttachment(
            url: nil,
            data: Data([1, 2, 3]),
            fileName: "photo.jpg",
            mimeType: "image/jpeg",
            preview: nil)]
        #expect(vm.canSend)
        #expect(vm.canChooseSendMode)
        let send = try #require(vm.send(queueMode: mode))
        await send.value
        #expect(vm.input.isEmpty)
        #expect(vm.attachments.isEmpty)
        if let flush = vm.outboxFlushTask { await flush.value }
        var waits = 0
        while await transport.state.sentAttachmentFileNames.isEmpty, waits < 500 {
            waits += 1
            try await Task.sleep(for: .milliseconds(10))
        }
        #expect(await transport.state.sentAttachmentFileNames == [["photo.jpg"]])
        #expect(await transport.state.sentQueueModes == [mode ?? .followup])
    }

    @Test @MainActor
    func `busy followups retain FIFO while the first delivery is suspended`() async throws {
        let (store, _, databaseDirectory) = try makeOutboxStore()
        defer { try? FileManager.default.removeItem(at: databaseDirectory) }
        let transport = OutboxTestTransport(healthy: true)
        let vm = await makeOutboxViewModel(transport: transport, outbox: store)
        vm.load()
        await vm.bootstrapTask?.value
        await waitForObservedState { vm.hasRestoredOutboxMessages }
        vm.hasActiveSessionRunWithoutChatSnapshot = true
        let sendGate = OutboxTestGate()
        await transport.state.update { $0.sendGate = sendGate }
        vm.input = "first followup"
        let first = try #require(vm.send())
        await first.value
        await sendGate.waitUntilStarted()
        let flush = try #require(vm.outboxFlushTask)
        vm.input = "second followup"
        let second = try #require(vm.send(queueMode: .followup))
        #expect(vm.send() == nil)
        await second.value
        #expect(await userTexts(vm) == ["first followup", "second followup"])
        await sendGate.release()
        await flush.value
        #expect(await transport.state.sentMessages == ["first followup", "second followup"])
        #expect(await transport.state.sentQueueModes == [nil, .followup])
        #expect(await Set(transport.state.sentIdempotencyKeys).count == 2)
        #expect(await store.loadCommands().isEmpty)
    }

    @Test(arguments: [false, true]) @MainActor
    func `image comment preserves composer and queues only selected image`(oversized: Bool) async throws {
        let (store, _, directory) = try makeOutboxStore()
        defer { try? FileManager.default.removeItem(at: directory) }
        let vm = await makeOutboxViewModel(
            transport: OutboxTestTransport(healthy: false),
            outbox: store,
            transcriptCache: store)
        vm.load()
        await vm.bootstrapTask?.value
        var image = try #require(Data(base64Encoded:
            "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4////GQAJ+wP/2hN8NwAAAABJRU5ErkJggg=="))
        let limit = GatewayAttachmentLimits.legacyClientFallback.maxImageBytes
        if oversized { image.append(Data(count: limit)) }
        let attachment = OpenClawPendingAttachment(
            url: nil,
            data: image,
            fileName: "second.png",
            mimeType: "image/png",
            type: "image",
            preview: nil)
        vm.input = "Same text"
        vm.setReplyTarget(messageID: UUID(), text: "Other message", senderLabel: "Agent", sourceMessageID: "other")
        #expect(await vm.sendImageComment(
            "Same text",
            attachment: attachment,
            replyingTo: "album",
            in: vm.currentSessionSnapshot()))
        let commands = await store.loadCommands()
        let command = try #require(commands.first)
        #expect(commands.count == 1)
        #expect(command.replyToId == "album")
        #expect(command.attachments.count == 1)
        let queued = try #require(command.attachments.first)
        if oversized {
            #expect(queued.data.count <= limit)
            #expect(queued.data.starts(with: [0xFF, 0xD8]))
            #expect(queued.mimeType == "image/jpeg" && queued.fileName == "second.jpg")
        } else {
            #expect(queued.data == image)
        }
        #expect(vm.input == "Same text")
        #expect(vm.replyTarget?.sourceMessageID == "other")
    }

    @Test @MainActor
    func `a reply queued during a run is sent linked to the original`() async throws {
        let (store, _, databaseDirectory) = try makeOutboxStore()
        defer { try? FileManager.default.removeItem(at: databaseDirectory) }
        let transport = OutboxTestTransport(healthy: true)
        let vm = await makeOutboxViewModel(transport: transport, outbox: store)
        vm.load()
        await vm.bootstrapTask?.value
        await waitForObservedState { vm.hasRestoredOutboxMessages }
        vm.hasActiveSessionRunWithoutChatSnapshot = true
        vm.setReplyTarget(messageID: UUID(), text: "1. Seed\n2. Water", senderLabel: "main", sourceMessageID: "a-1")
        vm.input = "I will start today."
        let send = try #require(vm.send(queueMode: .followup))
        await send.value
        if let flush = vm.outboxFlushTask { await flush.value }
        #expect(await transport.state.sentMessages == ["I will start today."])
        #expect(await transport.state.sentReplyToIds == ["a-1"])
    }
}

@Suite(.timeLimit(.minutes(1)))
struct ChatViewModelOutboxTests {
    @Test func `offline send queues durably and renders queued row`() async throws {
        let (store, _, databaseDirectory) = try makeOutboxStore()
        defer { try? FileManager.default.removeItem(at: databaseDirectory) }
        let transport = OutboxTestTransport(healthy: false)
        let vm = await makeOutboxViewModel(transport: transport, outbox: store)
        #expect(await MainActor.run { vm.supportsOfflineTextOutbox })

        await MainActor.run { vm.load() }
        #expect(await vm.localSendRevision == 0)
        try await sendWhileOffline(vm, text: "hello offline")
        #expect(await vm.localSendRevision == 1)

        // Nothing hit the transport; the command is durable instead.
        #expect(await transport.state.sentIdempotencyKeys.isEmpty)
        let commands = await store.loadCommands()
        #expect(commands.map(\.text) == ["hello offline"])
        #expect(commands.map(\.status) == [.queued])
        #expect(commands.map(\.sessionKey) == ["main"])
        #expect(commands.map(\.deliverySessionKey) == ["agent:main:main"])
        #expect(commands.map(\.expectedSessionSettings) == [
            OpenClawChatSessionSettingsExpectation(permissionMode: nil, toolOverrides: nil),
        ])

        // The visible row carries the queued state and the draft was cleared.
        #expect(await MainActor.run { vm.input.isEmpty })
        let queuedStates = await MainActor.run {
            vm.messages.compactMap { vm.outboxState(for: $0.id) }
        }
        #expect(queuedStates == [.queued])

        // Recreating the view model (fresh cold open, still offline)
        // restores the queued bubble from the durable store.
        let vm2 = await makeOutboxViewModel(transport: transport, outbox: store)
        await MainActor.run { vm2.load() }
        await vm2.bootstrapTask?.value
        try await waitForOutboxState { vm2.hasRestoredOutboxMessages }
        #expect(await MainActor.run { vm2.messages.contains { vm2.outboxState(for: $0.id) == .queued } })
        #expect(await userTexts(vm2) == ["hello offline"])
        #expect(await vm2.localSendRevision == 0)

        // The sidebar opens the main chat by its full key.
        let fullKey = await makeOutboxViewModel(transport: transport, outbox: store, sessionKey: "agent:main:main")
        await MainActor.run { fullKey.load() }
        await fullKey.bootstrapTask?.value
        try await waitForOutboxState { fullKey.hasRestoredOutboxMessages }
        #expect(await userTexts(fullKey) == ["hello offline"])

        // A cold launch can restore before the gateway provides its default
        // agent. The captured owner still keeps the bubble visible; replay
        // remains blocked on the route lease's owner/contract verification.
        let ownerlessColdOpen = await makeOutboxViewModel(
            transport: transport,
            outbox: store,
            activeAgentID: nil,
            sessionRoutingContract: nil)
        await MainActor.run { ownerlessColdOpen.load() }
        await ownerlessColdOpen.bootstrapTask?.value
        try await waitForOutboxState { ownerlessColdOpen.hasRestoredOutboxMessages }
        #expect(await MainActor.run {
            ownerlessColdOpen.messages.contains { ownerlessColdOpen.outboxState(for: $0.id) == .queued }
        })
        #expect(await userTexts(ownerlessColdOpen) == ["hello offline"])
    }

    @Test func `unsupported gateway keeps queued work and surfaces upgrade action`() async throws {
        let (store, _, databaseDirectory) = try makeOutboxStore()
        defer { try? FileManager.default.removeItem(at: databaseDirectory) }
        let message = OpenClawChatTransportUpgradeMessage.routingContract
        let transport = OutboxTestTransport(
            healthy: false,
            routeUnavailableReason: message)
        let vm = await makeOutboxViewModel(transport: transport, outbox: store)

        await MainActor.run { vm.load() }
        try await sendWhileOffline(vm, text: "wait for upgrade")
        // The reconnect flush publishes the upgrade guidance when its route lease is refused.
        let routeLeaseGate = OutboxTestGate()
        await transport.state.update { $0.routeLeaseGate = routeLeaseGate }
        await transport.goOnline()
        try await finishOutboxFlush(vm, at: routeLeaseGate)
        #expect(await MainActor.run { vm.errorText == message })
        #expect(await store.loadCommands().map(\.status) == [.queued])
        #expect(await transport.state.sentMessages.isEmpty)
    }

    @Test @MainActor func `confirmation during a failed branch lookup unblocks the remaining chat`() async throws {
        let (store, databases, directory) = try makeOutboxStore()
        defer {
            try? databases.close()
            try? FileManager.default.removeItem(at: directory)
        }
        let now = Date().timeIntervalSince1970
        let other = outboxTestCommand(id: "other", text: "Delivered", createdAt: now, sessionKey: "other")
        try #require(await store.enqueueCommand(other))
        let claimed = try #require(await store.claimNextCommand())
        try #require(await store.markCommandAwaitingConfirmation(
            id: claimed.id,
            attemptVersion: claimed.attemptVersion) == .updated)
        let queued = outboxTestCommand(id: "next", text: "Send now", createdAt: now)
        try #require(await store.enqueueCommand(queued))
        let gate = OutboxTestGate()
        let transport = OutboxTestTransport(healthy: true)
        await transport.state.update {
            $0.advertisedMethods = ["sessions.branches.list"]
            $0.branchListingBehavior = .legacyAdminScopeRejection
            $0.branchListGate = gate
        }
        let model = await makeOutboxViewModel(transport: transport, outbox: store, retryDelaysMs: [60000])
        defer { model.detachTransport() }
        model.allowOutboxReplayWithoutBranching(model.currentSessionSnapshot())
        model.applyTransportHealth(true)
        await gate.waitUntilStarted()
        let confirmed = await store.confirmCommand(id: claimed.id, attemptVersion: claimed.attemptVersion)
        await gate.release()
        try #require(confirmed == .updated)
        while model.outboxRetryTask == nil, await transport.state.sentMessages.isEmpty {
            try Task.checkCancellation()
            await Task.yield()
        }
        await model.outboxFlushTask?.value
        #expect(await transport.state.sentMessages == [queued.text])
        #expect(await transport.state.branchListCalls == 1)
        #expect(model.outboxRetryTask == nil)
    }

    @Test(arguments: [(true, true, false), (true, false, false), (false, true, false), (true, true, true)]) @MainActor
    func `a background chat that moved is sent only when the Gateway accepts its last read entry`(
        gatewayChecksLeaf: Bool,
        isStillOnPath: Bool,
        hasSteering: Bool) async throws
    {
        let (store, databases, directory) = try makeOutboxStore()
        defer {
            try? databases.close()
            try? FileManager.default.removeItem(at: directory)
        }
        let scope = OpenClawChatOutboxScope(sessionKey: "other", agentID: "main")
        try #require(await store.updateLastActiveLeafEntryID("last-read", expectedEpoch: 0, for: scope))
        try #require(await store.enqueueCommand(outboxTestCommand(
            id: "background", text: "Written offline", createdAt: Date().timeIntervalSince1970, sessionKey: "other")))
        if hasSteering {
            try #require(await store.enqueueCommand(outboxTestCommand(
                id: "steer", text: "Go left", createdAt: Date().timeIntervalSince1970, sessionKey: "other",
                queueMode: .steer)))
        }
        let transport = OutboxTestTransport(healthy: true)
        await transport.state.update {
            $0.supportsInputCustody = gatewayChecksLeaf
            $0.advertisedMethods = ["sessions.branches.list"]
            $0.branchListingBehavior = .branches([OpenClawChatSessionBranch(
                leafEntryId: "new-tip", headline: "", messageCount: 2, updatedAt: nil, active: true)])
            $0.activePathEntryIDs = isStillOnPath ? ["last-read", "new-tip"] : ["new-tip"]
        }
        let model = await makeOutboxViewModel(transport: transport, outbox: store, retryDelaysMs: [60000])
        defer { model.detachTransport() }
        model.applyTransportHealth(true)
        while await store.loadCommands().contains(where: { $0.status == .queued || $0.status == .sending }) {
            try Task.checkCancellation()
            await Task.yield()
        }
        await model.outboxFlushTask?.value
        let isSent = gatewayChecksLeaf && isStillOnPath
        #expect(await transport.state.sentMessages == (isSent ? ["Written offline"] : []))
        let held = await store.loadCommands()
        #expect(held.map(\.id) == (isSent ? [] : ["background"]) + (hasSteering ? ["steer"] : []))
        #expect(held.allSatisfy { $0.status == .failed })
        if !isSent { #expect(await store.branchState(for: scope)?.lastActiveLeafEntryID == "new-tip") }
    }

    @Test @MainActor func `a follow-up queued after a CLI progress note still sends against the saved leaf`() async throws {
        let (store, databases, directory) = try makeOutboxStore()
        defer {
            try? databases.close()
            try? FileManager.default.removeItem(at: directory)
        }
        let saved = AnyCodable([
            "role": "user",
            "content": [["type": "text", "text": "Hi"]],
            "timestamp": 1.0,
            "__openclaw": [
                "id": "saved",
                "seq": 1,
                "transcriptPosition": ["source": "jJNgVfRJaYtAo6MyNGqDhLcXCa600t510fw1bFuL0Ic", "rawSeq": 1],
                "importedFrom": "claude-cli",
                "externalId": "a41322dc-a11a-4735-a2fd-cc57e71270c0",
                "cliSessionId": "c995fa86-3d3e-4bd2-a673-e9d3963e539d",
            ],
        ] as [String: Any])
        let imported = AnyCodable([
            "role": "assistant",
            "content": [["type": "text", "text": "Working"]],
            "timestamp": 2.0,
            "__openclaw": [
                "id": "cli-only",
                "importedFrom": "claude-cli",
                "cliSessionId": "c995fa86-3d3e-4bd2-a673-e9d3963e539d",
                "externalId": "cli-only",
                "runId": "E77FE48C-369F-4F98-8126-0B5BC98771DF",
            ],
        ] as [String: Any])
        let transport = OutboxTestTransport(healthy: true)
        await transport.state.update {
            $0.supportsInputCustody = true
            $0.activePathEntryIDs = ["saved"]
        }
        let model = await makeOutboxViewModel(transport: transport, outbox: store, transcriptCache: store)
        defer { model.detachTransport() }
        let rows = [saved, imported]
        #expect(await model.applyHistoryPayload(
            .init(sessionKey: "main", sessionId: nil, messages: rows, thinkingLevel: nil),
            for: model.beginHistoryRequest(),
            preservingOptimisticLocalMessages: false,
            decodedMessages: await OpenClawChatViewModel.decodeMessages(rows)))
        await model.pendingCacheWriteTask?.value
        try #require(await store.enqueueCommand(outboxTestCommand(
            id: "follow-up",
            text: "Also check the photos folder",
            createdAt: Date().timeIntervalSince1970)))
        model.applyTransportHealth(true)
        while await store.loadCommands().contains(where: { $0.status == .queued || $0.status == .sending }) {
            try Task.checkCancellation()
            await Task.yield()
        }
        await model.outboxFlushTask?.value
        let sent = await transport.state.sentMessages
        let sentLeaves = await transport.state.sentExpectedLeafEntryIDs
        let remaining = await store.loadCommands()
        #expect(sent == ["Also check the photos folder"])
        #expect(sentLeaves == ["saved"])
        #expect(remaining.isEmpty)
    }

    @Test @MainActor func `a restored follow-up stays held when the cached chat is only CLI imports`() async throws {
        let (store, databases, directory) = try makeOutboxStore()
        defer {
            try? databases.close()
            try? FileManager.default.removeItem(at: directory)
        }
        await store.storeCanonicalTranscript(
            sessionKey: "main",
            agentID: "main",
            messages: await OpenClawChatViewModel.decodeMessages([AnyCodable([
                "role": "assistant",
                "content": [["type": "text", "text": "Working"]],
                "timestamp": 2.0,
                "__openclaw": [
                    "id": "cli-only",
                    "importedFrom": "claude-cli",
                    "cliSessionId": "c995fa86-3d3e-4bd2-a673-e9d3963e539d",
                    "externalId": "cli-only",
                ],
            ] as [String: Any])]),
            canonicalMessageIdempotencyKeys: [])
        try #require(await store.enqueueCommand(outboxTestCommand(
            id: "follow-up", text: "Also check the photos folder", createdAt: Date().timeIntervalSince1970)))
        let transport = OutboxTestTransport(healthy: true)
        await transport.state.update {
            $0.supportsInputCustody = true
            $0.advertisedMethods = ["sessions.branches.list"]
            $0.branchListingBehavior = .branches([OpenClawChatSessionBranch(
                leafEntryId: "new-tip", headline: "", messageCount: 2, updatedAt: nil, active: true)])
            $0.activePathEntryIDs = ["new-tip"]
        }
        let model = await makeOutboxViewModel(transport: transport, outbox: store, transcriptCache: store)
        defer { model.detachTransport() }
        model.applyTransportHealth(true)
        while await store.loadCommands().contains(where: { $0.status == .queued || $0.status == .sending }) {
            try Task.checkCancellation()
            await Task.yield()
        }
        await model.outboxFlushTask?.value
        let sent = await transport.state.sentMessages
        let held = await store.loadCommands()
        #expect(sent.isEmpty)
        #expect(held.map(\.status) == [.failed])
    }

    @Test @MainActor func `live history before recovery holds a follow-up from an import-only cache`() async throws {
        let (store, databases, directory) = try makeOutboxStore()
        defer {
            try? databases.close()
            try? FileManager.default.removeItem(at: directory)
        }
        await store.storeCanonicalTranscript(
            sessionKey: "main",
            agentID: "main",
            messages: await OpenClawChatViewModel.decodeMessages([AnyCodable([
                "role": "assistant",
                "content": [["type": "text", "text": "Working"]],
                "timestamp": 2.0,
                "__openclaw": [
                    "id": "cli-only",
                    "importedFrom": "claude-cli",
                    "cliSessionId": "c995fa86-3d3e-4bd2-a673-e9d3963e539d",
                    "externalId": "cli-only",
                ],
            ] as [String: Any])]),
            canonicalMessageIdempotencyKeys: [])
        try #require(await store.enqueueCommand(outboxTestCommand(
            id: "follow-up", text: "Also check the photos folder", createdAt: Date().timeIntervalSince1970)))
        let scope = OpenClawChatOutboxScope(sessionKey: "main", agentID: "main")
        #expect(await store.branchState(for: scope)?.lastActiveLeafEntryID == nil)
        let transport = OutboxTestTransport(healthy: true)
        await transport.state.update {
            $0.supportsInputCustody = true
            $0.advertisedMethods = ["sessions.branches.list"]
            $0.branchListingBehavior = .branches([OpenClawChatSessionBranch(
                leafEntryId: "new-tip", headline: "", messageCount: 2, updatedAt: nil, active: true)])
            $0.activePathEntryIDs = ["new-tip"]
        }
        let model = await makeOutboxViewModel(transport: transport, outbox: store, transcriptCache: store)
        defer { model.detachTransport() }
        let payload = try JSONDecoder().decode(OpenClawChatHistoryPayload.self, from: Data(#"""
        {"sessionKey":"main","messages":[
          {"role":"assistant","timestamp":2,"content":"Working","__openclaw":{"id":"cli-only","importedFrom":"claude-cli","cliSessionId":"c995fa86-3d3e-4bd2-a673-e9d3963e539d","externalId":"cli-only"}}
        ],"sessionInfo":{"key":"main","agentId":"main","activeLeafEntryId":"new-tip"}}
        """#.utf8))
        #expect(await model.applyHistoryPayload(
            payload,
            for: model.beginHistoryRequest(),
            preservingOptimisticLocalMessages: false,
            decodedMessages: await OpenClawChatViewModel.decodeMessages(payload.messages ?? [])))
        await model.pendingCacheWriteTask?.value
        model.applyTransportHealth(true)
        while await store.loadCommands().contains(where: { $0.status == .queued || $0.status == .sending }) {
            try Task.checkCancellation()
            await Task.yield()
        }
        await model.outboxFlushTask?.value
        let sent = await transport.state.sentMessages
        let sentLeaves = await transport.state.sentExpectedLeafEntryIDs
        let held = await store.loadCommands()
        #expect(sent.isEmpty)
        #expect(sentLeaves.isEmpty)
        #expect(held.map(\.status) == [.failed])
    }

    @Test @MainActor func `a live message before recovery holds a follow-up from an import-only cache`() async throws {
        let (store, databases, directory) = try makeOutboxStore()
        defer {
            try? databases.close()
            try? FileManager.default.removeItem(at: directory)
        }
        await store.storeCanonicalTranscript(
            sessionKey: "main",
            agentID: "main",
            messages: await OpenClawChatViewModel.decodeMessages([AnyCodable([
                "role": "assistant",
                "content": [["type": "text", "text": "Working"]],
                "timestamp": 2.0,
                "__openclaw": [
                    "id": "cli-only",
                    "importedFrom": "claude-cli",
                    "cliSessionId": "c995fa86-3d3e-4bd2-a673-e9d3963e539d",
                    "externalId": "cli-only",
                ],
            ] as [String: Any])]),
            canonicalMessageIdempotencyKeys: [])
        try #require(await store.enqueueCommand(outboxTestCommand(
            id: "follow-up", text: "Also check the photos folder", createdAt: Date().timeIntervalSince1970)))
        let scope = OpenClawChatOutboxScope(sessionKey: "main", agentID: "main")
        #expect(await store.branchState(for: scope)?.lastActiveLeafEntryID == nil)
        let transport = OutboxTestTransport(healthy: true)
        await transport.state.update {
            $0.supportsInputCustody = true
            $0.advertisedMethods = ["sessions.branches.list"]
            $0.branchListingBehavior = .branches([OpenClawChatSessionBranch(
                leafEntryId: "new-tip", headline: "", messageCount: 2, updatedAt: nil, active: true)])
            $0.activePathEntryIDs = ["new-tip"]
        }
        let model = await makeOutboxViewModel(transport: transport, outbox: store, transcriptCache: store)
        defer { model.detachTransport() }
        transport.emit(.sessionMessage(OpenClawSessionMessageEventPayload(
            sessionKey: "main",
            agentId: "main",
            message: OpenClawChatMessage(
                role: "assistant",
                content: [OpenClawChatMessageContent(
                    type: "text", text: "Moved", mimeType: nil, fileName: nil, content: nil)],
                timestamp: 3,
                transcriptMessageID: "new-tip"),
            messageId: "new-tip",
            messageSeq: 1)))
        while await store.branchState(for: scope)?.lastActiveLeafEntryID == nil,
              await store.loadCommands().contains(where: { $0.status == .queued })
        {
            try Task.checkCancellation()
            await Task.yield()
        }
        await model.pendingCacheWriteTask?.value
        model.applyTransportHealth(true)
        while await store.loadCommands().contains(where: { $0.status == .queued || $0.status == .sending }) {
            try Task.checkCancellation()
            await Task.yield()
        }
        await model.outboxFlushTask?.value
        let sent = await transport.state.sentMessages
        let sentLeaves = await transport.state.sentExpectedLeafEntryIDs
        let held = await store.loadCommands()
        #expect(sent.isEmpty)
        #expect(sentLeaves.isEmpty)
        #expect(held.map(\.status) == [.failed])
    }

    @Test(arguments: [
        OpenClawChatSQLiteTranscriptCache.outboxUnconfirmedError,
        OpenClawChatSQLiteTranscriptCache.outboxExplicitUnconfirmedRetry,
    ])
    @MainActor
    func `recovery keeps an unconfirmed follow-up and checks the original receipt`(
        lastError: String) async throws
    {
        let (store, databases, directory) = try makeOutboxStore()
        defer {
            try? databases.close()
            try? FileManager.default.removeItem(at: directory)
        }
        await store.storeCanonicalTranscript(
            sessionKey: "main",
            agentID: "main",
            messages: await OpenClawChatViewModel.decodeMessages([AnyCodable([
                "role": "assistant",
                "content": [["type": "text", "text": "Working"]],
                "timestamp": 2.0,
                "__openclaw": ["id": "cli-only", "importedFrom": "claude-cli"],
            ] as [String: Any])]),
            canonicalMessageIdempotencyKeys: [])
        var command = outboxTestCommand(
            id: "follow-up", text: "Also check the photos folder", createdAt: Date().timeIntervalSince1970)
        command.lastError = lastError
        try #require(await store.enqueueCommand(command))
        let transport = OutboxTestTransport(healthy: true)
        let history = Data(#"""
        {"sessionKey":"agent:main:main","messages":[
          {"role":"user","timestamp":1,"content":"Also check the photos folder","idempotencyKey":"follow-up:user","__openclaw":{"id":"landed"}}
        ]}
        """#.utf8)
        await transport.state.update {
            $0.supportsInputCustody = true
            $0.advertisedMethods = ["sessions.branches.list"]
            $0.branchListingBehavior = .branches([OpenClawChatSessionBranch(
                leafEntryId: "new-tip", headline: "", messageCount: 2, updatedAt: nil, active: true)])
            $0.activePathEntryIDs = ["new-tip"]
            $0.historyForRequestedInput = ("follow-up", history)
        }
        let model = await makeOutboxViewModel(transport: transport, outbox: store, transcriptCache: store)
        defer { model.detachTransport() }
        _ = await model.captureOutboxBranchState(for: model.currentSessionSnapshot())
        let parked = try #require(await store.loadCommands().first)
        #expect(parked.status == .failed)
        #expect(OpenClawChatSQLiteTranscriptCache.deliveryIsUnconfirmed(parked.lastError))
        model.applyTransportHealth(true)
        while await transport.state.historyForRequestedInput != nil {
            let commands = await store.loadCommands()
            if commands.isEmpty || commands.contains(where: {
                $0.lastError == "Session branch changed; review and retry this message."
            }) {
                break
            }
            try Task.checkCancellation()
            await Task.yield()
        }
        await model.outboxFlushTask?.value
        #expect(await transport.state.historyForRequestedInput == nil)
        #expect(await transport.state.sentMessages.isEmpty)
        #expect(await store.loadCommands().isEmpty)
    }

    @Test @MainActor func `repeating recovery on the same saved chat keeps the held follow-up`() async throws {
        let (store, databases, directory) = try makeOutboxStore()
        defer {
            try? databases.close()
            try? FileManager.default.removeItem(at: directory)
        }
        await store.storeCanonicalTranscript(
            sessionKey: "main",
            agentID: "main",
            messages: await OpenClawChatViewModel.decodeMessages([AnyCodable([
                "role": "assistant",
                "content": [["type": "text", "text": "Working"]],
                "timestamp": 2.0,
                "__openclaw": ["id": "cli-only", "importedFrom": "claude-cli"],
            ] as [String: Any])]),
            canonicalMessageIdempotencyKeys: [])
        var command = outboxTestCommand(
            id: "follow-up", text: "Also check the photos folder", createdAt: Date().timeIntervalSince1970)
        command.lastError = OpenClawChatSQLiteTranscriptCache.outboxUnconfirmedError
        try #require(await store.enqueueCommand(command))
        let scope = OpenClawChatOutboxScope(sessionKey: "main", agentID: "main")
        let transport = OutboxTestTransport(healthy: true)
        await transport.state.update {
            $0.supportsInputCustody = true
            $0.activePathEntryIDs = ["new-tip"]
        }
        let model = await makeOutboxViewModel(transport: transport, outbox: store, transcriptCache: store)
        defer { model.detachTransport() }
        _ = await model.captureOutboxBranchState(for: model.currentSessionSnapshot())
        let first = try #require(await store.loadCommands().first)
        let firstLeaf = await store.branchState(for: scope)?.lastActiveLeafEntryID
        _ = await model.captureOutboxBranchState(for: model.currentSessionSnapshot())
        let second = try #require(await store.loadCommands().first)
        #expect(first.status == .failed)
        #expect(OpenClawChatSQLiteTranscriptCache.deliveryIsUnconfirmed(first.lastError))
        #expect(second.status == first.status)
        #expect(second.lastError == first.lastError)
        #expect(await store.branchState(for: scope)?.lastActiveLeafEntryID == firstLeaf)
        #expect(await transport.state.sentMessages.isEmpty)
    }

    @Test(arguments: UnknownBranchRow.allCases, [
        (leaf: String?.none, needsReconciliation: false),
        (leaf: "cli-only", needsReconciliation: false),
        (leaf: nil, needsReconciliation: true),
        (leaf: "cli-only", needsReconciliation: true),
    ])
    @MainActor
    func `Try Again never resends an unconfirmed follow-up on another branch`(
        row: UnknownBranchRow,
        saved: (leaf: String?, needsReconciliation: Bool)) async throws
    {
        let (store, databases, directory) = try makeOutboxStore()
        defer {
            try? databases.close()
            try? FileManager.default.removeItem(at: directory)
        }
        let scope = OpenClawChatOutboxScope(sessionKey: "main", agentID: "main")
        await storeImportOnlyTranscript(in: store)
        if let leaf = saved.leaf {
            try #require(await store.updateLastActiveLeafEntryID(leaf, expectedEpoch: 0, for: scope))
        }
        try #require(await store.enqueueCommand(row.command))
        if saved.needsReconciliation {
            try #require(await store.demoteBranchSwitchToReconcile(scope))
        }
        let transport = OutboxTestTransport(healthy: true)
        await transport.state.update {
            $0.supportsInputCustody = true
            $0.advertisedMethods = ["sessions.branches.list"]
            $0.branchListingBehavior = .branches([OpenClawChatSessionBranch(
                leafEntryId: "new-tip", headline: "", messageCount: 2, updatedAt: nil, active: true)])
            $0.activePathEntryIDs = ["new-tip"]
            $0.staleHistoryRows = outboxHistoryRows(["new-tip"])
        }
        let model = await makeOutboxViewModel(transport: transport, outbox: store, transcriptCache: store)
        defer { model.detachTransport() }
        model.load()
        try await waitForOutboxState {
            model.hasAppliedLiveHistory && model.outboxStatesByMessageID.values.first?.isFailed == true
        }
        while await store.branchState(for: scope)?.needsReconciliation != false {
            try Task.checkCancellation()
            await Task.yield()
        }
        model.observeOutboxTranscriptTip(liveOutboxMessage(id: "new-tip"), session: model.currentSessionSnapshot())
        await model.pendingCacheWriteTask?.value
        #expect(await store.branchState(for: scope)?.lastActiveLeafEntryID == "new-tip")
        #expect(await transport.state.sentMessages.isEmpty)
        let held = try #require(await store.loadCommands().first)
        #expect(held.status == .failed)
        #expect(OpenClawChatSQLiteTranscriptCache.deliveryIsUnconfirmed(held.lastError) == row.isUnconfirmed)

        model.errorText = nil
        let messageID = try #require(model.outboxStatesByMessageID.keys.first)
        model.retryOutboxMessage(messageID)
        while model.errorText == nil, await transport.state.sentMessages.isEmpty {
            try Task.checkCancellation()
            await Task.yield()
        }
        if row.isUnconfirmed {
            #expect(await transport.state.sentMessages.isEmpty)
            let kept = try #require(await store.loadCommands().first)
            #expect(kept.status == .failed)
            #expect(kept.lastError == OpenClawChatSQLiteTranscriptCache.outboxUnconfirmedError)
            #expect(kept.attemptVersion == held.attemptVersion)
        } else {
            #expect(await transport.state.sentMessages == ["Also check the photos folder"])
            #expect(await transport.state.sentExpectedLeafEntryIDs == ["new-tip"])
        }
    }

    @Test func `holding an unknown branch keeps the saved leaf and yields to newer branch state`() async throws {
        let (store, databases, directory) = try makeOutboxStore()
        defer {
            try? databases.close()
            try? FileManager.default.removeItem(at: directory)
        }
        let scope = OpenClawChatOutboxScope(sessionKey: "main", agentID: "main")
        try #require(await store.enqueueCommand(UnknownBranchRow.failedUnconfirmed.command))
        try #require(await store.beginBranchSwitch(scope))
        let switching = try #require(await store.branchState(for: scope))
        #expect(await store.holdCommandsForUnknownBranch(in: scope, observed: switching, lastError: "held"))
        let stillSwitching = try #require(await store.branchState(for: scope))
        #expect(stillSwitching.switchPendingSince == switching.switchPendingSince)
        #expect(stillSwitching.epoch == switching.epoch)

        try #require(await store.demoteBranchSwitchToReconcile(scope))
        let observed = try #require(await store.branchState(for: scope))
        #expect(await store.holdCommandsForUnknownBranch(in: scope, observed: observed, lastError: "held"))
        let held = try #require(await store.branchState(for: scope))
        #expect(held.epoch == observed.epoch + 1)
        #expect(held.needsReconciliation)
        #expect(held.lastActiveLeafEntryID == nil)
        #expect(await store.holdCommandsForUnknownBranch(in: scope, observed: observed, lastError: "held") == false)
        #expect(await store.holdCommandsForUnknownBranch(in: scope, observed: held, lastError: "held"))
        #expect(await store.branchState(for: scope)?.epoch == held.epoch)

        let other = OpenClawChatOutboxScope(sessionKey: "other", agentID: "main")
        try #require(await store.enqueueCommand(outboxTestCommand(
            id: "other", text: "Hi", createdAt: Date().timeIntervalSince1970, sessionKey: "other")))
        let unread = try #require(await store.branchState(for: other))
        try #require(await store.updateLastActiveLeafEntryID("saved", expectedEpoch: unread.epoch, for: other))
        #expect(await store.holdCommandsForUnknownBranch(in: other, observed: unread, lastError: "held") == false)
        #expect(await store.loadCommands().first { $0.id == "other" }?.status == .queued)
    }

    @Test @MainActor func `a hold that was not saved keeps a live message from recording its branch`() async throws {
        let (store, databases, directory) = try makeOutboxStore()
        defer {
            try? databases.close()
            try? FileManager.default.removeItem(at: directory)
        }
        let scope = OpenClawChatOutboxScope(sessionKey: "main", agentID: "main")
        await storeImportOnlyTranscript(in: store)
        try #require(await store.enqueueCommand(UnknownBranchRow.queued.command))
        let outbox = ScriptedOutbox(base: store)
        await outbox.setParkingAvailable(false)
        let model = await makeOutboxViewModel(
            transport: OutboxTestTransport(healthy: true), outbox: outbox, transcriptCache: store)
        defer { model.detachTransport() }
        let session = model.currentSessionSnapshot()
        model.observeOutboxTranscriptTip(liveOutboxMessage(id: "new-tip"), session: session)
        await model.pendingCacheWriteTask?.value
        #expect(await store.branchState(for: scope)?.lastActiveLeafEntryID == nil)

        await outbox.setParkingAvailable(true)
        model.observeOutboxTranscriptTip(liveOutboxMessage(id: "new-tip"), session: session)
        await model.pendingCacheWriteTask?.value
        #expect(await store.branchState(for: scope)?.lastActiveLeafEntryID == "new-tip")
        #expect(await store.loadCommands().map(\.status) == [.failed])
    }

    @Test @MainActor func `live messages read the cached chat once while a failed message waits`() async throws {
        let (store, databases, directory) = try makeOutboxStore()
        defer {
            try? databases.close()
            try? FileManager.default.removeItem(at: directory)
        }
        let scope = OpenClawChatOutboxScope(sessionKey: "main", agentID: "main")
        await store.storeCanonicalTranscript(
            sessionKey: "main",
            agentID: "main",
            messages: OpenClawChatViewModel.decodeMessages(outboxHistoryRows(["saved"])),
            canonicalMessageIdempotencyKeys: [])
        try #require(await store.updateLastActiveLeafEntryID("saved", expectedEpoch: 0, for: scope))
        try #require(await store.enqueueCommand(UnknownBranchRow.failedOther.command))
        let cache = CountingTranscriptCache(base: store)
        let model = await makeOutboxViewModel(
            transport: OutboxTestTransport(healthy: true), outbox: store, transcriptCache: cache)
        defer { model.detachTransport() }
        for index in 1...5 {
            model.observeOutboxTranscriptTip(
                liveOutboxMessage(id: "live-\(index)"), session: model.currentSessionSnapshot())
            await model.pendingCacheWriteTask?.value
            #expect(await store.branchState(for: scope)?.lastActiveLeafEntryID == "live-\(index)")
        }
        #expect(await cache.transcriptLoads == 1)
    }

    @Test @MainActor func `live history before recovery keeps a CLI-only leaf on the cached branch`() async throws {
        let (store, databases, directory) = try makeOutboxStore()
        defer {
            try? databases.close()
            try? FileManager.default.removeItem(at: directory)
        }
        let scope = OpenClawChatOutboxScope(sessionKey: "main", agentID: "main")
        await store.storeCanonicalTranscript(
            sessionKey: "main",
            agentID: "main",
            messages: await OpenClawChatViewModel.decodeMessages([
                AnyCodable([
                    "role": "user",
                    "content": [["type": "text", "text": "Hi"]],
                    "timestamp": 1.0,
                    "__openclaw": [
                        "id": "saved",
                        "seq": 1,
                        "transcriptPosition": ["source": "jJNgVfRJaYtAo6MyNGqDhLcXCa600t510fw1bFuL0Ic", "rawSeq": 1],
                        "importedFrom": "claude-cli",
                    ],
                ] as [String: Any]),
                AnyCodable([
                    "role": "assistant",
                    "content": [["type": "text", "text": "Working"]],
                    "timestamp": 2.0,
                    "__openclaw": ["id": "cli-only", "importedFrom": "claude-cli"],
                ] as [String: Any]),
            ]),
            canonicalMessageIdempotencyKeys: [])
        try #require(await store.updateLastActiveLeafEntryID("cli-only", expectedEpoch: 0, for: scope))
        try #require(await store.enqueueCommand(outboxTestCommand(
            id: "follow-up", text: "Also check the photos folder", createdAt: Date().timeIntervalSince1970)))
        let transport = OutboxTestTransport(healthy: true)
        await transport.state.update {
            $0.supportsInputCustody = true
            $0.advertisedMethods = ["sessions.branches.list"]
            $0.branchListingBehavior = .branches([OpenClawChatSessionBranch(
                leafEntryId: "new-tip", headline: "", messageCount: 2, updatedAt: nil, active: true)])
            $0.activePathEntryIDs = ["new-tip"]
        }
        let model = await makeOutboxViewModel(transport: transport, outbox: store, transcriptCache: store)
        defer { model.detachTransport() }
        let payload = try JSONDecoder().decode(OpenClawChatHistoryPayload.self, from: Data(#"""
        {"sessionKey":"main","messages":[
          {"role":"assistant","timestamp":3,"content":"Moved","__openclaw":{"id":"new-tip","seq":1,"transcriptPosition":{"inherited":true}}}
        ],"sessionInfo":{"key":"main","agentId":"main","activeLeafEntryId":"new-tip"}}
        """#.utf8))
        #expect(await model.applyHistoryPayload(
            payload,
            for: model.beginHistoryRequest(),
            preservingOptimisticLocalMessages: false,
            decodedMessages: await OpenClawChatViewModel.decodeMessages(payload.messages ?? [])))
        await model.pendingCacheWriteTask?.value
        let storedAfterHistory = await store.branchState(for: scope)?.lastActiveLeafEntryID
        model.applyTransportHealth(true)
        while await store.loadCommands().contains(where: { $0.status == .queued || $0.status == .sending }) {
            try Task.checkCancellation()
            await Task.yield()
        }
        await model.outboxFlushTask?.value
        let sent = await transport.state.sentMessages
        let sentLeaves = await transport.state.sentExpectedLeafEntryIDs
        let held = await store.loadCommands()
        #expect(storedAfterHistory == "saved")
        #expect(sent.isEmpty)
        #expect(sentLeaves != ["new-tip"])
        #expect(held.map(\.status) == [.failed])
    }

    @Test @MainActor func `Try Again sends a follow-up held on an import-only cached chat`() async throws {
        let (store, databases, directory) = try makeOutboxStore()
        defer {
            try? databases.close()
            try? FileManager.default.removeItem(at: directory)
        }
        await store.storeCanonicalTranscript(
            sessionKey: "main",
            agentID: "main",
            messages: await OpenClawChatViewModel.decodeMessages([AnyCodable([
                "role": "assistant",
                "content": [["type": "text", "text": "Working"]],
                "timestamp": 2.0,
                "__openclaw": [
                    "id": "cli-only",
                    "importedFrom": "claude-cli",
                    "cliSessionId": "c995fa86-3d3e-4bd2-a673-e9d3963e539d",
                    "externalId": "cli-only",
                ],
            ] as [String: Any])]),
            canonicalMessageIdempotencyKeys: [])
        try #require(await store.enqueueCommand(outboxTestCommand(
            id: "follow-up", text: "Also check the photos folder", createdAt: Date().timeIntervalSince1970)))
        let transport = OutboxTestTransport(healthy: true)
        await transport.state.update {
            $0.supportsInputCustody = true
            $0.advertisedMethods = ["sessions.branches.list"]
            $0.branchListingBehavior = .branches([OpenClawChatSessionBranch(
                leafEntryId: "new-tip", headline: "", messageCount: 2, updatedAt: nil, active: true)])
            $0.activePathEntryIDs = ["new-tip"]
            $0.staleHistoryRows = [AnyCodable([
                "role": "assistant",
                "content": [["type": "text", "text": "Working"]],
                "timestamp": 2.0,
                "__openclaw": [
                    "id": "cli-only",
                    "importedFrom": "claude-cli",
                    "cliSessionId": "c995fa86-3d3e-4bd2-a673-e9d3963e539d",
                    "externalId": "cli-only",
                ],
            ] as [String: Any])]
        }
        let model = await makeOutboxViewModel(transport: transport, outbox: store, transcriptCache: store)
        defer { model.detachTransport() }
        model.load()
        try await waitForOutboxState { model.outboxStatesByMessageID.values.first?.isFailed == true }
        let held = await store.loadCommands()
        #expect(await transport.state.sentMessages.isEmpty)
        #expect(held.map(\.status) == [.failed])
        let messageID = try #require(model.outboxStatesByMessageID.keys.first)
        model.retryOutboxMessage(messageID)
        await transport.state.waitForState { $0.sentMessages == ["Also check the photos folder"] }
        let sentLeaves = await transport.state.sentExpectedLeafEntryIDs
        #expect(sentLeaves == ["new-tip"])
    }

    @Test @MainActor func `a new follow-up sends the Gateway leaf after live history`() async throws {
        let (store, databases, directory) = try makeOutboxStore()
        defer {
            try? databases.close()
            try? FileManager.default.removeItem(at: directory)
        }
        let imported = AnyCodable([
            "role": "assistant",
            "content": [["type": "text", "text": "Working"]],
            "timestamp": 2.0,
            "__openclaw": [
                "id": "cli-only",
                "importedFrom": "claude-cli",
                "cliSessionId": "c995fa86-3d3e-4bd2-a673-e9d3963e539d",
                "externalId": "cli-only",
            ],
        ] as [String: Any])
        let transport = OutboxTestTransport(healthy: true)
        await transport.state.update {
            $0.supportsInputCustody = true
            $0.activePathEntryIDs = ["saved"]
            $0.staleHistoryRows = [imported]
        }
        let model = await makeOutboxViewModel(transport: transport, outbox: store, transcriptCache: store)
        defer { model.detachTransport() }
        model.load()
        await model.bootstrapTask?.value
        try await waitForOutboxState { model.hasAppliedLiveHistory }
        let payload = try JSONDecoder().decode(OpenClawChatHistoryPayload.self, from: Data(#"""
        {"sessionKey":"main","messages":[
          {"role":"assistant","timestamp":2,"content":"Working","__openclaw":{"id":"cli-only","importedFrom":"claude-cli","cliSessionId":"c995fa86-3d3e-4bd2-a673-e9d3963e539d","externalId":"cli-only"}}
        ],"sessionInfo":{"key":"main","agentId":"main","activeLeafEntryId":"saved"}}
        """#.utf8))
        #expect(await model.applyHistoryPayload(
            payload,
            for: model.beginHistoryRequest(),
            preservingOptimisticLocalMessages: false,
            decodedMessages: await OpenClawChatViewModel.decodeMessages(payload.messages ?? [])))
        await model.pendingCacheWriteTask?.value
        let scope = OpenClawChatOutboxScope(sessionKey: "main", agentID: "main")
        let storedBeforeSend = await store.branchState(for: scope)?.lastActiveLeafEntryID
        #expect(storedBeforeSend == "saved")
        #expect(model.messages.map(\.transcriptMessageID) == ["cli-only"])
        model.updateActiveSessionRunWithoutChatSnapshot(true)
        model.input = "Also check the photos folder"
        let send = try #require(model.send())
        await send.value
        await transport.state.waitForState { $0.sentMessages == ["Also check the photos folder"] }
        let sentLeaves = await transport.state.sentExpectedLeafEntryIDs
        let remaining = await store.loadCommands()
        #expect(sentLeaves == ["saved"])
        #expect(remaining.allSatisfy { $0.status != .failed })
    }

    @Test @MainActor func `a chat that was never read still sends its queued follow-up`() async throws {
        let (store, databases, directory) = try makeOutboxStore()
        defer {
            try? databases.close()
            try? FileManager.default.removeItem(at: directory)
        }
        try #require(await store.enqueueCommand(outboxTestCommand(
            id: "follow-up", text: "Also check the photos folder", createdAt: Date().timeIntervalSince1970)))
        let transport = OutboxTestTransport(healthy: true)
        await transport.state.update {
            $0.supportsInputCustody = true
            $0.activePathEntryIDs = ["new-tip"]
        }
        let model = await makeOutboxViewModel(transport: transport, outbox: store, transcriptCache: store)
        defer { model.detachTransport() }
        model.applyTransportHealth(true)
        while await store.loadCommands().contains(where: { $0.status == .queued || $0.status == .sending }) {
            try Task.checkCancellation()
            await Task.yield()
        }
        await model.outboxFlushTask?.value
        let sent = await transport.state.sentMessages
        let sentLeaves = await transport.state.sentExpectedLeafEntryIDs
        #expect(sent == ["Also check the photos folder"])
        #expect(sentLeaves == [nil])
    }

    @Test @MainActor func `an upgraded queue replaces a CLI-only leaf from the cached original branch`() async throws {
        let (store, databases, directory) = try makeOutboxStore()
        defer {
            try? databases.close()
            try? FileManager.default.removeItem(at: directory)
        }
        let scope = OpenClawChatOutboxScope(sessionKey: "main", agentID: "main")
        await store.storeCanonicalTranscript(
            sessionKey: "main",
            agentID: "main",
            messages: await OpenClawChatViewModel.decodeMessages([
                AnyCodable([
                    "role": "user",
                    "content": [["type": "text", "text": "Hi"]],
                    "timestamp": 1.0,
                    "__openclaw": [
                        "id": "saved",
                        "seq": 1,
                        "transcriptPosition": ["source": "jJNgVfRJaYtAo6MyNGqDhLcXCa600t510fw1bFuL0Ic", "rawSeq": 1],
                        "importedFrom": "claude-cli",
                    ],
                ] as [String: Any]),
                AnyCodable([
                    "role": "assistant",
                    "content": [["type": "text", "text": "Working"]],
                    "timestamp": 2.0,
                    "__openclaw": ["id": "cli-only", "importedFrom": "claude-cli"],
                ] as [String: Any]),
            ]),
            canonicalMessageIdempotencyKeys: [])
        try #require(await store.updateLastActiveLeafEntryID("cli-only", expectedEpoch: 0, for: scope))
        try #require(await store.enqueueCommand(outboxTestCommand(
            id: "follow-up", text: "Also check the photos folder", createdAt: Date().timeIntervalSince1970)))
        let transport = OutboxTestTransport(healthy: true)
        await transport.state.update {
            $0.supportsInputCustody = true
            $0.activePathEntryIDs = ["saved"]
        }
        let model = await makeOutboxViewModel(transport: transport, outbox: store, transcriptCache: store)
        defer { model.detachTransport() }
        model.applyTransportHealth(true)
        while await store.loadCommands().contains(where: { $0.status == .queued || $0.status == .sending }) {
            try Task.checkCancellation()
            await Task.yield()
        }
        await model.outboxFlushTask?.value
        let sent = await transport.state.sentMessages
        let sentLeaves = await transport.state.sentExpectedLeafEntryIDs
        let stored = await store.branchState(for: scope)?.lastActiveLeafEntryID
        #expect(sent == ["Also check the photos folder"])
        #expect(sentLeaves == ["saved"])
        #expect(stored == "saved")
    }

    @Test @MainActor func `an upgraded CLI-only leaf is held when the cached branch cannot be established`() async throws {
        let (store, databases, directory) = try makeOutboxStore()
        defer {
            try? databases.close()
            try? FileManager.default.removeItem(at: directory)
        }
        let scope = OpenClawChatOutboxScope(sessionKey: "main", agentID: "main")
        await store.storeCanonicalTranscript(
            sessionKey: "main",
            agentID: "main",
            messages: await OpenClawChatViewModel.decodeMessages([AnyCodable([
                "role": "assistant",
                "content": [["type": "text", "text": "Working"]],
                "timestamp": 2.0,
                "__openclaw": ["id": "cli-only", "importedFrom": "claude-cli"],
            ] as [String: Any])]),
            canonicalMessageIdempotencyKeys: [])
        try #require(await store.updateLastActiveLeafEntryID("cli-only", expectedEpoch: 0, for: scope))
        try #require(await store.enqueueCommand(outboxTestCommand(
            id: "follow-up", text: "Also check the photos folder", createdAt: Date().timeIntervalSince1970)))
        let transport = OutboxTestTransport(healthy: true)
        await transport.state.update {
            $0.supportsInputCustody = true
            $0.advertisedMethods = ["sessions.branches.list"]
            $0.branchListingBehavior = .branches([OpenClawChatSessionBranch(
                leafEntryId: "new-tip", headline: "", messageCount: 2, updatedAt: nil, active: true)])
            $0.activePathEntryIDs = ["new-tip"]
        }
        let model = await makeOutboxViewModel(transport: transport, outbox: store, transcriptCache: store)
        defer { model.detachTransport() }
        model.applyTransportHealth(true)
        while await store.loadCommands().contains(where: { $0.status == .queued || $0.status == .sending }) {
            try Task.checkCancellation()
            await Task.yield()
        }
        await model.outboxFlushTask?.value
        let sent = await transport.state.sentMessages
        let stored = await store.branchState(for: scope)?.lastActiveLeafEntryID
        let held = await store.loadCommands()
        #expect(sent.isEmpty)
        #expect(held.map(\.status) == [.failed])
        #expect(stored != "new-tip")
    }

    @Test @MainActor func `a valid older stored leaf stays the queued send anchor`() async throws {
        let (store, databases, directory) = try makeOutboxStore()
        defer {
            try? databases.close()
            try? FileManager.default.removeItem(at: directory)
        }
        let scope = OpenClawChatOutboxScope(sessionKey: "main", agentID: "main")
        await store.storeCanonicalTranscript(
            sessionKey: "main",
            agentID: "main",
            messages: await OpenClawChatViewModel.decodeMessages(outboxHistoryRows(["older", "saved"])),
            canonicalMessageIdempotencyKeys: [])
        try #require(await store.updateLastActiveLeafEntryID("older", expectedEpoch: 0, for: scope))
        try #require(await store.enqueueCommand(outboxTestCommand(
            id: "follow-up", text: "Also check the photos folder", createdAt: Date().timeIntervalSince1970)))
        let transport = OutboxTestTransport(healthy: true)
        await transport.state.update {
            $0.supportsInputCustody = true
            $0.activePathEntryIDs = ["older", "saved"]
        }
        let model = await makeOutboxViewModel(transport: transport, outbox: store, transcriptCache: store)
        defer { model.detachTransport() }
        model.applyTransportHealth(true)
        while await store.loadCommands().contains(where: { $0.status == .queued || $0.status == .sending }) {
            try Task.checkCancellation()
            await Task.yield()
        }
        await model.outboxFlushTask?.value
        let sentLeaves = await transport.state.sentExpectedLeafEntryIDs
        let stored = await store.branchState(for: scope)?.lastActiveLeafEntryID
        #expect(sentLeaves == ["older"])
        #expect(stored == "older")
    }

    @Test @MainActor func `a chat saved without its last entry by an earlier version is still checked`() async throws {
        let (store, databases, directory) = try makeOutboxStore()
        defer {
            try? databases.close()
            try? FileManager.default.removeItem(at: directory)
        }
        try #require(await store.enqueueCommand(outboxTestCommand(
            id: "background", text: "Written offline", createdAt: Date().timeIntervalSince1970, sessionKey: "other")))
        await store.storeCanonicalTranscript(
            sessionKey: "other",
            agentID: "main",
            messages: OpenClawChatViewModel.decodeMessages(outboxHistoryRows(["last-read"])),
            canonicalMessageIdempotencyKeys: [])
        let transport = OutboxTestTransport(healthy: true)
        await transport.state.update {
            $0.supportsInputCustody = true
            $0.advertisedMethods = ["sessions.branches.list"]
            $0.branchListingBehavior = .branches([OpenClawChatSessionBranch(
                leafEntryId: "new-tip", headline: "", messageCount: 2, updatedAt: nil, active: true)])
            $0.activePathEntryIDs = ["new-tip"]
        }
        let model = await makeOutboxViewModel(transport: transport, outbox: store, transcriptCache: store)
        defer { model.detachTransport() }
        model.applyTransportHealth(true)
        while await store.loadCommands().contains(where: { $0.status != .failed }) {
            try Task.checkCancellation()
            await Task.yield()
        }
        #expect(await store.loadCommands().map(\.id) == ["background"])
        #expect(await transport.state.sentMessages.isEmpty)
    }

    @Test @MainActor func `Try Again after a refusal waits until the chat can be read`() async throws {
        let (store, databases, directory) = try makeOutboxStore()
        defer {
            try? databases.close()
            try? FileManager.default.removeItem(at: directory)
        }
        let scope = OpenClawChatOutboxScope(sessionKey: "main", agentID: "main")
        try #require(await store.updateLastActiveLeafEntryID("last-read", expectedEpoch: 0, for: scope))
        try #require(await store.enqueueCommand(outboxTestCommand(
            id: "held", text: "Written offline", createdAt: Date().timeIntervalSince1970)))
        let replaced = OutboxTransportState.BranchListingBehavior.branches([OpenClawChatSessionBranch(
            leafEntryId: "new-tip", headline: "", messageCount: 2, updatedAt: nil, active: true)])
        let gate = OutboxTestGate()
        let transport = OutboxTestTransport(healthy: true, sessions: [
            outboxSessionEntry(key: "main", thinkingLevels: ["off"], permissionMode: .guarded),
            outboxSessionEntry(key: "other", thinkingLevels: ["off"], permissionMode: .full),
        ])
        await transport.state.update {
            $0.supportsInputCustody = true
            $0.advertisedMethods = ["sessions.branches.list"]
            $0.branchListingBehavior = replaced
            $0.activePathEntryIDs = ["new-tip"]
            $0.sendGate = gate
        }
        let model = await makeOutboxViewModel(transport: transport, outbox: store, retryDelaysMs: [60000])
        defer { model.detachTransport() }
        model.load()
        await gate.waitUntilStarted()
        await transport.state.update { $0.branchListingBehavior = .legacyAdminScopeRejection }
        await gate.release()
        try await waitForOutboxState { model.outboxStatesByMessageID.values.first?.isFailed == true }
        await model.outboxFlushTask?.value
        model.detachTransport()

        let relaunched = await makeOutboxViewModel(transport: transport, outbox: store, retryDelaysMs: [60000])
        defer { relaunched.detachTransport() }
        relaunched.load()
        try await waitForOutboxState { !relaunched.isLoading && relaunched.sessions.count == 2 }
        try await waitForOutboxState { relaunched.outboxStatesByMessageID.values.first?.isFailed == true }
        let messageID = try #require(relaunched.outboxStatesByMessageID.keys.first)
        relaunched.retryOutboxMessage(messageID)
        try await waitForOutboxState { relaunched.errorText != nil }
        #expect(await store.loadCommands().map(\.status) == [.failed])
        #expect(await transport.state.sentMessages.isEmpty)

        let lookup = OutboxTestGate()
        await transport.state.update {
            $0.branchListingBehavior = replaced
            $0.branchListGate = lookup
        }
        relaunched.retryOutboxMessage(messageID)
        await lookup.waitUntilStarted()
        relaunched.switchSession(to: "other")
        await lookup.release()
        await transport.state.waitForState { $0.sentMessages == ["Written offline"] }
        #expect(await transport.state.sentSessionSettings.last??.permissionMode == .guarded)
    }

    @Test @MainActor func `reconnect backs off a failed branch lookup without consuming a send attempt`() async throws {
        let (store, databases, directory) = try makeOutboxStore()
        defer {
            try? databases.close()
            try? FileManager.default.removeItem(at: directory)
        }
        let command = outboxTestCommand(id: "first", text: "Still queued", createdAt: Date().timeIntervalSince1970)
        #expect(await store.enqueueCommand(command))
        let transport = OutboxTestTransport(healthy: true)
        await transport.state.update {
            $0.advertisedMethods = ["sessions.branches.list"]
            $0.branchListingBehavior = .legacyAdminScopeRejection
        }
        let model = await makeOutboxViewModel(transport: transport, outbox: store, retryDelaysMs: [60000])
        defer { model.detachTransport() }
        model.applyTransportHealth(true)
        while await transport.state.branchListCalls == 0 {
            try Task.checkCancellation()
            await Task.yield()
        }
        while model.outboxRetryTask == nil, await transport.state.branchListCalls == 1 {
            try Task.checkCancellation()
            await Task.yield()
        }
        let attempted = await transport.state.branchListCalls
        model.applyTransportHealth(false)
        #expect(attempted == 1)
        #expect(await transport.state.sentMessages.isEmpty)
        let pending = try #require(await store.loadCommands().first)
        #expect(pending.id == command.id)
        #expect(pending.status == .queued)
        #expect(pending.retryCount == 0)
        #expect(pending.attemptVersion == command.attemptVersion)

        await transport.state.update { $0.branchListingBehavior = .unsupportedTransport }
        model.applyTransportHealth(true)
        while await transport.state.sentMessages.isEmpty {
            try Task.checkCancellation()
            await Task.yield()
        }
        await model.outboxFlushTask?.value
        #expect(await transport.state.sentMessages == [command.text])
    }

    @Test func `released 2026.7.x gateway without branch listing dispatches queued send without polling branches`()
        async throws
    {
        let (store, _, databaseDirectory) = try makeOutboxStore()
        defer { try? FileManager.default.removeItem(at: databaseDirectory) }
        let transport = OutboxTestTransport(healthy: false)
        await transport.state.update {
            $0.advertisedMethods = ["chat.send", "chat.history", "sessions.list"]
            $0.branchListingBehavior = .legacyAdminScopeRejection
        }
        let vm = await makeOutboxViewModel(transport: transport, outbox: store)
        let text = "legacy gateway must flush"

        await MainActor.run { vm.load() }
        try await sendWhileOffline(vm, text: text)
        await transport.goOnline()

        await transport.state.waitForState { $0.sentMessages.count >= 1 }
        #expect(await transport.state.sentMessages == [text])
        #expect(await transport.state.branchListCalls == 0)
    }

    @Test func `modern gateway unknown-method rejection still releases queued send`() async throws {
        let (store, _, databaseDirectory) = try makeOutboxStore()
        defer { try? FileManager.default.removeItem(at: databaseDirectory) }
        let transport = OutboxTestTransport(healthy: false)
        await transport.state.update {
            $0.advertisedMethods = nil
            $0.branchListingBehavior = .unknownMethodRejection
        }
        let vm = await makeOutboxViewModel(transport: transport, outbox: store)
        let text = "unknown method still flushes"

        await MainActor.run { vm.load() }
        try await sendWhileOffline(vm, text: text)
        await transport.goOnline()

        await transport.state.waitForState { $0.sentMessages.count >= 1 }
        #expect(await transport.state.sentMessages == [text])
        #expect(await transport.state.branchListCalls >= 1)
    }

    @Test @MainActor func `branch listing unsupported matcher rejects scope denials and accepts definitive absence`() {
        #expect(!OpenClawChatViewModel.branchListingIsUnsupported(GatewayResponseError(
            method: "sessions.branches.list",
            code: "INVALID_REQUEST",
            message: "missing scope: operator.admin",
            details: nil)))
        #expect(OpenClawChatViewModel.branchListingIsUnsupported(GatewayResponseError(
            method: "sessions.branches.list",
            code: "INVALID_REQUEST",
            message: "unknown method: sessions.branches.list",
            details: nil)))
        #expect(OpenClawChatViewModel.branchListingIsUnsupported(GatewayResponseError(
            method: "sessions.branches.list",
            code: "UNSUPPORTED",
            message: "sessions.branches.list is unsupported on this gateway",
            details: nil)))
        #expect(OpenClawChatViewModel.branchListingIsUnsupported(
            OpenClawChatViewModel.BranchListingUnadvertisedError()))
    }

    @Test func `explicit unsupported reply on a pre-catalog gateway still releases queued send`() async throws {
        let (store, _, databaseDirectory) = try makeOutboxStore()
        defer { try? FileManager.default.removeItem(at: databaseDirectory) }
        let transport = OutboxTestTransport(healthy: false)
        await transport.state.update {
            $0.advertisedMethods = nil
            $0.branchListingBehavior = .unsupportedTextRejection
        }
        let vm = await makeOutboxViewModel(transport: transport, outbox: store)
        let text = "explicit unsupported still flushes"

        await MainActor.run { vm.load() }
        try await sendWhileOffline(vm, text: text)
        await transport.goOnline()

        await transport.state.waitForState { $0.sentMessages.count >= 1 }
        #expect(await transport.state.sentMessages == [text])
        #expect(await transport.state.branchListCalls >= 1)
    }

    @Test func `offline queue persists the effective thinking level`() async throws {
        let (store, _, databaseDirectory) = try makeOutboxStore()
        defer { try? FileManager.default.removeItem(at: databaseDirectory) }
        let sessions = [outboxSessionEntry(key: "main", thinkingLevels: ["off"])]
        let transport = OutboxTestTransport(healthy: false, sessions: sessions)
        let vm = await makeOutboxViewModel(transport: transport, outbox: store)

        await MainActor.run { vm.load() }
        await MainActor.run {
            vm.sessions = sessions
            vm.preferredThinkingLevel = "ultra"
            vm.syncThinkingLevelOptions()
        }
        #expect(await MainActor.run { !vm.showsThinkingPicker })

        try await sendWhileOffline(vm, text: "persist the send-safe level")
        #expect(await store.loadCommands().map(\.thinking) == ["off"])
    }

    @Test func `inert outbox does not capability gate healthy live chat`() async throws {
        let (store, _, databaseDirectory) = try makeOutboxStore()
        defer { try? FileManager.default.removeItem(at: databaseDirectory) }
        let transport = OutboxTestTransport(
            healthy: true,
            routeUnavailableReason: OpenClawChatTransportUpgradeMessage.routingContract)
        let vm = await makeOutboxViewModel(transport: transport, outbox: store)

        await MainActor.run { vm.load() }
        await vm.bootstrapTask?.value
        try await waitForOutboxState { vm.hasRestoredOutboxMessages }
        #expect(await MainActor.run { !vm.isLoading })
        #expect(await MainActor.run { vm.healthOK })
        #expect(await MainActor.run { vm.errorText == nil })

        var parked = outboxTestCommand(id: "c-parked", text: "review me", createdAt: 1)
        parked.status = .failed
        parked.lastError = OpenClawChatSQLiteTranscriptCache.outboxChangedTargetError
        #expect(await store.enqueueCommand(parked))
        let parkedVM = await makeOutboxViewModel(transport: transport, outbox: store)
        await MainActor.run { parkedVM.load() }
        await parkedVM.bootstrapTask?.value
        try await waitForOutboxState { parkedVM.hasRestoredOutboxMessages }
        #expect(await MainActor.run { !parkedVM.isLoading })
        #expect(await MainActor.run { parkedVM.healthOK })
        #expect(await MainActor.run { parkedVM.errorText == nil })
    }

    @Test func `legacy transport preserves its untargeted session key`() async throws {
        let (store, _, databaseDirectory) = try makeOutboxStore()
        defer { try? FileManager.default.removeItem(at: databaseDirectory) }
        let transport = OutboxTestTransport(healthy: false, requiresRoutingContract: false)
        let vm = await makeOutboxViewModel(
            transport: transport,
            outbox: store,
            sessionKey: "OpaquePeer",
            activeAgentID: nil,
            sessionRoutingContract: nil)

        await MainActor.run { vm.load() }
        try await sendWhileOffline(vm, text: "legacy route")
        let command = try #require(await store.claimNextCommand())
        #expect(command.deliverySessionKey == "OpaquePeer")
        #expect(command.agentID == nil)
        #expect(await store.markCommandFailedIfPresent(
            id: command.id,
            attemptVersion: command.attemptVersion,
            retryCount: 1,
            lastError: "legacy failure") == .updated)

        let retryView = await makeOutboxViewModel(
            transport: transport,
            outbox: store,
            sessionKey: "OpaquePeer",
            activeAgentID: nil,
            sessionRoutingContract: nil)
        await MainActor.run { retryView.load() }
        await retryView.bootstrapTask?.value
        try await waitForOutboxState { retryView.hasRestoredOutboxMessages }
        #expect(await MainActor.run {
            retryView.messages.contains { retryView.outboxState(for: $0.id)?.isFailed == true }
        })
        let failedMessageID = try #require(await MainActor.run { retryView.messages.last?.id })
        await MainActor.run { retryView.retryOutboxMessage(failedMessageID) }
        try await waitForOutboxState { retryView.outboxState(for: failedMessageID) == .queued }
        #expect(await store.loadCommands().first?.status == .queued)

        await transport.goOnline()
        await transport.state.waitForState { $0.sentMessages.count >= 1 }
        #expect(await transport.state.sentMessages == ["legacy route"])
        #expect(await transport.state.sentSessionKeys == ["OpaquePeer"])
        #expect(await transport.state.sentAgentIDs == [nil])
    }

    @Test func `reserved unknown session stays unscoped in durable delivery`() async throws {
        let (store, _, databaseDirectory) = try makeOutboxStore()
        defer { try? FileManager.default.removeItem(at: databaseDirectory) }
        let transport = OutboxTestTransport(healthy: false)
        let vm = await makeOutboxViewModel(
            transport: transport,
            outbox: store,
            sessionKey: "unknown")

        await MainActor.run { vm.load() }
        try await sendWhileOffline(vm, text: "reserved route")
        let command = try #require(await store.loadCommands().first)

        #expect(command.deliverySessionKey == "unknown")
        #expect(command.agentID == nil)

        await transport.goOnline()
        await transport.state.waitForState { $0.sentMessages.count >= 1 }
        #expect(await transport.state.sentMessages == ["reserved route"])
        #expect(await transport.state.sentSessionKeys == ["unknown"])
        #expect(await transport.state.sentAgentIDs == [nil])
    }

    @Test(arguments: ["global", "main"])
    func `mutable alias queued turn keeps its original agent target`(_ sessionKey: String) async throws {
        let (store, _, databaseDirectory) = try makeOutboxStore()
        defer { try? FileManager.default.removeItem(at: databaseDirectory) }
        let offlineTransport = OutboxTestTransport(healthy: false)
        let agentAView = await makeOutboxViewModel(
            transport: offlineTransport,
            outbox: store,
            transcriptCache: store,
            sessionKey: sessionKey,
            activeAgentID: "agent-a")
        await MainActor.run { agentAView.load() }
        try await sendWhileOffline(agentAView, text: "for agent A")
        #expect(await store.loadCommands().map(\.agentID) == ["agent-a"])

        let reconnectTransport = OutboxTestTransport(healthy: false)
        let sendGate = OutboxTestGate()
        await reconnectTransport.state.update { $0.sendGate = sendGate }
        let agentBView = await makeOutboxViewModel(
            transport: reconnectTransport,
            outbox: store,
            transcriptCache: store,
            sessionKey: sessionKey,
            activeAgentID: "agent-b")
        await MainActor.run { agentBView.load() }
        await agentBView.bootstrapTask?.value
        try await waitForOutboxState { agentBView.hasRestoredOutboxMessages }
        #expect(await userTexts(agentBView).isEmpty)

        await reconnectTransport.goOnline()
        try await finishOutboxFlush(agentBView, at: sendGate)
        #expect(await store.loadCommands().isEmpty)
        let deliverySessionKey = sessionKey == "global" ? "global" : "agent:agent-a:main"
        #expect(await reconnectTransport.state.sentSessionKeys == [deliverySessionKey])
        #expect(await reconnectTransport.state.sentAgentIDs == ["agent-a"])
        #expect(await reconnectTransport.state.historyRequestAgentIDs.contains("agent-a"))
        #expect(await store.loadTranscript(sessionKey: sessionKey, agentID: "agent-a")
            .map { $0.content.compactMap(\.text).joined() } == ["for agent A"])
        #expect(await store.loadTranscript(sessionKey: sessionKey, agentID: "agent-b").isEmpty)
    }

    @Test func `reconnect waits for canonical session metadata before flushing Ultra`() async throws {
        let (store, _, databaseDirectory) = try makeOutboxStore()
        defer { try? FileManager.default.removeItem(at: databaseDirectory) }
        #expect(await store.updateLastActiveLeafEntryID(
            "leaf-new",
            expectedEpoch: 0,
            for: OpenClawChatOutboxScope(sessionKey: "main", agentID: "main")))
        #expect(await store.updateLastActiveLeafEntryID(
            "leaf-new",
            expectedEpoch: 0,
            for: OpenClawChatOutboxScope(sessionKey: "main", agentID: nil)))
        #expect(await store.enqueueCommand(OpenClawChatOutboxCommand(
            id: "alpha-ultra",
            sessionKey: "main",
            deliverySessionKey: "agent:alpha:main",
            routingContract: "per-sender|main|main",
            agentID: "alpha",
            text: "use canonical Luna metadata",
            thinking: "ultra",
            expectedSessionSettings: OpenClawChatSessionSettingsExpectation(permissionMode: nil, toolOverrides: nil),
            createdAt: Date().timeIntervalSince1970,
            status: .queued,
            retryCount: 0,
            lastError: nil)))
        let listGate = DeleteGate()
        let sessions = [
            outboxSessionEntry(key: "agent:alpha:main", thinkingLevels: ["off", "max"]),
            outboxSessionEntry(key: "agent:beta:main", thinkingLevels: ["off", "ultra"]),
        ]
        let transport = OutboxTestTransport(healthy: false, sessions: sessions)
        let sendGate = OutboxTestGate()
        await transport.state.update {
            $0.sessionListGate = listGate
            $0.sendGate = sendGate
        }
        let vm = await makeOutboxViewModel(
            transport: transport,
            outbox: store,
            sessionKey: "main",
            activeAgentID: "beta")

        await MainActor.run { vm.load() }
        await transport.goOnline()
        await transport.state.sessionListStarted.wait()
        try await Task.sleep(for: .milliseconds(50))
        #expect(await transport.state.sentMessages.isEmpty)
        #expect(await store.loadCommands().map(\.status) == [.queued])

        await listGate.open()
        try await finishOutboxFlush(vm, at: sendGate)
        #expect(await store.loadCommands().isEmpty)
        #expect(await transport.state.sentSessionKeys == ["agent:alpha:main"])
        #expect(await transport.state.sentAgentIDs == ["alpha"])
        #expect(await transport.state.sentThinkingLevels == ["max"])
    }

    @Test(arguments: [false, true])
    @MainActor
    func `a previous session list failure cannot disconnect a healthy chat`(switchChats: Bool) async throws {
        let (store, _, directory) = try makeOutboxStore()
        defer { try? FileManager.default.removeItem(at: directory) }
        let transport = OutboxTestTransport(healthy: true)
        let oldList = DeleteGate()
        let newHistory = OutboxTestGate()
        await transport.state.update {
            $0.sessionListGate = oldList
            $0.sessionListFails = true
            $0.historyGate = newHistory
        }
        let vm = await makeOutboxViewModel(transport: transport, outbox: store)
        vm.applyTransportHealth(true, refreshSessionsOnReconnect: false)
        let request = Task { await vm.fetchSessions(limit: 50, sessionSnapshot: vm.currentSessionSnapshot()) }
        await transport.state.sessionListStarted.wait()

        if switchChats {
            vm.switchSession(to: "agent:main:next")
            await newHistory.waitUntilStarted()
        } else {
            vm.applyTransportHealth(false)
        }
        vm.applyTransportHealth(true, refreshSessionsOnReconnect: false)
        #expect(vm.healthOK && !vm.hasCurrentSessionMetadata)
        await oldList.open()
        await request.value
        #expect(vm.healthOK)

        vm.detachTransport()
        if switchChats { await newHistory.release() }
    }

    @Test func `reconnect retries metadata after a transient session list failure`() async throws {
        let (store, _, databaseDirectory) = try makeOutboxStore()
        defer { try? FileManager.default.removeItem(at: databaseDirectory) }
        #expect(await store.enqueueCommand(outboxTestCommand(
            id: "retry-metadata",
            text: "send after retry",
            createdAt: Date().timeIntervalSince1970)))
        let transport = OutboxTestTransport(healthy: false)
        let sendGate = OutboxTestGate()
        await transport.state.update {
            $0.sessionListFails = true
            $0.sendGate = sendGate
        }
        let vm = await makeOutboxViewModel(transport: transport, outbox: store)

        await MainActor.run { vm.load() }
        await transport.goOnline()
        await transport.state.sessionListStarted.wait()
        try await waitForOutboxState { !vm.healthOK }
        #expect(await MainActor.run { !vm.healthOK })
        #expect(await store.loadCommands().map(\.status) == [.queued])

        await transport.state.update { $0.sessionListFails = false }
        await transport.goOnline()
        try await finishOutboxFlush(vm, at: sendGate)
        #expect(await store.loadCommands().isEmpty)
        #expect(await transport.state.sentMessages == ["send after retry"])
    }

    @Test func `unscoped opaque peer ID preserves case in its durable target`() async throws {
        let (store, _, databaseDirectory) = try makeOutboxStore()
        defer { try? FileManager.default.removeItem(at: databaseDirectory) }
        let sessionKey = "Matrix:Channel:!MixedRoomAbCdEf:example.org"
        let transport = OutboxTestTransport(healthy: false)
        let sendGate = OutboxTestGate()
        await transport.state.update { $0.sendGate = sendGate }
        let vm = await makeOutboxViewModel(
            transport: transport,
            outbox: store,
            sessionKey: sessionKey,
            activeAgentID: "agent-a")
        await MainActor.run { vm.load() }
        try await sendWhileOffline(vm, text: "preserve opaque room")

        let command = try #require(await store.loadCommands().first)
        #expect(command.deliverySessionKey == "agent:agent-a:\(sessionKey)")

        await transport.goOnline()
        try await finishOutboxFlush(vm, at: sendGate)
        #expect(await store.loadCommands().isEmpty)
        #expect(await transport.state.sentSessionKeys == ["agent:agent-a:\(sessionKey)"])
    }

    @Test func `changed default agent parks command visibly for retry`() async throws {
        let (store, _, databaseDirectory) = try makeOutboxStore()
        defer { try? FileManager.default.removeItem(at: databaseDirectory) }
        let oldTransport = OutboxTestTransport(healthy: false)
        await oldTransport.state.update { $0.sessionRoutingContract = "per-sender|main|agent-a" }
        let oldView = await makeOutboxViewModel(
            transport: oldTransport,
            outbox: store,
            activeAgentID: "agent-a",
            sessionRoutingContract: "per-sender|main|agent-a")
        await MainActor.run { oldView.load() }
        try await sendWhileOffline(oldView, text: "old main target")

        let newTransport = OutboxTestTransport(healthy: false)
        await newTransport.state.update { $0.sessionRoutingContract = "per-sender|main|agent-b" }
        let outbox = ScriptedOutbox(base: store)
        let terminalGate = OutboxTestGate()
        await outbox.setTerminalWriteGate(terminalGate)
        let newView = await makeOutboxViewModel(
            transport: newTransport,
            outbox: outbox,
            activeAgentID: "agent-b",
            sessionRoutingContract: "per-sender|main|agent-b")
        await MainActor.run { newView.load() }

        await newTransport.goOnline()
        try await finishOutboxFlush(newView, at: terminalGate)
        #expect(await store.loadCommands().map(\.status) == [.failed])
        #expect(await store.loadCommands().first?.lastError ==
            OpenClawChatSQLiteTranscriptCache.outboxChangedTargetError)
        #expect(await newTransport.state.sentMessages.isEmpty)
        #expect(await MainActor.run {
            newView.messages.contains { newView.outboxState(for: $0.id)?.isFailed == true }
        })

        let messageID = try #require(await MainActor.run {
            newView.messages.first { newView.outboxState(for: $0.id)?.isFailed == true }?.id
        })
        let sendGate = OutboxTestGate()
        await newTransport.state.update { $0.sendGate = sendGate }
        await MainActor.run { newView.retryOutboxMessage(messageID) }
        try await finishOutboxFlush(newView, at: sendGate)
        #expect(await store.loadCommands().isEmpty)
        #expect(await newTransport.state.sentAgentIDs == ["agent-b"])
        #expect(await newTransport.state.sentSessionKeys == ["agent:agent-b:main"])
    }

    @Test func `atomic gateway routing rejection parks without retrying`() async throws {
        let (store, _, databaseDirectory) = try makeOutboxStore()
        defer { try? FileManager.default.removeItem(at: databaseDirectory) }
        let transport = OutboxTestTransport(healthy: false)
        let vm = await makeOutboxViewModel(transport: transport, outbox: store)
        await MainActor.run { vm.load() }
        try await sendWhileOffline(vm, text: "do not cross config reload")

        let sendGate = OutboxTestGate()
        await transport.state.update {
            $0.sendRoutingChanged = true
            $0.sendGate = sendGate
        }
        await transport.goOnline()
        try await finishOutboxFlush(vm, at: sendGate)
        #expect(await store.loadCommands().first?.status == .failed)
        let command = try #require(await store.loadCommands().first)
        #expect(command.lastError == OpenClawChatSQLiteTranscriptCache.outboxChangedTargetError)
        #expect(command.retryCount == 0)
        #expect(await transport.state.sentMessages.isEmpty)
    }

    @Test func `failed alias row remains reachable after owner change`() async throws {
        let (store, _, databaseDirectory) = try makeOutboxStore()
        defer { try? FileManager.default.removeItem(at: databaseDirectory) }
        #expect(await store.enqueueCommand(OpenClawChatOutboxCommand(
            id: "c-old-failure",
            sessionKey: "main",
            deliverySessionKey: "agent:agent-a:main",
            routingContract: "per-sender|main|agent-a",
            agentID: "agent-a",
            text: "review old failure",
            thinking: "off",
            expectedSessionSettings: OpenClawChatSessionSettingsExpectation(permissionMode: nil, toolOverrides: nil),
            createdAt: Date().timeIntervalSince1970,
            status: .failed,
            retryCount: 1,
            lastError: OpenClawChatSQLiteTranscriptCache.outboxExpiredError)))
        let transport = OutboxTestTransport(healthy: false)
        let vm = await makeOutboxViewModel(
            transport: transport,
            outbox: store,
            activeAgentID: "agent-b",
            sessionRoutingContract: "per-sender|main|agent-b")

        await MainActor.run { vm.load() }
        await vm.bootstrapTask?.value
        try await waitForOutboxState { vm.hasRestoredOutboxMessages }
        #expect(await MainActor.run { vm.messages.contains { vm.outboxState(for: $0.id)?.isFailed == true } })
        let messageID = try #require(await MainActor.run { vm.messages.last?.id })
        await MainActor.run { vm.deleteOutboxMessage(messageID) }
        try await waitForOutboxState { !vm.messages.contains { $0.id == messageID } }
        #expect(await store.loadCommands().isEmpty)
    }

    @Test func `ownerless global retry stays failed without a selected agent`() async throws {
        let (store, _, databaseDirectory) = try makeOutboxStore()
        defer { try? FileManager.default.removeItem(at: databaseDirectory) }
        #expect(await store.enqueueCommand(OpenClawChatOutboxCommand(
            id: "c-ownerless",
            sessionKey: "global",
            text: "choose my owner",
            thinking: "off",
            expectedSessionSettings: OpenClawChatSessionSettingsExpectation(permissionMode: nil, toolOverrides: nil),
            createdAt: Date().timeIntervalSince1970,
            status: .failed,
            retryCount: 0,
            lastError: OpenClawChatSQLiteTranscriptCache.outboxUnknownTargetError)))
        let transport = OutboxTestTransport(healthy: false)
        let vm = await makeOutboxViewModel(
            transport: transport,
            outbox: store,
            sessionKey: "global",
            activeAgentID: nil)
        await MainActor.run { vm.load() }
        await vm.bootstrapTask?.value
        try await waitForOutboxState { vm.hasRestoredOutboxMessages }
        #expect(await MainActor.run { vm.messages.contains { vm.outboxState(for: $0.id)?.isFailed == true } })
        let messageID = try #require(await MainActor.run {
            vm.messages.first { vm.outboxState(for: $0.id)?.isFailed == true }?.id
        })

        let previousError = await MainActor.run { vm.errorText }
        await MainActor.run { vm.retryOutboxMessage(messageID) }
        try await waitForOutboxState { vm.errorText != nil && vm.errorText != previousError }
        #expect(await MainActor.run { vm.errorText == "Choose an agent first." })
        let command = await store.loadCommands().first
        #expect(command?.status == .failed)
        #expect(command?.agentID == nil)
    }

    @Test func `unavailable recovery keeps the live send FIFO gate closed`() async throws {
        let (store, _, databaseDirectory) = try makeOutboxStore()
        defer { try? FileManager.default.removeItem(at: databaseDirectory) }
        let outbox = ScriptedOutbox(base: store)
        await outbox.setRecoveryAvailable(false)
        let transport = OutboxTestTransport(healthy: false)
        let vm = await makeOutboxViewModel(transport: transport, outbox: outbox)

        await MainActor.run { vm.load() }
        await outbox.waitUntilRecoveryAttempted()

        #expect(await MainActor.run { !vm.hasRestoredOutboxMessages })
    }

    @Test func `reconnect flushes queued commands in order with their idempotency keys`() async throws {
        let (store, _, databaseDirectory) = try makeOutboxStore()
        defer { try? FileManager.default.removeItem(at: databaseDirectory) }
        let transport = OutboxTestTransport(healthy: false)
        // One facade routes cache and outbox operations to their separate files.
        let vm = await makeOutboxViewModel(transport: transport, outbox: store, transcriptCache: store)

        await MainActor.run { vm.load() }
        try await sendWhileOffline(vm, text: "first")
        try await sendWhileOffline(vm, text: "second")
        let queuedIDs = await store.loadCommands().map(\.id)
        #expect(queuedIDs.count == 2)

        let sendGate = OutboxTestGate()
        await transport.state.update { $0.sendGate = sendGate }
        await transport.goOnline()
        try await finishOutboxFlush(vm, at: sendGate)
        #expect(await store.loadCommands().isEmpty)
        // At-least-once contract: the transport saw each command exactly once
        // here, keyed by its client UUID, in strict createdAt order.
        #expect(await transport.state.sentIdempotencyKeys == queuedIDs)
        #expect(await transport.state.sentMessages == ["first", "second"])
        #expect(await transport.state.sentSessionKeys == ["agent:main:main", "agent:main:main"])

        // Durable history replaced the queued bubbles without duplicating
        // them, and no outbox state markers remain.
        #expect(await MainActor.run { vm.sessionId == "sess-live" })
        #expect(await userTexts(vm) == ["first", "second"])
        #expect(await MainActor.run { vm.outboxStatesByMessageID.count } == 0)

        // The refreshed gateway history is cached for cold offline browsing.
        let cached = await store.loadTranscript(sessionKey: "main", agentID: "main")
        let cachedUserTexts = cached
            .filter { $0.role == "user" }
            .map { $0.content.compactMap(\.text).joined() }
        #expect(cachedUserTexts == ["first", "second"])
    }

    @Test func `overlapping view models share one atomic FIFO sender`() async throws {
        let (store, _, databaseDirectory) = try makeOutboxStore()
        defer { try? FileManager.default.removeItem(at: databaseDirectory) }
        let now = Date().timeIntervalSince1970
        #expect(await store.enqueueCommand(outboxTestCommand(id: "c-1", text: "first", createdAt: now)))
        #expect(await store.enqueueCommand(outboxTestCommand(id: "c-2", text: "second", createdAt: now + 1)))
        let transport = OutboxTestTransport(healthy: false)
        let firstVM = await makeOutboxViewModel(transport: transport, outbox: store)
        let secondVM = await makeOutboxViewModel(transport: transport, outbox: store)
        let changes = store.changes()

        await transport.state.update { $0.healthy = true }
        await MainActor.run {
            firstVM.load()
            secondVM.load()
            firstVM.applyTransportHealth(true)
            secondVM.applyTransportHealth(true)
        }

        // Either view can claim the next row after its sibling's flush has started.
        var confirmed: Set<String> = []
        for await change in changes {
            if case let .confirmed(_, commandID) = change { confirmed.insert(commandID) }
            if confirmed.count >= 2 { break }
        }
        #expect(await store.loadCommands().isEmpty)
        #expect(await transport.state.sentIdempotencyKeys == ["c-1", "c-2"])
        #expect(await transport.state.sentMessages == ["first", "second"])
    }

    @Test func `assistant reply for a flushed run lands via the external-run final event`() async throws {
        let (store, _, databaseDirectory) = try makeOutboxStore()
        defer { try? FileManager.default.removeItem(at: databaseDirectory) }
        let transport = OutboxTestTransport(healthy: false)
        let vm = await makeOutboxViewModel(transport: transport, outbox: store)

        await MainActor.run { vm.load() }
        try await sendWhileOffline(vm, text: "question")
        let sendGate = OutboxTestGate()
        await transport.state.update { $0.sendGate = sendGate }
        await transport.goOnline()
        try await finishOutboxFlush(vm, at: sendGate)
        #expect(await store.loadCommands().isEmpty)
        let runId = try #require(await transport.state.sentIdempotencyKeys.first)

        // Drop history availability so the assertion below can only be
        // satisfied by the event path, not a lucky history refresh. (The
        // scripted history never contains assistant rows, so leaving it on
        // would wipe the appended final with an incomplete snapshot.)
        await transport.state.update { $0.historyFails = true }

        // Flushed runs are intentionally not in pendingRuns; the reply is
        // delivered through the session-scoped external-run final branch.
        transport.emit(
            .chat(
                OpenClawChatEventPayload(
                    runId: runId,
                    sessionKey: "main",
                    state: "final",
                    message: AnyCodable([
                        "role": "assistant",
                        "content": [["type": "text", "text": "answer"]],
                        "timestamp": 5000.0,
                    ] as [String: Any]),
                    errorMessage: nil)))

        // Wake on any assistant reply, so a wrong one fails the expectation instead of hanging.
        try await waitForOutboxState { vm.messages.contains { $0.role == "assistant" } }
        #expect(await MainActor.run {
            vm.messages.contains { message in
                message.role == "assistant" && message.content.contains { $0.text == "answer" }
            }
        })
    }

    @Test(arguments: [true, false])
    func `side reply settles a queued side question`(chatIsOpen: Bool) async throws {
        let (store, _, databaseDirectory) = try makeOutboxStore()
        defer { try? FileManager.default.removeItem(at: databaseDirectory) }
        let transport = OutboxTestTransport(healthy: false)
        let vm = await makeOutboxViewModel(transport: transport, outbox: store)
        await MainActor.run { vm.load() }
        try await sendWhileOffline(vm, text: "/btw what is left?")
        let sendGate = OutboxTestGate()
        await transport.state.update {
            // History never holds a side question.
            $0.staleHistoryRows = []
            $0.sendGate = sendGate
        }
        await transport.goOnline()
        try await finishOutboxFlush(vm, at: sendGate)
        #expect(await store.loadCommands().map(\.status) == [.awaitingConfirmation])

        let runID = try #require(await transport.state.sentIdempotencyKeys.last)
        if !chatIsOpen { await MainActor.run { vm.switchSession(to: "agent:main:second") } }
        transport.emit(.sideResult(OpenClawChatSideResultEvent(
            runId: runID, sessionKey: "main", agentId: nil, text: "Side answer.")))
        for _ in 0..<500 where await !store.loadCommands().isEmpty {
            try await Task.sleep(nanoseconds: 10_000_000)
        }
        #expect(await store.loadCommands().isEmpty)
        guard chatIsOpen else { return }
        try await waitForOutboxState { vm.messages.count == 2 && vm.outboxStatesByMessageID.isEmpty }
        #expect(await MainActor.run { vm.messages.compactMap { $0.content.first?.text } } == [
            "/btw what is left?", "Side answer.",
        ])
    }

    @Test func `acknowledged turn stays in client state until history confirms it`() async throws {
        let (store, _, databaseDirectory) = try makeOutboxStore()
        defer { try? FileManager.default.removeItem(at: databaseDirectory) }
        let transport = OutboxTestTransport(healthy: false)
        let vm = await makeOutboxViewModel(transport: transport, outbox: store, transcriptCache: store)

        await MainActor.run { vm.load() }
        try await sendWhileOffline(vm, text: "must survive")

        // chat.send ACKs before user-turn persistence. With history still
        // unreachable, the row must remain durable and non-replayable.
        let sendGate = OutboxTestGate()
        await transport.state.update {
            $0.historyFails = true
            $0.sendGate = sendGate
        }
        await transport.goOnline()
        try await finishOutboxFlush(vm, at: sendGate)
        #expect(await store.loadCommands().map(\.status) == [.awaitingConfirmation])

        let cached = await store.loadTranscript(sessionKey: "main", agentID: "main")
        #expect(cached.isEmpty)
        #expect(await store.loadCommands().map(\.text) == ["must survive"])
        #expect(await MainActor.run {
            vm.messages.contains { vm.outboxState(for: $0.id) == .confirming }
        })

        await transport.state.update { $0.historyFails = false }
        await MainActor.run { vm.refresh() }
        await MainActor.run { vm.bootstrapTask }?.value
        try await waitForOutboxState {
            vm.outboxStatesByMessageID.isEmpty
        }
        #expect(await store.loadCommands().isEmpty)
    }

    @Test func `healthy restore reconciles a previously acknowledged turn`() async throws {
        let (store, _, databaseDirectory) = try makeOutboxStore()
        defer { try? FileManager.default.removeItem(at: databaseDirectory) }
        #expect(await store.enqueueCommand(outboxTestCommand(
            id: "c-awaiting",
            text: "already acknowledged",
            createdAt: Date().timeIntervalSince1970)))
        let claimed = await store.claimNextCommand()
        #expect(claimed?.id == "c-awaiting")
        #expect(await store.markCommandAwaitingConfirmation(
            id: "c-awaiting",
            attemptVersion: claimed?.attemptVersion ?? 0) == .updated)

        let transport = OutboxTestTransport(healthy: true)
        await transport.state.recordSend(
            sessionKey: "main",
            agentID: nil,
            message: "already acknowledged",
            idempotencyKey: "c-awaiting",
            thinking: "off")
        let outbox = ScriptedOutbox(base: store)
        let vm = await makeOutboxViewModel(transport: transport, outbox: outbox)
        await MainActor.run { vm.load() }

        await outbox.waitUntilConfirmed()
        #expect(await store.loadCommands().isEmpty)
        #expect(await transport.state.sentMessages == ["already acknowledged"])
    }

    @Test func `delete race preserves a turn already proven by canonical history`() async throws {
        let (store, _, databaseDirectory) = try makeOutboxStore()
        defer { try? FileManager.default.removeItem(at: databaseDirectory) }
        #expect(await store.enqueueCommand(outboxTestCommand(
            id: "c-delivered",
            text: "delivered already",
            createdAt: Date().timeIntervalSince1970)))
        let holdingOutbox = ScriptedOutbox(base: store, forwarding: .holdingCancellation)
        let transport = OutboxTestTransport(healthy: false)
        let vm = await makeOutboxViewModel(
            transport: transport,
            outbox: holdingOutbox,
            transcriptCache: store)
        await MainActor.run { vm.load() }
        try await waitForOutboxState { vm.hasRestoredOutboxMessages }
        #expect(await MainActor.run { vm.messages.contains { vm.outboxState(for: $0.id) == .queued } })
        let canonicalMessage = OpenClawChatMessage(
            role: "user",
            content: [OpenClawChatMessageContent(
                type: "text",
                text: "delivered already",
                mimeType: nil,
                fileName: nil,
                content: nil)],
            timestamp: 1,
            idempotencyKey: "c-delivered:user")
        let messageID = try #require(await MainActor.run { vm.messages.last?.id })
        await MainActor.run { vm.deleteOutboxMessage(messageID) }
        await holdingOutbox.waitUntilCanceled()
        // Canonical proof lands after SQLite committed the cancellation but
        // before its result can remove presentation state on the MainActor.
        await MainActor.run { vm.confirmOutboxCommands(in: [canonicalMessage]) }
        await holdingOutbox.releaseCancellation()
        try await waitForOutboxState {
            vm.outboxState(for: messageID) == nil
        }
        #expect(await store.loadCommands().isEmpty)
        #expect(await userTexts(vm) == ["delivered already"])
    }

    @Test func `offline local slash command keeps its draft and skips transport`() async throws {
        let (store, _, databaseDirectory) = try makeOutboxStore()
        defer { try? FileManager.default.removeItem(at: databaseDirectory) }
        let transport = OutboxTestTransport(healthy: false)
        let vm = await makeOutboxViewModel(transport: transport, outbox: store)
        await MainActor.run {
            // A transient transport loss can leave the preserved view model
            // healthy until the next explicit probe.
            vm.healthOK = true
            vm.input = "/new"
            vm.send()
        }
        try await waitForOutboxState { !vm.isSubmittingDraft }
        #expect(await MainActor.run { vm.errorText == "Connect to run this command." })
        #expect(await MainActor.run { vm.input } == "/new")
        #expect(await store.loadCommands().isEmpty)
        #expect(await transport.state.sentMessages.isEmpty)
    }

    @Test func `lagging history does not recursively refresh an acknowledged turn`() async throws {
        let (store, _, databaseDirectory) = try makeOutboxStore()
        defer { try? FileManager.default.removeItem(at: databaseDirectory) }
        #expect(await store.enqueueCommand(outboxTestCommand(
            id: "c-lagging",
            text: "not persisted yet",
            createdAt: Date().timeIntervalSince1970)))
        let claimed = await store.claimNextCommand()
        #expect(claimed?.id == "c-lagging")
        #expect(await store.markCommandAwaitingConfirmation(
            id: "c-lagging",
            attemptVersion: claimed?.attemptVersion ?? 0) == .updated)

        let transport = OutboxTestTransport(healthy: true)
        await transport.state.update { $0.staleHistoryRows = [] }
        let vm = await makeOutboxViewModel(transport: transport, outbox: store)
        await MainActor.run { vm.load() }
        await MainActor.run { vm.bootstrapTask }?.value
        #expect(await MainActor.run { !vm.isLoading })
        #expect(await transport.state.historyRequestCount >= 1)
        // A recursive refresh starts immediately after applying stale history.
        // Observe beyond bootstrap completion instead of sampling between its
        // ordinary history request and the health-triggered reconciliation.
        try await Task.sleep(nanoseconds: 1_000_000_000)

        // load() also owns its ordinary visible-session history request. The
        // exact count can be one or two; neither may trigger a recursive pass.
        #expect(await transport.state.historyRequestCount <= 2)
        #expect(await store.loadCommands().map(\.status) == [.awaitingConfirmation])
    }

    @Test func `gateway rejections burn attempts then fail terminally and support tap retry`() async throws {
        let (store, _, databaseDirectory) = try makeOutboxStore()
        defer { try? FileManager.default.removeItem(at: databaseDirectory) }
        let transport = OutboxTestTransport(healthy: false)
        let outbox = ScriptedOutbox(base: store)
        let terminalGate = OutboxTestGate()
        await outbox.setTerminalWriteGate(terminalGate)
        let vm = await makeOutboxViewModel(transport: transport, outbox: outbox)

        await MainActor.run { vm.load() }
        // Finish offline setup so a late bootstrap cannot start a flush after the terminal drain.
        await vm.bootstrapTask?.value
        try await waitForOutboxState { vm.hasRestoredOutboxMessages }
        try await sendWhileOffline(vm, text: "doomed")

        // Gateway is reachable again but rejects the run on every attempt.
        await transport.state.update { $0.sendRejects = true }
        await transport.goOnline()

        try await finishOutboxFlush(vm, at: terminalGate)
        // Reconnect triggers can coalesce into more than one successor pass.
        while let flush = await vm.outboxFlushTask {
            await flush.value
            if await vm.outboxFlushTask == flush { break }
        }
        #expect(await store.loadCommands().map(\.status) == [.failed])
        let failed = try #require(await store.loadCommands().first)
        #expect(failed.retryCount == OpenClawChatViewModel.maxOutboxSendAttempts)
        #expect(failed.lastError != nil)
        #expect(await MainActor.run {
            vm.messages.contains { vm.outboxState(for: $0.id)?.isFailed == true }
        })
        #expect(await MainActor.run { vm.outboxFlushTask == nil })

        // Tap-to-retry resets attempts; with the gateway accepting again the
        // command now flushes and the row disappears.
        let sendGate = OutboxTestGate()
        await transport.state.update {
            $0.sendRejects = false
            $0.sendGate = sendGate
        }
        let failedMessageID = try #require(await MainActor.run {
            vm.messages.first { vm.outboxState(for: $0.id)?.isFailed == true }?.id
        })
        await MainActor.run { vm.retryOutboxMessage(failedMessageID) }
        try await finishOutboxFlush(vm, at: sendGate)
        #expect(await store.loadCommands().isEmpty)
        #expect(await transport.state.sentIdempotencyKeys.count == 1)
    }

    @Test func `unavailable terminal write drops health instead of advancing FIFO`() async throws {
        let (store, _, databaseDirectory) = try makeOutboxStore()
        defer { try? FileManager.default.removeItem(at: databaseDirectory) }
        #expect(await store.updateLastActiveLeafEntryID(
            "leaf-new",
            expectedEpoch: 0,
            for: OpenClawChatOutboxScope(sessionKey: "main", agentID: "main")))
        #expect(await store.updateLastActiveLeafEntryID(
            "leaf-new",
            expectedEpoch: 0,
            for: OpenClawChatOutboxScope(sessionKey: "main", agentID: nil)))
        #expect(await store.enqueueCommand(OpenClawChatOutboxCommand(
            id: "c-terminal-write",
            sessionKey: "main",
            routingContract: "per-sender|main|main",
            text: "do not skip me",
            thinking: "off",
            expectedSessionSettings: OpenClawChatSessionSettingsExpectation(permissionMode: nil, toolOverrides: nil),
            createdAt: Date().timeIntervalSince1970,
            status: .queued,
            retryCount: OpenClawChatViewModel.maxOutboxSendAttempts - 1,
            lastError: "rejected")))
        let outbox = ScriptedOutbox(base: store)
        await outbox.setTerminalWritesAvailable(false)
        let terminalGate = OutboxTestGate()
        await outbox.setTerminalWriteGate(terminalGate)
        let transport = OutboxTestTransport(healthy: false)
        await transport.state.update { $0.sendRejects = true }
        let vm = await makeOutboxViewModel(transport: transport, outbox: outbox)

        await MainActor.run { vm.load() }
        await transport.goOnline()

        try await finishOutboxFlush(vm, at: terminalGate)
        // The held terminal write can coalesce a reconnect trigger into a successor pass.
        await vm.outboxFlushTask?.value
        #expect(await store.loadCommands().first?.status == .sending)
        #expect(await MainActor.run { !vm.healthOK })
        #expect(await MainActor.run {
            vm.messages.allSatisfy { vm.outboxState(for: $0.id)?.isFailed != true }
        })
    }

    @Test func `gateway response errors are definitive and burn retry attempts`() async throws {
        let (store, _, databaseDirectory) = try makeOutboxStore()
        defer { try? FileManager.default.removeItem(at: databaseDirectory) }
        let transport = OutboxTestTransport(healthy: false)
        let outbox = ScriptedOutbox(base: store)
        let terminalGate = OutboxTestGate()
        await outbox.setTerminalWriteGate(terminalGate)
        let vm = await makeOutboxViewModel(transport: transport, outbox: outbox)

        await MainActor.run { vm.load() }
        try await sendWhileOffline(vm, text: "definitively rejected")
        await transport.state.update { $0.sendResponseErrors = true }
        await transport.goOnline()

        try await finishOutboxFlush(vm, at: terminalGate)
        // The held terminal write can coalesce a reconnect trigger into a successor pass.
        await vm.outboxFlushTask?.value
        #expect(await store.loadCommands().map(\.status) == [.failed])
        let failed = try #require(await store.loadCommands().first)
        #expect(failed.retryCount == OpenClawChatViewModel.maxOutboxSendAttempts)
        #expect(await transport.state.sentIdempotencyKeys.isEmpty)
    }

    @Test(arguments: [false, true], ["gateway-restarting", "startup-sidecars"])
    func `admission rejection resumes the same send after reconnect`(liveSend: Bool, reason: String) async throws {
        let (store, _, databaseDirectory) = try makeOutboxStore()
        defer { try? FileManager.default.removeItem(at: databaseDirectory) }
        let transport = OutboxTestTransport(healthy: liveSend)
        await transport.state.update {
            $0.sendRestartRejections = reason == "gateway-restarting"
            $0.sendStartupRejections = reason == "startup-sidecars"
        }
        let vm = await makeOutboxViewModel(transport: transport, outbox: store)
        await MainActor.run { vm.load() }
        await vm.bootstrapTask?.value
        try await waitForOutboxState { vm.hasRestoredOutboxMessages }
        await MainActor.run {
            vm.input = "survive the restart"
            vm.send()
        }
        try await waitForOutboxState { !vm.isSubmittingDraft }
        if !liveSend {
            await transport.goOnline()
        }
        await transport.state.waitForState { !$0.restartRejectedKeys.isEmpty }
        if liveSend { try #require(await store.loadCommands().count == 1) }
        try await waitForOutboxState {
            !vm.healthOK || vm.messages.contains { vm.outboxState(for: $0.id)?.isFailed == true }
        }
        try #require(await MainActor.run { !vm.healthOK })
        // Task handles are not observable; join reconnect's coalesced flushes directly.
        while let flush = await vm.outboxFlushTask {
            await flush.value
            if await vm.outboxFlushTask == flush { break }
        }
        #expect(await MainActor.run { !vm.healthOK && vm.outboxFlushTask == nil })

        let queued = try #require(await store.loadCommands().first)
        #expect(queued.status == .queued)
        #expect(queued.retryCount == 0)
        #expect(await transport.state.restartRejectedKeys == [queued.id])
        #expect(await transport.state.sentIdempotencyKeys.isEmpty)

        let sendGate = OutboxTestGate()
        await transport.state.update {
            $0.sendRestartRejections = false
            $0.sendStartupRejections = false
            $0.sendGate = sendGate
        }
        await transport.goOnline()
        try await finishOutboxFlush(vm, at: sendGate)
        #expect(await transport.state.sentIdempotencyKeys == [queued.id])
        #expect(await userTexts(vm) == ["survive the restart"])
        #expect(await store.loadCommands().isEmpty)
    }

    @Test(arguments: [false, true])
    func `startup rejection retains the original send after typing or switching chats`(
        switchSession: Bool) async throws
    {
        let (store, _, databaseDirectory) = try makeOutboxStore()
        defer { try? FileManager.default.removeItem(at: databaseDirectory) }
        let transport = OutboxTestTransport(healthy: true)
        let sendGate = OutboxTestGate()
        await transport.state.update {
            $0.sendStartupRejections = true
            $0.sendGate = sendGate
        }
        let vm = await makeOutboxViewModel(transport: transport, outbox: store)
        await MainActor.run { vm.load() }
        await vm.bootstrapTask?.value
        try await waitForOutboxState { vm.hasRestoredOutboxMessages }
        let send = await MainActor.run {
            vm.input = "retain the first draft"
            return vm.send()
        }
        await sendGate.waitUntilStarted()
        await MainActor.run {
            if switchSession { vm.switchSession(to: "other") }
            vm.input = "keep the newer draft"
        }
        if switchSession {
            await vm.bootstrapTask?.value
            try await waitForOutboxState { vm.hasRestoredOutboxMessages }
            try #require(await MainActor.run { vm.healthOK })
        }
        await sendGate.release()
        await send?.value
        #expect(await MainActor.run { vm.input } == "keep the newer draft")
        try #require(await MainActor.run { !vm.healthOK })
        let queued = try #require(await store.loadCommands().first)
        #expect(queued.status == .queued)
        #expect(queued.text == "retain the first draft")
        #expect(queued.sessionKey == "main")
        #expect(queued.retryCount == 0)
        #expect(await transport.state.restartRejectedKeys == [queued.id])
        #expect(await transport.state.sentIdempotencyKeys.isEmpty)

        let retryGate = OutboxTestGate()
        await transport.state.update {
            $0.sendStartupRejections = false
            $0.sendGate = retryGate
        }
        await transport.goOnline()
        try await finishOutboxFlush(vm, at: retryGate)
        #expect(await transport.state.sentIdempotencyKeys == [queued.id])
        #expect(await transport.state.sentMessages == ["retain the first draft"])
        #expect(await transport.state.sentThinkingLevels == [queued.thinking])
        #expect(await userTexts(vm) == (switchSession ? [] : ["retain the first draft"]))
        #expect(await store.loadCommands().isEmpty)
        #expect(await MainActor.run { vm.sessionKey } == (switchSession ? "other" : "main"))
        #expect(await MainActor.run { vm.input } == "keep the newer draft")
    }

    @Test(arguments: [false, true]) @MainActor
    func `editing a suggestion preserves the active draft after the receipt`(switchChat: Bool) async throws {
        let transport = OutboxTestTransport(healthy: true)
        let gate = OutboxTestGate()
        let vm = OpenClawChatViewModel(sessionKey: "agent:main:first", transport: transport)
        defer { vm.detachTransport() }
        func suggestion(_ state: String) -> OpenClawSessionSuggestion {
            .init(
                id: "s",
                sessionKey: vm.sessionKey,
                agentId: "main",
                author: .init(id: "guest"),
                text: "Proposal",
                createdAt: 1,
                state: state)
        }
        let offer = suggestion("pending")
        let receipt = try JSONEncoder().encode(["suggestion": suggestion("edited")])
        vm.sessionParticipation.suggestions.target = vm.currentSessionTarget
        vm.sessionParticipation.suggestions.role = "owner"
        vm.sessionParticipation.suggestions.apply(offer)
        await transport.state.update {
            $0.collaborationLease = .init(
                routeID: UUID(),
                methods: ["session.suggestions.resolve"],
                userID: nil,
                isCurrent: { true },
                send: { _ in
                    await gate.wait()
                    return receipt
                })
        }
        let edit = Task { await vm.resolveSessionSuggestion(offer, resolution: "edit") }
        await gate.waitUntilStarted()
        if switchChat { vm.switchSession(to: "agent:main:second") }
        vm.input = "New text"
        await gate.release()

        #expect(await edit.value == !switchChat)
        #expect(vm.input == (switchChat ? "New text" : "New text\n\nProposal"))
    }

    enum ReturnedSuggestionAccess: CaseIterable, Sendable {
        case manager, forbidden, viewer, differentManager, withoutWrite
    }

    @Test(arguments: ReturnedSuggestionAccess.allCases) @MainActor
    func `accepted suggestion edit follows its authorized source draft across navigation`(
        returning: ReturnedSuggestionAccess) async throws
    {
        let a = "agent:main:first"
        let b = "agent:main:second"
        let (store, databases, directory) = try makeOutboxStore()
        defer { try? FileManager.default.removeItem(at: directory) }
        let transport = OutboxTestTransport(healthy: true)
        let gate = OutboxTestGate()
        let route = UUID()
        actor Source {
            var edits = 0
            var returnLists = 0
            var restored = false
            func accept() { self.edits += 1 }
            func restore() { self.restored = true }
            func list() -> (accepted: Bool, restored: Bool) {
                if self.edits > 0 { self.returnLists += 1 }
                return (self.edits > 0, self.restored)
            }
        }
        let source = Source()
        func row(_ id: String, _ key: String, _ state: String) -> [String: Any] {
            ["id": id, "sessionKey": key, "agentId": "main", "state": state, "createdAt": 1,
             "text": id == "s" ? "Proposal" : "Another idea", "author": ["type": "human", "id": "guest"]]
        }
        let offer = try JSONSerialization.data(withJSONObject: ["role": "owner", "suggestions": [row("s", a, "pending")]])
        let other = try JSONSerialization.data(withJSONObject: ["role": "owner", "suggestions": [row("b", b, "pending")]])
        let receipt = try JSONSerialization.data(withJSONObject: ["suggestion": row("s", a, "accepted")])
        let empty = Data(#"{"role":"owner","suggestions":[]}"#.utf8)
        let viewer = Data(#"{"role":"viewer","suggestions":[]}"#.utf8)
        let send: @Sendable (OpenClawChatGatewayRequest) async throws -> Data = { request in
            let key = request.params["sessionKey"]?.stringValue
            switch (request.method, key) {
            case ("session.suggestions.resolve", a):
                #expect(request.params["id"]?.stringValue == "s")
                #expect(request.params["resolution"]?.stringValue == "edit")
                await source.accept()
                await gate.wait()
                return receipt
            case ("session.suggestions.list", a):
                let state = await source.list()
                guard state.accepted else { return offer }
                if !state.restored {
                    if returning == .forbidden {
                        throw GatewayResponseError(
                            method: request.method, code: "FORBIDDEN", message: "Not visible", details: nil)
                    }
                    if returning == .viewer { return viewer }
                }
                return empty
            case ("session.suggestions.list", b): return other
            default: throw OutboxSendError()
            }
        }
        func lease(_ user: String, write: Bool) -> OpenClawChatCollaborationRouteLease {
            .init(routeID: route, methods: ["session.suggestions.resolve", "session.suggestions.list"],
                  userID: user, hasOperatorWriteAccess: write, isCurrent: { true }, send: send)
        }
        let original = lease("manager", write: true)
        await transport.state.update { $0.collaborationLease = original }
        let vm = await makeOutboxViewModel(transport: transport, outbox: store, sessionKey: a)
        @MainActor func visit(_ key: String) async throws {
            vm.switchSession(to: key)
            await vm.bootstrapTask?.value
            await settleComposerDraft(vm)
            vm.syncSessionSuggestions()
            await vm.sessionParticipation.suggestionsTask?.value
            await settleComposerDraft(vm)
            try #require(vm.sessionKey == key && vm.composerDraftKey == key)
        }
        vm.healthOK = true
        try await visit(a)
        let suggestion = try #require(vm.sessionParticipation.suggestions.pending.first)
        vm.input = "Draft A"
        let edit = Task { await vm.resolveSessionSuggestion(suggestion, resolution: "edit") }
        await gate.waitUntilStarted()
        vm.input = "Newer A"
        try await visit(b)
        vm.input = "Draft B"
        await vm.persistComposerDraft()
        let aBefore = try #require(await store.loadComposerDraft(key: a))
        let bBefore = try #require(await store.loadComposerDraft(key: b))
        #expect(aBefore.text == "Newer A" && bBefore.text == "Draft B")
        await gate.release()
        _ = await edit.value
        await settleComposerDraft(vm)
        #expect(vm.sessionKey == b && vm.input == "Draft B")
        #expect(vm.sessionParticipation.suggestions.pending.map(\.id) == ["b"])
        #expect(await store.loadComposerDraft(key: a) == aBefore)
        #expect(await store.loadComposerDraft(key: b) == bBefore)

        let current = lease(
            returning == .differentManager ? "another-manager" : "manager", write: returning != .withoutWrite)
        await transport.state.update { $0.collaborationLease = current }
        let beforeReturn = await source.returnLists
        try await visit(a)
        #expect(await source.returnLists > beforeReturn)
        if returning == .forbidden { #expect(vm.sessionParticipation.suggestions.role == nil) }
        if returning == .viewer { #expect(vm.sessionParticipation.suggestions.role == "viewer") }
        #expect(vm.sessionParticipation.suggestions.pending.isEmpty)
        let expected = returning == .manager ? "Newer A\n\nProposal" : "Newer A"
        #expect(vm.input == expected)
        await vm.persistComposerDraft()
        let savedA = try #require(await store.loadComposerDraft(key: a))
        #expect(savedA.text == expected)
        if returning != .manager { #expect(savedA == aBefore) }
        #expect(await store.loadComposerDraft(key: b) == bBefore)

        try await visit(b)
        #expect(vm.input == "Draft B" && vm.sessionParticipation.suggestions.pending.map(\.id) == ["b"])
        await source.restore()
        await transport.state.update { $0.collaborationLease = original }
        let lists = await source.returnLists
        try await visit(a)
        #expect(await source.returnLists > lists)
        #expect(vm.sessionParticipation.suggestions.canResolve && vm.sessionParticipation.suggestions.pending.isEmpty)
        #expect(vm.input == expected)
        #expect(await source.edits == 1)
        vm.detachTransport()
        await settleComposerDraft(vm)
        try databases.close()
        let reopened = try OpenClawClientDatabases(directoryURL: directory)
        defer { try? reopened.close() }
        let persisted = reopened.store(gatewayID: store.gatewayID)
        #expect(await persisted.loadComposerDraft(key: a) == savedA)
        #expect(await persisted.loadComposerDraft(key: b) == bBefore)
    }

    @Test func `definitive live-send rejection restores draft without queueing`() async throws {
        let (store, _, databaseDirectory) = try makeOutboxStore()
        defer { try? FileManager.default.removeItem(at: databaseDirectory) }
        let transport = OutboxTestTransport(healthy: true)
        await transport.state.update { $0.sendResponseErrors = true }
        let vm = await makeOutboxViewModel(transport: transport, outbox: store)

        await MainActor.run { vm.load() }
        // Wait for outbox restore too: until it completes, sends deliberately
        // route behind the outbox (FIFO gate), which is not the path under test.
        await MainActor.run { vm.bootstrapTask }?.value
        try await waitForOutboxState { vm.hasRestoredOutboxMessages }
        #expect(await MainActor.run { vm.healthOK && vm.hasRestoredOutboxMessages })
        await MainActor.run {
            vm.input = "keep this draft"
            vm.send()
        }
        try await waitForOutboxState { !vm.isSubmittingDraft }
        #expect(await MainActor.run { vm.errorText != nil })
        #expect(await MainActor.run { vm.input } == "keep this draft")
        #expect(await userTexts(vm).isEmpty)
        #expect(await store.loadCommands().isEmpty)
    }

    @Test func `ambiguous live transport failure requires explicit retry`() async throws {
        let (store, _, databaseDirectory) = try makeOutboxStore()
        defer { try? FileManager.default.removeItem(at: databaseDirectory) }
        // Health reads true, but the actual send path is down: the send gate
        // is bypassed and the transport error must preserve instead of losing
        // the optimistic turn.
        let transport = OutboxTestTransport(healthy: true, sendFails: true)
        let vm = await makeOutboxViewModel(transport: transport, outbox: store)

        await MainActor.run { vm.load() }
        // Wait for outbox restore too: until it completes, sends deliberately
        // route behind the outbox (FIFO gate), which is not the path under test.
        await MainActor.run { vm.bootstrapTask }?.value
        try await waitForOutboxState { vm.hasRestoredOutboxMessages }
        #expect(await MainActor.run { vm.healthOK && vm.hasRestoredOutboxMessages })
        await MainActor.run {
            vm.input = "stale health send"
            vm.send()
        }

        // The optimistic bubble survives, but delivery is ambiguous. It must
        // not return to the automatic queue after dedupe expiry or restart.
        try await waitForOutboxState { !vm.isSubmittingDraft }
        #expect(await store.loadCommands().map(\.status) == [.failed])
        let preserved = try #require(await store.loadCommands().first)
        #expect(preserved.lastError == OpenClawChatSQLiteTranscriptCache.outboxUnconfirmedError)
        #expect(preserved.retryCount == 0)
        #expect(preserved.text == "stale health send")
        #expect(preserved.expectedSessionSettings ==
            OpenClawChatSessionSettingsExpectation(permissionMode: nil, toolOverrides: nil))
        #expect(await userTexts(vm) == ["stale health send"])
        let bubbleKey = await MainActor.run {
            vm.messages.first { $0.role == "user" }?.idempotencyKey
        }
        #expect(bubbleKey == "\(preserved.id):user")
        #expect(await MainActor.run {
            vm.messages.contains { vm.outboxState(for: $0.id)?.isFailed == true }
        })
        #expect(await MainActor.run { !vm.healthOK })

        // Connectivity recovery only reconciles history; it cannot replay an
        // unproven send. A user retry creates the new delivery intent.
        let historyGate = OutboxTestGate()
        await transport.state.update {
            $0.sendFails = false
            $0.historyGate = historyGate
        }
        await transport.goOnline()
        try await finishOutboxFlush(vm, at: historyGate)
        #expect(await store.loadCommands().map(\.status) == [.failed])
        #expect(await transport.state.sentIdempotencyKeys.isEmpty)

        let sendGate = OutboxTestGate()
        await transport.state.update { $0.sendGate = sendGate }
        let messageID = try #require(await MainActor.run { vm.messages.last?.id })
        await MainActor.run { vm.retryOutboxMessage(messageID) }
        try await finishOutboxFlush(vm, at: sendGate)
        #expect(await store.loadCommands().isEmpty)
        #expect(await transport.state.sentIdempotencyKeys == [preserved.id])
        #expect(await transport.state.sentSessionSettings == [
            OpenClawChatSessionSettingsExpectation(permissionMode: nil, toolOverrides: nil),
        ])
    }

    @Test func `lost queued send ack reconciles history without replay`() async throws {
        let (store, _, databaseDirectory) = try makeOutboxStore()
        defer { try? FileManager.default.removeItem(at: databaseDirectory) }
        let transport = OutboxTestTransport(healthy: false)
        let vm = await makeOutboxViewModel(transport: transport, outbox: store)

        await MainActor.run { vm.load() }
        try await sendWhileOffline(vm, text: "accepted before disconnect")
        let sendGate = OutboxTestGate()
        await transport.state.update {
            $0.sendFailsAfterRecording = true
            $0.sendGate = sendGate
        }
        await transport.goOnline()

        try await finishOutboxFlush(vm, at: sendGate)
        #expect(await store.loadCommands().isEmpty)
        #expect(await transport.state.sentMessages == ["accepted before disconnect"])
        #expect(await transport.state.sentIdempotencyKeys.count == 1)
    }

    @Test func `tap retry refreshes createdAt so an expired command can resend`() async throws {
        let (store, _, databaseDirectory) = try makeOutboxStore()
        defer { try? FileManager.default.removeItem(at: databaseDirectory) }
        // A command that sat offline past the staleness bound.
        let staleCreatedAt = Date().timeIntervalSince1970 -
            OpenClawChatSQLiteTranscriptCache.outboxCommandMaxAge - 60
        #expect(await store.enqueueCommand(
            OpenClawChatOutboxCommand(
                id: "c-expired",
                sessionKey: "main",
                text: "old message",
                thinking: "off",
                expectedSessionSettings: OpenClawChatSessionSettingsExpectation(
                    permissionMode: nil,
                    toolOverrides: nil),
                createdAt: staleCreatedAt,
                status: .queued,
                retryCount: 0,
                lastError: nil)))
        let transport = OutboxTestTransport(healthy: false)
        let vm = await makeOutboxViewModel(transport: transport, outbox: store)

        await MainActor.run { vm.load() }
        // Restore surfaces the expired command as failed("expired").
        try await waitForOutboxState { vm.hasRestoredOutboxMessages }
        #expect(await MainActor.run {
            vm.messages.contains { vm.outboxState(for: $0.id)?.isFailed == true }
        })
        #expect(await store.loadCommands().map(\.lastError) == [
            OpenClawChatSQLiteTranscriptCache.outboxExpiredError,
        ])

        // Explicit retry is new intent: createdAt refreshes, so the row goes
        // back to queued instead of immediately re-expiring, and it flushes
        // once the gateway is reachable.
        let messageID = try #require(await MainActor.run {
            vm.messages.first { vm.outboxState(for: $0.id)?.isFailed == true }?.id
        })
        await MainActor.run { vm.retryOutboxMessage(messageID) }
        try await waitForOutboxState {
            vm.outboxState(for: messageID) == .queued
        }
        #expect(await store.loadCommands().map(\.status) == [.queued])
        let sendGate = OutboxTestGate()
        await transport.state.update { $0.sendGate = sendGate }
        await transport.goOnline()
        try await finishOutboxFlush(vm, at: sendGate)
        #expect(await store.loadCommands().isEmpty)
        #expect(await MainActor.run { vm.outboxState(for: messageID) == nil })
        #expect(await transport.state.sentMessages == ["old message"])
    }

    @Test func `flush gates captured thinking using the queued session metadata`() async throws {
        let (store, _, databaseDirectory) = try makeOutboxStore()
        defer { try? FileManager.default.removeItem(at: databaseDirectory) }
        let now = Date().timeIntervalSince1970
        #expect(await store.enqueueCommand(
            OpenClawChatOutboxCommand(
                id: "c-think",
                sessionKey: "reasoning-session",
                routingContract: "per-sender|main|main",
                text: "think hard",
                thinking: "high",
                expectedSessionSettings: OpenClawChatSessionSettingsExpectation(
                    permissionMode: nil,
                    toolOverrides: nil),
                createdAt: now,
                status: .queued,
                retryCount: 0,
                lastError: nil)))
        #expect(await store.enqueueCommand(
            OpenClawChatOutboxCommand(
                id: "c-plain",
                sessionKey: "plain-session",
                routingContract: "per-sender|main|main",
                text: "no thinking",
                thinking: "medium",
                expectedSessionSettings: OpenClawChatSessionSettingsExpectation(
                    permissionMode: nil,
                    toolOverrides: nil),
                createdAt: now + 1,
                status: .queued,
                retryCount: 0,
                lastError: nil)))
        let sessionEntries = [
            outboxSessionEntry(key: "main", thinkingLevels: ["off"]),
            outboxSessionEntry(key: "reasoning-session", thinkingLevels: ["off", "high"]),
            outboxSessionEntry(key: "plain-session", thinkingLevels: ["off"]),
        ]
        let transport = OutboxTestTransport(healthy: false, sessions: sessionEntries)
        let vm = await makeOutboxViewModel(transport: transport, outbox: store)

        await MainActor.run { vm.load() }
        await MainActor.run {
            vm.sessions = sessionEntries
            vm.syncThinkingLevelOptions()
        }
        #expect(await MainActor.run { !vm.showsThinkingPicker })
        let sendGate = OutboxTestGate()
        await transport.state.update { $0.sendGate = sendGate }
        await transport.goOnline()
        try await finishOutboxFlush(vm, at: sendGate)
        #expect(await store.loadCommands().isEmpty)
        let sent = await zip(transport.state.sentSessionKeys, transport.state.sentThinkingLevels)
        #expect(Dictionary(uniqueKeysWithValues: sent) == ["reasoning-session": "high", "plain-session": "off"])
        _ = vm
    }

    @Test func `gateway history caches a flushed background-session turn`() async throws {
        let (store, _, databaseDirectory) = try makeOutboxStore()
        defer { try? FileManager.default.removeItem(at: databaseDirectory) }
        // Queued for a session the user is no longer viewing.
        #expect(await store.enqueueCommand(
            OpenClawChatOutboxCommand(
                id: "c-background",
                sessionKey: "other-session",
                routingContract: "per-sender|main|main",
                text: "sent from elsewhere",
                thinking: "off",
                expectedSessionSettings: OpenClawChatSessionSettingsExpectation(
                    permissionMode: nil,
                    toolOverrides: nil),
                createdAt: Date().timeIntervalSince1970,
                status: .queued,
                retryCount: 0,
                lastError: nil)))
        let transport = OutboxTestTransport(healthy: false)
        let vm = await makeOutboxViewModel(transport: transport, outbox: store, transcriptCache: store)

        await MainActor.run { vm.load() }
        let sendGate = OutboxTestGate()
        await transport.state.update { $0.sendGate = sendGate }
        await transport.goOnline()
        try await finishOutboxFlush(vm, at: sendGate)
        #expect(await store.loadCommands().isEmpty)

        // Canonical gateway history, not the optimistic outbox row, owns the
        // cached background transcript.
        let cached = await store.loadTranscript(sessionKey: "other-session")
        #expect(cached.map { $0.content.compactMap(\.text).joined() } == ["sent from elsewhere"])
        #expect(cached.map(\.idempotencyKey) == ["c-background:user"])
    }

    @Test func `background canonical alias event confirms by idempotency key`() async throws {
        let (store, _, databaseDirectory) = try makeOutboxStore()
        defer { try? FileManager.default.removeItem(at: databaseDirectory) }
        #expect(await store.enqueueCommand(OpenClawChatOutboxCommand(
            id: "c-alias",
            sessionKey: "main",
            deliverySessionKey: "agent:main:main",
            routingContract: "per-sender|main|main",
            agentID: "main",
            text: "canonical alias",
            thinking: "off",
            expectedSessionSettings: OpenClawChatSessionSettingsExpectation(permissionMode: nil, toolOverrides: nil),
            createdAt: Date().timeIntervalSince1970,
            status: .queued,
            retryCount: 0,
            lastError: nil)))
        let claimed = await store.claimNextCommand()
        #expect(claimed?.id == "c-alias")
        #expect(await store.markCommandAwaitingConfirmation(
            id: "c-alias",
            attemptVersion: claimed?.attemptVersion ?? 0) == .updated)
        let transport = OutboxTestTransport(healthy: false)
        let outbox = ScriptedOutbox(base: store)
        let vm = await makeOutboxViewModel(transport: transport, outbox: outbox, transcriptCache: store)
        await MainActor.run {
            vm.load()
            vm.switchSession(to: "other-session")
        }

        transport.emit(.sessionMessage(OpenClawSessionMessageEventPayload(
            sessionKey: "agent:main:main",
            agentId: "main",
            message: OpenClawChatMessage(
                role: "user",
                content: [OpenClawChatMessageContent(
                    type: "text",
                    text: "canonical alias",
                    mimeType: nil,
                    fileName: nil,
                    content: nil)],
                timestamp: 1,
                idempotencyKey: "c-alias:user"),
            messageId: "message-c-alias",
            messageSeq: 1)))

        await outbox.waitUntilConfirmed()
        #expect(await store.loadCommands().isEmpty)
        let cached = await store.loadTranscript(sessionKey: "main", agentID: "main")
        #expect(cached.map(\.idempotencyKey) == ["c-alias:user"])
        #expect(cached.map { $0.content.compactMap(\.text).joined() } == ["canonical alias"])
    }

    @Test func `full queue refuses enqueue and keeps the draft`() async throws {
        let (store, _, databaseDirectory) = try makeOutboxStore()
        defer { try? FileManager.default.removeItem(at: databaseDirectory) }
        for index in 0..<OpenClawChatSQLiteTranscriptCache.maxQueuedCommands {
            let accepted = await store.enqueueCommand(
                OpenClawChatOutboxCommand(
                    id: "prefill-\(index)",
                    sessionKey: "other",
                    text: "m\(index)",
                    thinking: "off",
                    expectedSessionSettings: OpenClawChatSessionSettingsExpectation(
                        permissionMode: nil,
                        toolOverrides: nil),
                    createdAt: Date().timeIntervalSince1970,
                    status: .queued,
                    retryCount: 0,
                    lastError: nil))
            #expect(accepted)
        }
        let transport = OutboxTestTransport(healthy: false)
        let vm = await makeOutboxViewModel(transport: transport, outbox: store)

        await MainActor.run {
            vm.input = "does not fit"
            vm.send()
        }
        try await waitForOutboxState { !vm.isSubmittingDraft }
        #expect(await MainActor.run { vm.errorText != nil })
        // The draft survives so the text is not lost, and no row was added.
        #expect(await MainActor.run { vm.input } == "does not fit")
        #expect(await userTexts(vm).isEmpty)
        #expect(await store.loadCommands().count == OpenClawChatSQLiteTranscriptCache.maxQueuedCommands)
    }

    @Test func `accepted enqueue after session switch preserves newer original-session draft`() async throws {
        let (store, _, databaseDirectory) = try makeOutboxStore()
        defer { try? FileManager.default.removeItem(at: databaseDirectory) }
        let outbox = ScriptedOutbox(base: store)
        let transport = OutboxTestTransport(healthy: false)
        let vm = await makeOutboxViewModel(transport: transport, outbox: outbox)
        await MainActor.run { vm.load() }
        await vm.bootstrapTask?.value
        try await waitForOutboxState { vm.hasRestoredOutboxMessages }
        #expect(await MainActor.run { vm.hasRestoredOutboxMessages })
        await outbox.holdEnqueue()

        await MainActor.run {
            vm.input = "queued once"
            vm.send()
        }
        await outbox.waitUntilEnqueueStarted()
        await MainActor.run {
            vm.switchSession(to: "other")
            vm.switchSession(to: "main")
            vm.input = ""
            vm.input = "queued once"
            vm.switchSession(to: "other")
        }
        await outbox.releaseEnqueue()
        try await waitForOutboxState { !vm.isSubmittingDraft }
        #expect(await store.loadCommands().count == 1)
        #expect(await MainActor.run { vm.draftsBySession[vm.composerSessionKey(for: "main")] == "queued once" })

        await MainActor.run { vm.switchSession(to: "main") }
        #expect(await MainActor.run { vm.input } == "queued once")
        #expect(await MainActor.run { vm.recallPreviousInput(caretOnFirstLine: true) })
        #expect(await MainActor.run { vm.input } == "queued once")
        #expect(await MainActor.run { vm.recallNextInput() })
        #expect(await MainActor.run { vm.input } == "queued once")
    }

    @Test func `accepted enqueue preserves retyped identical current-session draft`() async throws {
        let (store, _, databaseDirectory) = try makeOutboxStore()
        defer { try? FileManager.default.removeItem(at: databaseDirectory) }
        let outbox = ScriptedOutbox(base: store)
        let transport = OutboxTestTransport(healthy: false)
        let vm = await makeOutboxViewModel(transport: transport, outbox: outbox)
        await MainActor.run { vm.load() }
        await vm.bootstrapTask?.value
        try await waitForOutboxState { vm.hasRestoredOutboxMessages }
        #expect(await MainActor.run { vm.hasRestoredOutboxMessages })
        await outbox.holdEnqueue()

        await MainActor.run {
            vm.input = "queued once"
            vm.send()
        }
        await outbox.waitUntilEnqueueStarted()
        await MainActor.run {
            vm.input = ""
            vm.input = "queued once"
        }
        await outbox.releaseEnqueue()
        try await waitForOutboxState { !vm.isSubmittingDraft }
        #expect(await store.loadCommands().count == 1)
        #expect(await MainActor.run { !vm.isSubmittingDraft })

        #expect(await MainActor.run { vm.input } == "queued once")
    }

    @Test(arguments: [false, true])
    func `queued send transport failure fails closed until explicit retry`(retryBeforeReconnect: Bool) async throws {
        let (store, _, databaseDirectory) = try makeOutboxStore()
        defer { try? FileManager.default.removeItem(at: databaseDirectory) }
        let transport = OutboxTestTransport(healthy: false, sendFails: true)
        let vm = await makeOutboxViewModel(transport: transport, outbox: store)

        await MainActor.run { vm.load() }
        await vm.bootstrapTask?.value
        try await waitForOutboxState { vm.hasRestoredOutboxMessages }
        #expect(await MainActor.run { !vm.isLoading && vm.hasRestoredOutboxMessages })
        // A failed history request cannot refresh the displayed retry version.
        await transport.state.update { $0.historyFails = retryBeforeReconnect }
        try await sendWhileOffline(vm, text: "stuck in transit")

        // Gateway reports healthy but the send throws. One ambiguous attempt
        // must fail closed and drop health without automatic replay.
        let failedSendGate = OutboxTestGate()
        await transport.state.update { $0.sendGate = failedSendGate }
        await transport.goOnline()
        await failedSendGate.waitUntilStarted()
        let failedFlush = try #require(await vm.outboxFlushTask)
        await failedSendGate.release()
        await failedFlush.value
        #expect(await store.loadCommands().first?.status == .failed)
        #expect(await MainActor.run { !vm.healthOK })
        let command = try #require(await store.loadCommands().first)
        #expect(command.lastError == OpenClawChatSQLiteTranscriptCache.outboxUnconfirmedError)
        #expect(command.retryCount == 0)
        #expect(await transport.state.sentIdempotencyKeys.isEmpty)

        await vm.outboxFlushTask?.value
        #expect(await MainActor.run {
            vm.outboxFlushTask == nil && vm.messages.contains { vm.outboxState(for: $0.id)?.isFailed == true }
        })
        // Retry must work from the displayed failure, even before reconnect
        // or a successful history refresh can reload the durable command.
        await transport.state.update { $0.sendFails = false }
        if !retryBeforeReconnect {
            let historyRequests = await transport.state.historyRequestCount
            let historyGate = OutboxTestGate()
            await transport.state.update { $0.historyGate = historyGate }
            await transport.goOnline()
            await historyGate.waitUntilStarted()
            let reconnectFlush = try #require(await vm.outboxFlushTask)
            await historyGate.release()
            await reconnectFlush.value
            await vm.outboxFlushTask?.value
            #expect(await transport.state.historyRequestCount > historyRequests)
            #expect(await MainActor.run { vm.healthOK && vm.outboxFlushTask == nil })
        }
        #expect(await store.loadCommands().map(\.status) == [.failed])

        let messageID = try #require(await MainActor.run {
            vm.messages.first { vm.outboxState(for: $0.id)?.isFailed == true }?.id
        })
        let retryGate = OutboxTestGate()
        await transport.state.update { $0.sendGate = retryGate }
        await MainActor.run { vm.retryOutboxMessage(messageID) }
        if retryBeforeReconnect {
            // The explicit retry is queued durably but must not offer Edit.
            try await waitForOutboxState { vm.outboxState(for: messageID) == .sending }
            #expect(await MainActor.run { !vm.canEditOutboxMessage(messageID) })
            #expect(await store.loadCommands().map(\.status) == [.queued])
            await transport.state.update { $0.historyFails = false }
            await transport.goOnline()
        }
        await retryGate.waitUntilStarted()
        let retryFlush = try #require(await vm.outboxFlushTask)
        await retryGate.release()
        await retryFlush.value
        #expect(await store.loadCommands().isEmpty)
        #expect(await transport.state.sentIdempotencyKeys == [command.id])
    }

    @Test(arguments: [true, false])
    func `socket loss replays the original outbox command once`(replayLosesSocket: Bool) async throws {
        let (store, _, databaseDirectory) = try makeOutboxStore()
        defer { try? FileManager.default.removeItem(at: databaseDirectory) }
        let transport = OutboxTestTransport(healthy: false)
        let vm = await makeOutboxViewModel(transport: transport, outbox: store)
        await MainActor.run { vm.load() }
        await vm.bootstrapTask?.value
        try await waitForOutboxState { vm.hasRestoredOutboxMessages }
        try await sendWhileOffline(vm, text: "interrupted at the socket")
        let command = try #require(await store.loadCommands().first)
        let gate = OutboxTestGate()
        await transport.state.update {
            $0.supportsInputCustody = true
            $0.socketLossesRemaining = replayLosesSocket ? 2 : 1
            $0.sendGate = gate
        }
        await transport.goOnline()
        await gate.waitUntilStarted()
        let firstFlush = try #require(await vm.outboxFlushTask)
        await gate.release()
        await firstFlush.value
        #expect(await store.loadCommands().map(\.status) == [.queued])
        #expect(await transport.state.socketLossKeys == [command.id])
        #expect(await MainActor.run { !vm.healthOK })

        let secondGate = OutboxTestGate()
        await transport.state.update { $0.sendGate = secondGate }
        await transport.goOnline()
        await secondGate.waitUntilStarted()
        let secondFlush = try #require(await vm.outboxFlushTask)
        await secondGate.release()
        await secondFlush.value
        if replayLosesSocket {
            let failed = try #require(await store.loadCommands().first)
            #expect(failed.status == .failed)
            #expect(failed.lastError == OpenClawChatSQLiteTranscriptCache.outboxUnconfirmedError)
            #expect(await transport.state.socketLossKeys == [command.id, command.id])
            #expect(await transport.state.sentIdempotencyKeys.isEmpty)
        } else {
            #expect(await store.loadCommands().isEmpty)
            #expect(await transport.state.sentIdempotencyKeys == [command.id])
        }
    }

    @Test func `deleting a queued message removes bubble and durable row`() async throws {
        let (store, databases, databaseDirectory) = try makeOutboxStore()
        defer { try? FileManager.default.removeItem(at: databaseDirectory) }
        let transport = OutboxTestTransport(healthy: false)
        let vm = await makeOutboxViewModel(transport: transport, outbox: store, transcriptCache: store)

        await MainActor.run { vm.load() }
        try await sendWhileOffline(vm, text: "changed my mind")

        let messageID = try #require(await MainActor.run {
            vm.messages.first { vm.outboxState(for: $0.id) == .queued }?.id
        })
        let commandID = try #require(await store.loadCommands().first?.id)
        let staleMessage = OpenClawChatMessage(
            role: "user",
            content: [OpenClawChatMessageContent(
                type: "text",
                text: "changed my mind",
                mimeType: nil,
                fileName: nil,
                content: nil)],
            timestamp: 1,
            idempotencyKey: "\(commandID):user")
        let stalePayload = try String(decoding: JSONEncoder().encode(staleMessage), as: UTF8.self)
        try await databases.cacheQueue.write { db in
            try db.execute(
                sql: """
                INSERT INTO cached_transcripts(gateway_id, session_key, agent_id, updated_at)
                VALUES (?, ?, ?, ?)
                """,
                arguments: ["gw-test", "main", "", 1])
            try db.execute(
                sql: """
                INSERT INTO cached_messages(
                    gateway_id, session_key, agent_id, position,
                    timestamp_ms, idempotency_key, payload_json
                ) VALUES (?, ?, ?, ?, ?, ?, ?)
                """,
                arguments: ["gw-test", "main", "", 0, 1, "\(commandID):user", stalePayload])
        }
        await MainActor.run { vm.deleteOutboxMessage(messageID) }

        // The bubble disappears only after the durable delete lands, so a
        // process kill can never orphan a hidden-but-persisted command.
        try await waitForOutboxState { !vm.messages.contains { $0.role == "user" } }
        #expect(await userTexts(vm).isEmpty)
        #expect(await MainActor.run { vm.outboxStatesByMessageID.count } == 0)
        #expect(await store.loadCommands().isEmpty)
        #expect(await store.loadTranscript(sessionKey: "main", agentID: "main").isEmpty)

        // A later cold open must not repaint the canceled local bubble as an
        // ordinary sent transcript row after its outbox metadata is gone.
        let recreated = await makeOutboxViewModel(transport: transport, outbox: store, transcriptCache: store)
        await MainActor.run { recreated.load() }
        try await Task.sleep(nanoseconds: 100_000_000)
        #expect(await userTexts(recreated).isEmpty)
    }
}

extension ChatViewModelOutboxTests {
    @Test func `double submit during the offline health probe enqueues once`() async throws {
        let (store, _, databaseDirectory) = try makeOutboxStore()
        defer { try? FileManager.default.removeItem(at: databaseDirectory) }
        let transport = OutboxTestTransport(healthy: false)
        let vm = await makeOutboxViewModel(transport: transport, outbox: store)

        await MainActor.run { vm.load() }
        // Two rapid submits of the same draft: the second lands while the
        // first is still awaiting the forced health probe. The isSending
        // guard must swallow it instead of enqueueing a duplicate row.
        await MainActor.run {
            vm.input = "tap tap"
            vm.send()
            vm.send()
        }
        try await waitForOutboxState { !vm.isSubmittingDraft }
        #expect(await MainActor.run {
            vm.messages.contains { message in
                message.role == "user" && message.content.contains { $0.text == "tap tap" }
            }
        })

        let commands = await store.loadCommands()
        #expect(commands.map(\.text) == ["tap tap"])
        #expect(await MainActor.run { vm.outboxStatesByMessageID.count } == 1)
    }

    @Test func `double submit during slash validation enqueues once`() async throws {
        let (store, _, databaseDirectory) = try makeOutboxStore()
        defer { try? FileManager.default.removeItem(at: databaseDirectory) }
        let transport = OutboxTestTransport(healthy: false, supportsSlashCommands: true)
        let commandListGate = DeleteGate()
        await transport.state.update { $0.commandListGate = commandListGate }
        let vm = await makeOutboxViewModel(transport: transport, outbox: store)

        await MainActor.run {
            vm.input = "/remote-command"
            vm.send()
        }
        await transport.state.commandListStarted.wait()
        await MainActor.run {
            vm.input = "newer draft"
            #expect(!vm.canSend)
            vm.send()
        }
        await commandListGate.open()

        try await waitForOutboxState { !vm.isSubmittingDraft }
        #expect(await store.loadCommands().count == 1)
        #expect(await store.loadCommands().map(\.text) == ["/remote-command"])
        #expect(await MainActor.run { vm.input } == "newer draft")
    }

    @Test func `stale history after the flush ack keeps the durable turn visible`() async throws {
        let (store, _, databaseDirectory) = try makeOutboxStore()
        defer { try? FileManager.default.removeItem(at: databaseDirectory) }
        let transport = OutboxTestTransport(healthy: false)
        let vm = await makeOutboxViewModel(transport: transport, outbox: store, transcriptCache: store)

        await MainActor.run { vm.load() }
        try await sendWhileOffline(vm, text: "must survive stale history")

        // The gateway acks the flush but its history snapshot lags: it still
        // returns only an older turn without the just-sent idempotency key.
        let staleRow = AnyCodable([
            "role": "assistant",
            "content": [["type": "text", "text": "older turn"]],
            "timestamp": 500.0,
        ] as [String: Any])
        await transport.state.update { $0.staleHistoryRows = [staleRow] }
        let sendGate = OutboxTestGate()
        await transport.state.update { $0.sendGate = sendGate }
        await transport.goOnline()
        await sendGate.waitUntilStarted()
        let flush = try #require(await vm.outboxFlushTask)
        await sendGate.release()
        await flush.value
        #expect(await store.loadCommands().map(\.status) == [.awaitingConfirmation])
        #expect(await MainActor.run {
            vm.messages.contains { message in
                message.content.contains { $0.text == "older turn" }
            }
        })
        // The cache remains a pure gateway snapshot. The durable confirmation
        // row is merged into the live view instead of being copied into it.
        if let pendingWrite = await MainActor.run(body: { vm.pendingCacheWriteTask }) {
            await pendingWrite.value
        }
        let cached = await store.loadTranscript(sessionKey: "main", agentID: "main")
        #expect(!cached.contains { message in
            message.content.contains { $0.text == "must survive stale history" }
        })
        #expect(await MainActor.run {
            vm.messages.contains { message in
                message.content.contains { $0.text == "must survive stale history" } &&
                    vm.outboxState(for: message.id) == .confirming
            }
        })
        await transport.state.update { $0.staleHistoryRows = nil }
        await MainActor.run { vm.refresh() }
        await vm.bootstrapTask?.value
        try await waitForOutboxState { vm.outboxStatesByMessageID.isEmpty }
        #expect(await store.loadCommands().isEmpty)
    }

    @Test func `send before restore adopts durable rows still queues behind them`() async throws {
        let (store, _, databaseDirectory) = try makeOutboxStore()
        defer { try? FileManager.default.removeItem(at: databaseDirectory) }
        // Persist a row as an earlier process would have.
        #expect(await store.enqueueCommand(OpenClawChatOutboxCommand(
            id: UUID().uuidString,
            sessionKey: "main",
            routingContract: "per-sender|main|main",
            text: "queued by the previous launch",
            thinking: "off",
            expectedSessionSettings: OpenClawChatSessionSettingsExpectation(permissionMode: nil, toolOverrides: nil),
            createdAt: Date().timeIntervalSince1970 - 60,
            status: .queued,
            retryCount: 0,
            lastError: nil)))

        // Healthy cold open: fire a send synchronously after load(), before
        // the async restore has adopted the durable row. The FIFO gate must
        // still route it behind the backlog.
        let transport = OutboxTestTransport(healthy: true)
        let sendGate = OutboxTestGate()
        await transport.state.update { $0.sendGate = sendGate }
        let vm = await makeOutboxViewModel(transport: transport, outbox: store)
        await MainActor.run {
            vm.load()
            vm.input = "typed instantly on open"
            vm.send()
        }

        await sendGate.waitUntilStarted()
        let flush = try #require(await vm.outboxFlushTask)
        try await waitForOutboxState { !vm.isSubmittingDraft }
        await sendGate.release()
        await flush.value
        #expect(await transport.state.sentMessages == [
            "queued by the previous launch",
            "typed instantly on open",
        ])
        #expect(await store.loadCommands().isEmpty)
    }

    @Test func `send right after a session switch still queues behind that session's backlog`() async throws {
        let (store, _, databaseDirectory) = try makeOutboxStore()
        defer { try? FileManager.default.removeItem(at: databaseDirectory) }
        #expect(await store.updateLastActiveLeafEntryID(
            "leaf-new",
            expectedEpoch: 0,
            for: OpenClawChatOutboxScope(sessionKey: "second", agentID: nil)))
        #expect(await store.updateLastActiveLeafEntryID(
            "leaf-new",
            expectedEpoch: 0,
            for: OpenClawChatOutboxScope(sessionKey: "second", agentID: "main")))
        // Backlog persisted for a session that is not initially visible.
        #expect(await store.enqueueCommand(OpenClawChatOutboxCommand(
            id: UUID().uuidString,
            sessionKey: "second",
            routingContract: "per-sender|main|main",
            text: "backlog in second session",
            thinking: "off",
            expectedSessionSettings: OpenClawChatSessionSettingsExpectation(permissionMode: nil, toolOverrides: nil),
            createdAt: Date().timeIntervalSince1970 - 60,
            status: .queued,
            retryCount: 0,
            lastError: nil)))

        // Start offline so the backlog cannot drain before the switch.
        let transport = OutboxTestTransport(healthy: false)
        let outbox = ScriptedOutbox(base: store)
        let vm = await makeOutboxViewModel(transport: transport, outbox: outbox)
        await MainActor.run { vm.load() }
        // Let "main" finish restoring so the FIFO gate flag is set for it.
        await vm.bootstrapTask?.value
        try await waitForOutboxState { vm.hasRestoredOutboxMessages }
        #expect(await MainActor.run { vm.hasRestoredOutboxMessages })

        // Delay outbox reads from here on so, after the switch, neither the
        // new session's restore nor the reconnect flush can observe the
        // backlog before the send's gate check runs. Only the reset-on-switch
        // keeps ordering safe in that window.
        await outbox.setLoadDelayNanoseconds(150_000_000)

        // Switch, reconnect, and send immediately: the restore gate must
        // reset with the switch, so this send routes behind the new
        // session's backlog instead of going live ahead of it.
        let sendGate = OutboxTestGate()
        await transport.state.update { $0.sendGate = sendGate }
        await MainActor.run { vm.switchSession(to: "second") }
        await transport.goOnline()
        await MainActor.run {
            vm.input = "typed right after switching"
            vm.send()
        }

        await sendGate.waitUntilStarted()
        let flush = try #require(await vm.outboxFlushTask)
        try await waitForOutboxState { !vm.isSubmittingDraft }
        await sendGate.release()
        await flush.value
        #expect(await transport.state.sentMessages == [
            "backlog in second session",
            "typed right after switching",
        ])
        #expect(await store.loadCommands().isEmpty)
    }

    @Test func `flush waits for an in-flight model patch before sending`() async throws {
        let (store, _, databaseDirectory) = try makeOutboxStore()
        defer { try? FileManager.default.removeItem(at: databaseDirectory) }
        let transport = OutboxTestTransport(healthy: false)
        let vm = await makeOutboxViewModel(transport: transport, outbox: store)

        await MainActor.run { vm.load() }
        try await sendWhileOffline(vm, text: "after the model change")

        // A model change is still patching when health recovers. The flush
        // must honor the same ordering as live sends and hold until the
        // patch resolves, or the run would start on the stale model.
        await MainActor.run { vm.selectModel("anthropic/claude-test") }
        await transport.waitUntilModelPatchStarted()
        #expect(await transport.modelPatchHasStarted())
        await transport.goOnline()
        try await Task.sleep(nanoseconds: 100_000_000)
        #expect(await transport.state.sentMessages.isEmpty)

        let sendGate = OutboxTestGate()
        await transport.state.update { $0.sendGate = sendGate }
        transport.releaseModelPatch()
        await sendGate.waitUntilStarted()
        let flush = try #require(await vm.outboxFlushTask)
        await sendGate.release()
        await flush.value
        #expect(await store.loadCommands().isEmpty)
        #expect(await transport.state.sentMessages == ["after the model change"])
    }

    @Test func `offline enqueue waits for a truly in-flight model patch`() async throws {
        let (store, _, databaseDirectory) = try makeOutboxStore()
        defer { try? FileManager.default.removeItem(at: databaseDirectory) }
        let transport = OutboxTestTransport(healthy: false)
        let vm = await makeOutboxViewModel(transport: transport, outbox: store)

        await MainActor.run { vm.load() }
        await MainActor.run {
            vm.selectModel("anthropic/claude-test")
            vm.input = "enqueue after model patch"
            vm.send()
        }
        await transport.waitUntilModelPatchStarted()
        #expect(await transport.modelPatchHasStarted())
        try await Task.sleep(for: .milliseconds(50))
        #expect(await store.loadCommands().isEmpty)

        transport.releaseModelPatch()
        try await waitForOutboxState { !vm.isSubmittingDraft }
        #expect(await store.loadCommands().map(\.text) == ["enqueue after model patch"])
        #expect(await transport.state.sentMessages.isEmpty)
    }

    @Test func `live send after reconnect queues behind draining outbox rows`() async throws {
        let (store, _, databaseDirectory) = try makeOutboxStore()
        defer { try? FileManager.default.removeItem(at: databaseDirectory) }
        let transport = OutboxTestTransport(healthy: false)
        let vm = await makeOutboxViewModel(transport: transport, outbox: store)

        await MainActor.run { vm.load() }
        try await sendWhileOffline(vm, text: "first, written offline")

        // Reconnect with the first send held mid-flight, then send live text
        // immediately: it must fall in line behind the draining row, not
        // race ahead of it.
        let gate = OutboxTestGate()
        await transport.state.update { $0.sendGate = gate }
        await transport.goOnline()
        await gate.waitUntilStarted()
        let flush = try #require(await vm.outboxFlushTask)
        #expect(await store.loadCommands().map(\.status) == [.sending])
        await MainActor.run {
            vm.input = "second, right after reconnect"
            vm.send()
        }
        try await waitForOutboxState { !vm.isSubmittingDraft }
        #expect(await store.loadCommands().map(\.text).contains("second, right after reconnect"))
        #expect(await transport.state.sentMessages.isEmpty)

        await gate.release()
        await flush.value
        #expect(await store.loadCommands().isEmpty)
        #expect(await transport.state.sentMessages == [
            "first, written offline",
            "second, right after reconnect",
        ])
    }

    @Test func `a stale second view model cannot cancel a claimed send`() async throws {
        let (store, _, databaseDirectory) = try makeOutboxStore()
        defer { try? FileManager.default.removeItem(at: databaseDirectory) }
        let transport = OutboxTestTransport(healthy: false)
        let sender = await makeOutboxViewModel(transport: transport, outbox: store)

        await MainActor.run { sender.load() }
        try await sendWhileOffline(sender, text: "already claimed")
        let observer = await makeOutboxViewModel(transport: transport, outbox: store)
        await MainActor.run { observer.load() }
        await observer.bootstrapTask?.value
        try await waitForOutboxState { observer.hasRestoredOutboxMessages }
        #expect(await MainActor.run { observer.outboxStatesByMessageID.count } == 1)

        let messageID = try #require(await MainActor.run {
            observer.messages.first { observer.outboxState(for: $0.id) == .queued }?.id
        })
        let sendGate = OutboxTestGate()
        await transport.state.update { $0.sendGate = sendGate }
        // This fake exposes one shared event stream, unlike native transports that
        // broadcast reconnects. Select the intended owner instead of racing the observer.
        await MainActor.run { sender.applyTransportHealth(true) }
        await sendGate.waitUntilStarted()
        let flush = try #require(await sender.outboxFlushTask)
        #expect(await store.loadCommands().map(\.status) == [.sending])
        await MainActor.run { observer.deleteOutboxMessage(messageID) }
        try await waitForOutboxState { observer.outboxState(for: messageID) == .sending }
        #expect(await MainActor.run { observer.outboxState(for: messageID) == .sending })
        #expect(await store.loadCommands().map(\.status) == [.sending])

        await transport.state.update { $0.healthy = true }
        await sendGate.release()
        await flush.value
        #expect(await store.loadCommands().isEmpty)
        #expect(await transport.state.sentMessages == ["already claimed"])
    }

    @Test func `both view models remove a command canceled by either one`() async throws {
        let (store, _, databaseDirectory) = try makeOutboxStore()
        defer { try? FileManager.default.removeItem(at: databaseDirectory) }
        let transport = OutboxTestTransport(healthy: false)
        let first = await makeOutboxViewModel(transport: transport, outbox: store)

        await MainActor.run { first.load() }
        try await sendWhileOffline(first, text: "cancel everywhere")
        let second = await makeOutboxViewModel(transport: transport, outbox: store)
        await MainActor.run { second.load() }
        await second.bootstrapTask?.value
        try await waitForOutboxState { second.hasRestoredOutboxMessages }
        #expect(await MainActor.run {
            first.outboxStatesByMessageID.count == 1 && second.outboxStatesByMessageID.count == 1
        })

        let firstID = try #require(await MainActor.run { first.messages.last?.id })
        let secondID = try #require(await MainActor.run { second.messages.last?.id })
        await MainActor.run { first.deleteOutboxMessage(firstID) }
        try await waitForOutboxState { !first.messages.contains { $0.role == "user" } }
        #expect(await store.loadCommands().isEmpty)
        #expect(await userTexts(first).isEmpty)

        await MainActor.run { second.deleteOutboxMessage(secondID) }
        try await waitForOutboxState { !second.messages.contains { $0.role == "user" } }
        #expect(await userTexts(second).isEmpty)
        #expect(await transport.state.sentMessages.isEmpty)
    }

    @Test func `cancellation invalidates another views in flight restore snapshot`() async throws {
        let (store, _, databaseDirectory) = try makeOutboxStore()
        defer { try? FileManager.default.removeItem(at: databaseDirectory) }
        let transport = OutboxTestTransport(healthy: false)
        let cancelingView = await makeOutboxViewModel(transport: transport, outbox: store)

        await MainActor.run { cancelingView.load() }
        try await sendWhileOffline(cancelingView, text: "stale snapshot")
        #expect(await store.enqueueCommand(outboxTestCommand(
            id: "c-survivor",
            text: "survivor",
            createdAt: Date().timeIntervalSince1970 + 1)))
        let staleOutbox = ScriptedOutbox(base: store, forwarding: .minimal)
        await staleOutbox.holdNextLoad()
        let staleView = await MainActor.run {
            OpenClawChatViewModel(
                sessionKey: "main",
                transport: transport,
                activeAgentId: "main",
                sessionRoutingContract: "per-sender|main|main",
                outbox: staleOutbox)
        }
        await MainActor.run { staleView.load() }
        await staleOutbox.waitUntilSnapshotCaptured()

        let messageID = try #require(await MainActor.run { cancelingView.messages.last?.id })
        await MainActor.run { cancelingView.deleteOutboxMessage(messageID) }
        try await waitForOutboxState { !cancelingView.messages.contains { $0.id == messageID } }
        #expect(await store.loadCommands().map(\.id) == ["c-survivor"])
        await staleOutbox.releaseSnapshot()
        try await Task.sleep(nanoseconds: 100_000_000)

        try await waitForOutboxState {
            staleView.messages.contains { $0.role == "user" && $0.content.contains { $0.text == "survivor" } }
        }
        #expect(await userTexts(staleView) == ["survivor"])
        #expect(await MainActor.run { staleView.outboxStatesByMessageID.count } == 1)
        #expect(await transport.state.sentMessages.isEmpty)
    }

    @Test func `confirmation invalidates cancellation claimed row reload`() async throws {
        let (store, _, databaseDirectory) = try makeOutboxStore()
        defer { try? FileManager.default.removeItem(at: databaseDirectory) }
        let outbox = ScriptedOutbox(base: store, forwarding: .minimal)
        let transport = OutboxTestTransport(healthy: false)
        let vm = await MainActor.run {
            OpenClawChatViewModel(
                sessionKey: "main",
                transport: transport,
                activeAgentId: "main",
                sessionRoutingContract: "per-sender|main|main",
                outbox: outbox)
        }

        await MainActor.run { vm.load() }
        try await sendWhileOffline(vm, text: "confirmed during delete")
        let command = try #require(await store.claimNextCommand())
        let messageID = try #require(await MainActor.run { vm.messages.last?.id })
        await outbox.holdNextLoad()
        await MainActor.run { vm.deleteOutboxMessage(messageID) }
        await outbox.waitUntilSnapshotCaptured()

        #expect(await store.confirmCommand(
            id: command.id,
            attemptVersion: command.attemptVersion) == .updated)
        await outbox.releaseSnapshot()
        try await waitForOutboxState { vm.outboxState(for: messageID) == nil }
        #expect(await MainActor.run { vm.outboxState(for: messageID) == nil })
        #expect(await userTexts(vm) == ["confirmed during delete"])
    }

    @Test(arguments: ["main", "other"])
    @MainActor func `retired receipt leaves the replacement route healthy`(session: String) async {
        let transport = OutboxTestTransport(healthy: true)
        let vm = OpenClawChatViewModel(sessionKey: "main", transport: transport)
        defer { vm.detachTransport() }
        guard case let .available(lease) = await transport.acquireOutboxRouteLease() else {
            Issue.record("Expected a route for the receipt read")
            return
        }
        let gate = OutboxTestGate()
        await transport.state.update { $0.historyGate = gate }
        let receipt = Task {
            await vm.refreshHistoriesAfterOutboxFlush(
                targets: [.init(presentationSessionKey: session, deliverySessionKey: session, agentID: nil): ["first"]],
                routeLease: lease)
        }
        await gate.waitUntilStarted()
        await transport.state.update { $0.routeGeneration += 1 }
        vm.applyTransportHealth(true)
        await gate.release()
        await receipt.value
        #expect(vm.healthOK)
    }

    @Test func `route replacement cannot retarget a claimed command`() async throws {
        let (store, _, databaseDirectory) = try makeOutboxStore()
        defer { try? FileManager.default.removeItem(at: databaseDirectory) }
        let transport = OutboxTestTransport(healthy: false)
        let vm = await makeOutboxViewModel(transport: transport, outbox: store)

        await MainActor.run { vm.load() }
        try await sendWhileOffline(vm, text: "belongs to the old route")
        let sendGate = OutboxTestGate()
        await transport.state.update { $0.sendGate = sendGate }
        await transport.goOnline()
        await sendGate.waitUntilStarted()
        let flush = try #require(await vm.outboxFlushTask)
        #expect(await store.loadCommands().map(\.status) == [.sending])

        await transport.state.update { $0.routeGeneration += 1 }
        await sendGate.release()
        await flush.value
        #expect(await store.loadCommands().map(\.status) == [.queued])
        #expect(await transport.state.sentMessages.isEmpty)
        #expect(await store.loadCommands().first?.lastError == nil)
        #expect(await MainActor.run { !vm.healthOK })
    }
}
