import Foundation
import GRDB
import Observation
import OpenClawProtocol
import Synchronization
import Testing
import UIKit
import UserNotifications
@testable import OpenClaw
@testable import OpenClawChatUI
@testable import OpenClawKit

private func parseWatchExecApprovalResolvePayload(
    _ payload: [String: Any], transport: String) throws -> WatchExecApprovalResolveEvent?
{
    guard case let .execApprovalResolve(event)? = try WatchMessagingPayloadCodec.parseInboundPayload(
        payload, transport: transport)
    else { return nil }
    return event
}

private func parseWatchExecApprovalSnapshotRequestPayload(
    _ payload: [String: Any], transport: String) throws -> WatchExecApprovalSnapshotRequestEvent?
{
    guard case let .execApprovalSnapshotRequest(event)? = try WatchMessagingPayloadCodec.parseInboundPayload(
        payload, transport: transport)
    else { return nil }
    return event
}

private func parseWatchAppSnapshotRequestPayload(
    _ payload: [String: Any], transport: String) throws -> WatchAppSnapshotRequestEvent?
{
    guard case let .appSnapshotRequest(event)? = try WatchMessagingPayloadCodec.parseInboundPayload(
        payload, transport: transport)
    else { return nil }
    return event
}

private func parseWatchAppCommandPayload(
    _ payload: [String: Any], transport: String) throws -> WatchAppCommandEvent?
{
    guard case let .appCommand(event)? = try WatchMessagingPayloadCodec.parseInboundPayload(
        payload, transport: transport)
    else { return nil }
    return event
}

@MainActor
private final class MockVoiceNoteAudioCapture: VoiceNoteAudioCapture {
    private(set) var cancelCallCount = 0
    private(set) var permissionRequestCount = 0

    func requestPermission() async -> Bool {
        self.permissionRequestCount += 1
        return true
    }

    func start(url _: URL) throws {}
    func stop() -> TimeInterval {
        1
    }

    func cancel() {
        self.cancelCallCount += 1
    }

    func setFailureHandler(_: @escaping @MainActor () -> Void) {}
}

private actor CancellingCameraService: CameraServicing {
    func listDevices() async -> [OpenClawCameraDeviceInfo] {
        []
    }

    func snap(
        params _: OpenClawCameraSnapParams,
        defaultFacing _: OpenClawCameraFacing) async throws -> OpenClawCameraSnapResult
    {
        throw CancellationError()
    }

    func clip(
        params _: OpenClawCameraClipParams,
        defaultFacing _: OpenClawCameraFacing) async throws -> OpenClawCameraClipResult
    {
        throw CancellationError()
    }
}

private actor RecordingCameraService: CameraServicing {
    private var clipCalls = 0

    func listDevices() async -> [OpenClawCameraDeviceInfo] {
        [OpenClawCameraDeviceInfo(
            id: "front-camera",
            name: "Front Camera",
            position: "front",
            deviceType: "builtInWideAngleCamera")]
    }

    func snap(
        params _: OpenClawCameraSnapParams,
        defaultFacing _: OpenClawCameraFacing) async throws -> OpenClawCameraSnapResult
    {
        .init(format: "jpg", base64: "c25hcA==", width: 37, height: 23)
    }

    func clip(
        params _: OpenClawCameraClipParams,
        defaultFacing _: OpenClawCameraFacing) async throws -> OpenClawCameraClipResult
    {
        self.clipCalls += 1
        return .init(format: "mp4", base64: "Y2xpcA==", durationMs: 1700, hasAudio: true)
    }

    func clipCallCount() -> Int {
        self.clipCalls
    }
}

private actor ApprovalResolutionCapture {
    private var kind: ApprovalKind?

    func record(kind: ApprovalKind) {
        self.kind = kind
    }

    func recordedKind() -> ApprovalKind? {
        self.kind
    }
}

private actor WatchApprovalReadbackProbe {
    private var approvalIDs: [String] = []

    func record(_ approvalID: String) {
        self.approvalIDs.append(approvalID)
    }

    func snapshot() -> [String] {
        self.approvalIDs
    }
}

private actor MockHealthSummaryService: HealthSummaryServicing {
    private(set) var periods: [OpenClawHealthSummaryPeriod] = []

    func summary(params: OpenClawHealthSummaryParams) async throws -> OpenClawHealthSummaryPayload {
        self.periods.append(params.period)
        return OpenClawHealthSummaryPayload(
            period: params.period,
            startISO: "2026-07-06T00:00:00Z",
            endISO: "2026-07-12T18:30:00Z",
            timeZoneIdentifier: "America/Los_Angeles",
            stepCount: 42000,
            sleepDurationMinutes: 2880,
            restingHeartRateBpm: 61.2,
            workoutCount: 3,
            workoutDurationMinutes: 145)
    }
}

private actor BlockingAudioCameraService: CameraServicing {
    private let barrier: TalkPreparationBarrier

    init(barrier: TalkPreparationBarrier) {
        self.barrier = barrier
    }

    func listDevices() async -> [OpenClawCameraDeviceInfo] {
        []
    }

    func snap(
        params _: OpenClawCameraSnapParams,
        defaultFacing _: OpenClawCameraFacing) async throws -> OpenClawCameraSnapResult
    {
        .init(format: "jpg", base64: "", width: 1, height: 1)
    }

    func clip(
        params _: OpenClawCameraClipParams,
        defaultFacing _: OpenClawCameraFacing) async throws -> OpenClawCameraClipResult
    {
        await self.barrier.suspendFirstPreparation()
        try Task.checkCancellation()
        return .init(format: "mp4", base64: "", durationMs: 1, hasAudio: true)
    }
}

private actor BlockingAudioScreenRecorder: ScreenRecordingServicing {
    private let barrier: TalkPreparationBarrier
    private var recordCalls = 0

    init(barrier: TalkPreparationBarrier) {
        self.barrier = barrier
    }

    func record(
        screenIndex _: Int?,
        durationMs _: Int?,
        fps _: Double?,
        includeAudio _: Bool?,
        outPath _: String?) async throws -> String
    {
        self.recordCalls += 1
        await self.barrier.suspendFirstPreparation()
        try Task.checkCancellation()
        let url = FileManager.default.temporaryDirectory
            .appendingPathComponent("openclaw-screen-test-\(UUID().uuidString).mp4")
        try Data().write(to: url)
        return url.path
    }

    func recordCallCount() -> Int {
        self.recordCalls
    }
}

private actor CancellationIgnoringScreenRecorder: ScreenRecordingServicing {
    private let barrier: TalkPreparationBarrier
    private let outputURL: URL

    init(barrier: TalkPreparationBarrier, outputURL: URL) {
        self.barrier = barrier
        self.outputURL = outputURL
    }

    func record(
        screenIndex _: Int?,
        durationMs _: Int?,
        fps _: Double?,
        includeAudio _: Bool?,
        outPath _: String?) async throws -> String
    {
        await self.barrier.suspendFirstPreparation()
        try Data([0x01]).write(to: self.outputURL)
        return self.outputURL.path
    }
}

private actor OverlappingCameraService: CameraServicing {
    private let firstStarted: AsyncStream<Void>.Continuation
    private let secondStarted: AsyncStream<Void>.Continuation
    private var firstGate: CheckedContinuation<Void, Never>?
    private var secondGate: CheckedContinuation<Void, Never>?
    private var snapCount = 0

    init(
        firstStarted: AsyncStream<Void>.Continuation,
        secondStarted: AsyncStream<Void>.Continuation)
    {
        self.firstStarted = firstStarted
        self.secondStarted = secondStarted
    }

    func listDevices() async -> [OpenClawCameraDeviceInfo] {
        []
    }

    func snap(
        params _: OpenClawCameraSnapParams,
        defaultFacing _: OpenClawCameraFacing) async throws -> OpenClawCameraSnapResult
    {
        self.snapCount += 1
        if self.snapCount == 1 {
            self.firstStarted.yield()
            self.firstStarted.finish()
            await withCheckedContinuation { self.firstGate = $0 }
            throw CancellationError()
        }

        self.secondStarted.yield()
        self.secondStarted.finish()
        await withCheckedContinuation { self.secondGate = $0 }
        return .init(format: "jpg", base64: "", width: 1, height: 1)
    }

    func clip(
        params _: OpenClawCameraClipParams,
        defaultFacing _: OpenClawCameraFacing) async throws -> OpenClawCameraClipResult
    {
        throw CancellationError()
    }

    func releaseFirst() {
        self.firstGate?.resume()
        self.firstGate = nil
    }

    func releaseSecond() {
        self.secondGate?.resume()
        self.secondGate = nil
    }
}

@MainActor
private final class TalkPreparationBarrier {
    private var didEnter = false
    private var enteredContinuation: CheckedContinuation<Void, Never>?
    private var releaseContinuation: CheckedContinuation<Void, Never>?

    func suspendFirstPreparation() async {
        guard !self.didEnter else { return }
        self.didEnter = true
        self.enteredContinuation?.resume()
        self.enteredContinuation = nil
        await withCheckedContinuation { continuation in
            self.releaseContinuation = continuation
        }
    }

    func waitUntilEntered() async {
        if self.didEnter {
            return
        }
        await withCheckedContinuation { continuation in
            self.enteredContinuation = continuation
        }
    }

    func release() {
        self.releaseContinuation?.resume()
        self.releaseContinuation = nil
    }
}

@MainActor
private func waitForTalkCondition(_ condition: @MainActor () -> Bool) async {
    for _ in 0..<2000 {
        if condition() {
            return
        }
        try? await Task.sleep(nanoseconds: 1_000_000)
    }
    Issue.record("Timed out waiting for Talk state")
}

private func talkRequest(id: String, command: OpenClawTalkCommand) -> BridgeInvokeRequest {
    BridgeInvokeRequest(id: id, command: command.rawValue)
}

private func decodeTalkPayload<T: Decodable>(_ type: T.Type, from response: BridgeInvokeResponse) throws -> T {
    let data = try #require(response.payloadJSON?.data(using: .utf8))
    return try JSONDecoder().decode(type, from: data)
}

private func makeAgentDeepLinkURL(
    message: String,
    deliver: Bool = false,
    to: String? = nil,
    channel: String? = nil) -> URL
{
    var components = URLComponents()
    components.scheme = "openclaw"
    components.host = "agent"
    var queryItems: [URLQueryItem] = [URLQueryItem(name: "message", value: message)]
    if deliver {
        queryItems.append(URLQueryItem(name: "deliver", value: "1"))
    }
    if let to {
        queryItems.append(URLQueryItem(name: "to", value: to))
    }
    if let channel {
        queryItems.append(URLQueryItem(name: "channel", value: channel))
    }
    components.queryItems = queryItems
    return components.url!
}

private func makeWatchChatRawMessage(
    role: String,
    text: String?,
    type: String = "text",
    timestamp: Double,
    idempotencyKey: String? = nil,
    stopReason: String? = nil) throws -> AnyCodable
{
    let message = OpenClawChatMessage(
        role: role,
        content: [
            OpenClawChatMessageContent(
                type: type,
                text: text,
                mimeType: nil,
                fileName: nil,
                content: nil),
        ],
        timestamp: timestamp,
        idempotencyKey: idempotencyKey,
        stopReason: stopReason ?? (role == "assistant" ? "stop" : nil))
    let data = try JSONEncoder().encode(message)
    return try JSONDecoder().decode(AnyCodable.self, from: data)
}

private func makeProjectedWatchChatRawMessage(
    role: String,
    text: String,
    timestamp: Double,
    serverId: String,
    runID: String? = nil,
    idempotencyKey: String? = nil,
    stopReason: String? = nil,
    isMessageToolMirror: Bool = false) throws -> AnyCodable
{
    var metadata = ["id": serverId]
    metadata["runId"] = runID
    var object: [String: Any] = [
        "role": role,
        "content": [["type": "text", "text": text]],
        "timestamp": timestamp,
        "__openclaw": metadata,
    ]
    object["idempotencyKey"] = idempotencyKey
    object["stopReason"] = stopReason
    if isMessageToolMirror {
        object["openclawMessageToolMirror"] = [
            "toolName": "message",
            "sourceReplySink": "internal-ui",
            "sourceMessageSeq": 42,
        ]
    }
    let data = try JSONSerialization.data(withJSONObject: object)
    return try JSONDecoder().decode(AnyCodable.self, from: data)
}

private func encodedFixtureJSON(_ value: some Encodable) -> String {
    guard let data = try? JSONEncoder().encode(value) else {
        preconditionFailure("Could not encode test fixture")
    }
    return String(decoding: data, as: UTF8.self)
}

private func execApprovalPresentation(
    commandText: String,
    commandPreview: String? = nil,
    warningText: String? = nil,
    agentID: String? = "main",
    allowedDecisions: [ApprovalDecision] = [.allowOnce, .deny]) -> ApprovalPresentation
{
    .exec(ExecApprovalPresentation(
        kind: ApprovalKind.exec.rawValue,
        commandtext: commandText,
        commandpreview: AnyCodable(commandPreview ?? commandText),
        warningtext: warningText.map(AnyCodable.init) ?? AnyCodable(NSNull()),
        host: AnyCodable("gateway"),
        nodeid: AnyCodable(NSNull()),
        agentid: agentID.map(AnyCodable.init) ?? AnyCodable(NSNull()),
        alloweddecisions: allowedDecisions))
}

private func pluginApprovalPresentation(
    title: String,
    description: String) -> ApprovalPresentation
{
    .plugin(PluginApprovalPresentation(
        kind: ApprovalKind.plugin.rawValue,
        title: title,
        description: description,
        severity: .warning,
        pluginid: AnyCodable("example"),
        toolname: AnyCodable("guarded"),
        agentid: AnyCodable("main"),
        alloweddecisions: [.allowOnce, .deny]))
}

private func systemAgentApprovalPresentation() -> ApprovalPresentation {
    .systemAgent(SystemAgentApprovalPresentation(
        kind: "system-agent",
        title: "Review configuration change",
        description: "Update the proposed setting.",
        proposalhash: "synthetic-proposal",
        agentid: AnyCodable("main"),
        alloweddecisions: [AnyCodable("allow-once"), AnyCodable("deny")]))
}

private func makePendingApprovalJSON(
    id: String,
    presentation: ApprovalPresentation,
    createdAtMs: Int = 100,
    expiresAtMs: Int = 4_000_000_000_000) -> String
{
    encodedFixtureJSON(ApprovalGetResult(approval: .pending(PendingApprovalSnapshot(
        id: id,
        urlpath: "/approve/\(id)",
        createdatms: createdAtMs,
        expiresatms: expiresAtMs,
        presentation: presentation,
        status: "pending"))))
}

private func makePendingApprovalListJSON(
    id: String,
    kind: ApprovalKind,
    sessionKey: String,
    createdAtMs: Double = 100,
    expiresAtMs: Double = 4_000_000_000_000) throws -> String
{
    let payload: [[String: Any]] = [[
        "id": id,
        "approvalKind": kind.rawValue,
        "request": ["sessionKey": sessionKey, "agentId": "worker"],
        "createdAtMs": createdAtMs,
        "expiresAtMs": expiresAtMs,
    ]]
    return try String(decoding: JSONSerialization.data(withJSONObject: payload), as: UTF8.self)
}

private func makePendingExecApprovalJSON(
    _ approvalID: String,
    commandText: String = "echo held",
    commandPreview: String? = nil,
    warningText: String? = nil,
    agentID: String? = "main",
    allowedDecisions: [ApprovalDecision] = [.allowOnce, .deny]) -> String
{
    makePendingApprovalJSON(
        id: approvalID,
        presentation: execApprovalPresentation(
            commandText: commandText,
            commandPreview: commandPreview,
            warningText: warningText,
            agentID: agentID,
            allowedDecisions: allowedDecisions))
}

private func makeDeniedExecApprovalJSON(
    _ approvalID: String,
    commandText: String,
    commandPreview: String? = nil,
    warningText: String? = nil,
    allowedDecisions: [ApprovalDecision] = [.allowOnce, .deny],
    expiresAtMs: Int = 200,
    applied: Bool? = nil) -> String
{
    let approval = DeniedApprovalSnapshot(
        id: approvalID,
        urlpath: "/approve/\(approvalID)",
        createdatms: 100,
        expiresatms: expiresAtMs,
        presentation: execApprovalPresentation(
            commandText: commandText,
            commandPreview: commandPreview,
            warningText: warningText,
            allowedDecisions: allowedDecisions),
        resolvedatms: 150,
        status: "denied",
        decision: ApprovalDecision.deny.rawValue,
        reason: .user)
    if let applied {
        return encodedFixtureJSON(ApprovalResolveResult(applied: applied, approval: .denied(approval)))
    }
    return encodedFixtureJSON(ApprovalGetResult(approval: .denied(approval)))
}

private func makeDeniedPluginApprovalJSON(_ approvalID: String, applied: Bool) -> String {
    let approval = DeniedApprovalSnapshot(
        id: approvalID,
        urlpath: "/approve/\(approvalID)",
        createdatms: 100,
        expiresatms: 200,
        presentation: pluginApprovalPresentation(title: "Plugin approval", description: "Review"),
        resolvedatms: 150,
        status: "denied",
        decision: ApprovalDecision.deny.rawValue,
        reason: .user)
    return encodedFixtureJSON(ApprovalResolveResult(applied: applied, approval: .denied(approval)))
}

private func makeAllowedExecApprovalJSON(
    _ approvalID: String,
    commandText: String,
    decision: ApprovalAllowDecision,
    applied: Bool) -> String
{
    let approval = AllowedApprovalSnapshot(
        id: approvalID,
        urlpath: "/approve/\(approvalID)",
        createdatms: 100,
        expiresatms: 4_000_000_000_000,
        presentation: execApprovalPresentation(commandText: commandText),
        resolvedatms: 150,
        status: "allowed",
        decision: decision,
        reason: .user)
    return encodedFixtureJSON(ApprovalResolveResult(applied: applied, approval: .allowed(approval)))
}

private func makeGatewayPair(
    firstURL: URL,
    firstStableID: String = "gateway-a",
    firstToken: String = "token-a",
    secondURL: URL,
    secondStableID: String = "gateway-b",
    secondToken: String = "token-b") throws -> (GatewayConnectConfig, GatewayConnectConfig)
{
    let options = GatewayConnectOptions(
        role: "node",
        scopes: [],
        caps: [],
        commands: [],
        permissions: [:],
        clientId: "ios",
        clientMode: "node",
        clientDisplayName: "Phone")
    return try (
        GatewayConnectConfig(
            url: firstURL,
            stableID: firstStableID,
            tls: nil,
            token: firstToken,
            bootstrapToken: nil,
            password: nil,
            nodeOptions: options),
        GatewayConnectConfig(
            url: secondURL,
            stableID: secondStableID,
            tls: nil,
            token: secondToken,
            bootstrapToken: nil,
            password: nil,
            nodeOptions: options))
}

/// Operational approval fixtures need a configured owner, not merely remembered chat identity.
@MainActor
private func configureMockApprovalRoute(_ model: NodeAppModel, stableID: String = "test-gateway") {
    guard let url = URL(string: "wss://approval-fixture.example.test") else {
        preconditionFailure("Invalid synthetic approval route")
    }
    model.activeGatewayConnectConfig = GatewayConnectConfig(
        url: url,
        stableID: stableID,
        tls: nil,
        token: "synthetic-approval-token",
        bootstrapToken: nil,
        password: nil,
        nodeOptions: GatewayConnectOptions(
            role: "node",
            scopes: [],
            caps: [],
            commands: [],
            permissions: [:],
            clientId: "ios",
            clientMode: "node",
            clientDisplayName: "Phone"))
    model.connectedGatewayID = stableID
}

@MainActor
private func makeWatchModel() -> (MockWatchMessagingService, NodeAppModel) {
    let watchService = MockWatchMessagingService()
    return (watchService, NodeAppModel(watchMessagingService: watchService))
}

@MainActor
private func makeWatchModel(
    notificationCenter: NotificationCentering) -> (MockWatchMessagingService, NodeAppModel)
{
    let watchService = MockWatchMessagingService()
    return (watchService, NodeAppModel(
        notificationCenter: notificationCenter,
        watchMessagingService: watchService))
}

@MainActor
private func makeTalkModel() -> (TalkModeManager, NodeAppModel) {
    let talkMode = TalkModeManager(allowSimulatorCapture: true)
    return (talkMode, NodeAppModel(talkMode: talkMode))
}

@MainActor
private func makeNodeModelWithMockServices() -> NodeAppModel {
    NodeAppModel(
        notificationCenter: MockBootstrapNotificationCenter(),
        watchMessagingService: MockWatchMessagingService())
}

@MainActor
private func makeNotificationModel(
    status: NotificationAuthorizationStatus) -> (MockBootstrapNotificationCenter, NodeAppModel)
{
    let center = MockBootstrapNotificationCenter()
    center.status = status
    return (center, NodeAppModel(notificationCenter: center))
}

private func makeInvokeRequest(
    id: String,
    command: String,
    params: some Encodable) throws -> BridgeInvokeRequest
{
    let data = try JSONEncoder().encode(params)
    return BridgeInvokeRequest(id: id, command: command, paramsJSON: String(decoding: data, as: UTF8.self))
}

private func makeWatchApprovalSnapshotRequest(
    _ id: String,
    gateway: String? = "test-gateway",
    held: [WatchExecApprovalSnapshotRequestItem] = [],
    sentAt: Int64) -> WatchExecApprovalSnapshotRequestEvent
{
    .init(
        requestId: id,
        gatewayStableID: gateway,
        heldApprovals: held,
        sentAtMs: sentAt,
        transport: "sendMessage")
}

private func makeWatchAppCommand(
    _ id: String,
    _ command: OpenClawWatchAppCommand,
    session: String? = "main",
    gateway: String? = nil,
    text: String? = nil,
    sentAt: Int64,
    transport: String = "sendMessage") -> WatchAppCommandEvent
{
    .init(
        commandId: id,
        command: command,
        sessionKey: session,
        gatewayStableID: gateway,
        text: text,
        sentAtMs: sentAt,
        transport: transport)
}

private func makeExpiredExecApprovalJSON(_ approvalID: String) -> String {
    #"{"approval":{"id":"\#(approvalID)","status":"expired","urlPath":"/approve/\#(approvalID)","createdAtMs":0,"expiresAtMs":1,"resolvedAtMs":2,"reason":"timeout","presentation":{"kind":"exec","commandText":"echo expired","commandPreview":"echo expired","warningText":null,"host":"gateway","nodeId":null,"agentId":"main","allowedDecisions":["allow-once","deny"]}}}"#
}

private func makeLegacyWatchQueue(_ id: String, gateway: String, text: String) throws -> Data {
    struct Queued: Encodable {
        let gatewayStableID: String
        let event: WatchAppCommandEvent
    }
    return try JSONEncoder().encode([Queued(
        gatewayStableID: gateway,
        event: makeWatchAppCommand(id, .sendChat, text: text, sentAt: 134, transport: "transferUserInfo"))])
}

@MainActor
private func waitForMainActorWork(
    timeout: Duration = .seconds(2),
    _ condition: () -> Bool) async -> Bool
{
    let clock = ContinuousClock()
    let deadline = clock.now.advanced(by: timeout)
    while clock.now < deadline {
        if condition() {
            return true
        }
        await Task.yield()
    }
    return condition()
}

@MainActor
@Observable
private final class MockWatchMessagingService: @preconcurrency WatchMessagingServicing, @unchecked Sendable {
    var chatChanges: [OpenClawWatchChatDeliveryContext] = []
    var currentStatus = WatchMessagingStatus(
        supported: true,
        paired: true,
        appInstalled: true,
        reachable: true,
        activationState: "activated")
    var nextSendResult = WatchNotificationSendResult(
        deliveredImmediately: true,
        queuedForDelivery: false,
        transport: "sendMessage")
    var sendError: Error?
    var sendNotificationHandler: (() async throws -> WatchNotificationSendResult)?
    var sendChatDeliveryReceiptHandler: ((OpenClawWatchChatDeliveryReceipt) async throws
        -> WatchNotificationSendResult)?
    var lastSent: (id: String, params: OpenClawWatchNotifyParams, gatewayStableID: String?)?
    var lastDirectNodeSetupCode: String?
    var lastSentExecApprovalPrompt: OpenClawWatchExecApprovalPromptMessage?
    var sentExecApprovalPrompts: [OpenClawWatchExecApprovalPromptMessage] = []
    var lastSentExecApprovalResolved: OpenClawWatchExecApprovalResolvedMessage?
    var lastSentExecApprovalExpired: OpenClawWatchExecApprovalExpiredMessage?
    var lastSentExecApprovalSnapshot: OpenClawWatchExecApprovalSnapshotMessage?
    var sentExecApprovalSnapshots: [OpenClawWatchExecApprovalSnapshotMessage] = []
    var lastSentAppSnapshot: OpenClawWatchAppSnapshotMessage?
    var syncExecApprovalSnapshotHandler: ((OpenClawWatchExecApprovalSnapshotMessage) async throws
        -> WatchNotificationSendResult)?
    var sentChatReceipts: [OpenClawWatchChatDeliveryReceipt] = []
    var lastChatDeliveryContext: OpenClawWatchChatDeliveryContext?
    private var statusHandler: (@Sendable (WatchMessagingStatus) -> Void)?
    private var chatDeliveryHandler: (@Sendable (OpenClawWatchChatDeliveryCommand) async throws -> Void)?
    private var chatReceiptAckHandler: (@Sendable (OpenClawWatchChatDeliveryReceiptAck) async throws -> Void)?
    private var legacyChatRejectedHandler: (@Sendable () -> Void)?
    private var execApprovalResolveHandler: (@Sendable (WatchExecApprovalResolveEvent) -> Void)?
    private var execApprovalSnapshotRequestHandler: (@Sendable (WatchExecApprovalSnapshotRequestEvent) -> Void)?
    private var appSnapshotRequestHandler: (@Sendable (WatchAppSnapshotRequestEvent) -> Void)?
    private var appCommandHandler: (@Sendable (WatchAppCommandEvent) -> Void)?

    func status() async -> WatchMessagingStatus {
        self.currentStatus
    }

    func setStatusHandler(_ handler: (@Sendable (WatchMessagingStatus) -> Void)?) {
        self.statusHandler = handler
    }

    func emitStatus(_ status: WatchMessagingStatus) {
        self.currentStatus = status
        self.statusHandler?(status)
    }

    func setChatDeliveryHandler(
        _ handler: (@Sendable (OpenClawWatchChatDeliveryCommand) async throws -> Void)?)
    {
        self.chatDeliveryHandler = handler
    }

    func setChatDeliveryReceiptAckHandler(
        _ handler: (@Sendable (OpenClawWatchChatDeliveryReceiptAck) async throws -> Void)?)
    {
        self.chatReceiptAckHandler = handler
    }

    func setLegacyChatRejectedHandler(_ handler: (@Sendable () -> Void)?) {
        self.legacyChatRejectedHandler = handler
    }

    func setExecApprovalResolveHandler(_ handler: (@Sendable (WatchExecApprovalResolveEvent) -> Void)?) {
        self.execApprovalResolveHandler = handler
    }

    func setExecApprovalSnapshotRequestHandler(
        _ handler: (@Sendable (WatchExecApprovalSnapshotRequestEvent) -> Void)?)
    {
        self.execApprovalSnapshotRequestHandler = handler
    }

    func setAppSnapshotRequestHandler(_ handler: (@Sendable (WatchAppSnapshotRequestEvent) -> Void)?) {
        self.appSnapshotRequestHandler = handler
    }

    func setAppCommandHandler(_ handler: (@Sendable (WatchAppCommandEvent) -> Void)?) {
        self.appCommandHandler = handler
    }

    func sendNotification(
        id: String,
        params: OpenClawWatchNotifyParams,
        gatewayStableID: String?,
        chatDeliveryContext: OpenClawWatchChatDeliveryContext?) async throws -> WatchNotificationSendResult
    {
        self.lastSent = (id: id, params: params, gatewayStableID: gatewayStableID)
        self.lastChatDeliveryContext = chatDeliveryContext
        if let sendNotificationHandler {
            return try await sendNotificationHandler()
        }
        if let sendError {
            throw sendError
        }
        return self.nextSendResult
    }

    func sendDirectNodeSetup(setupCode: String) async throws -> WatchNotificationSendResult {
        self.lastDirectNodeSetupCode = setupCode
        if let sendError {
            throw sendError
        }
        return self.nextSendResult
    }

    func sendExecApprovalPrompt(
        _ message: OpenClawWatchExecApprovalPromptMessage) async throws -> WatchNotificationSendResult
    {
        self.lastSentExecApprovalPrompt = message
        self.sentExecApprovalPrompts.append(message)
        if let sendError {
            throw sendError
        }
        return self.nextSendResult
    }

    func sendExecApprovalResolved(
        _ message: OpenClawWatchExecApprovalResolvedMessage) async throws -> WatchNotificationSendResult
    {
        self.lastSentExecApprovalResolved = message
        if let sendError {
            throw sendError
        }
        return self.nextSendResult
    }

    func sendExecApprovalExpired(
        _ message: OpenClawWatchExecApprovalExpiredMessage) async throws -> WatchNotificationSendResult
    {
        self.lastSentExecApprovalExpired = message
        if let sendError {
            throw sendError
        }
        return self.nextSendResult
    }

    func syncExecApprovalSnapshot(
        _ message: OpenClawWatchExecApprovalSnapshotMessage) async throws -> WatchNotificationSendResult
    {
        self.lastSentExecApprovalSnapshot = message
        self.sentExecApprovalSnapshots.append(message)
        if let syncExecApprovalSnapshotHandler {
            return try await syncExecApprovalSnapshotHandler(message)
        }
        if let sendError {
            throw sendError
        }
        return self.nextSendResult
    }

    func syncAppSnapshot(
        _ message: OpenClawWatchAppSnapshotMessage) async throws -> WatchNotificationSendResult
    {
        self.lastSentAppSnapshot = message
        if let sendError {
            throw sendError
        }
        return self.nextSendResult
    }

    func sendChatDeliveryReceipt(
        _ receipt: OpenClawWatchChatDeliveryReceipt) async throws -> WatchNotificationSendResult
    {
        self.sentChatReceipts.append(receipt)
        if let sendChatDeliveryReceiptHandler {
            return try await sendChatDeliveryReceiptHandler(receipt)
        }
        if let sendError {
            throw sendError
        }
        return self.nextSendResult
    }

    func emitChatDelivery(_ command: OpenClawWatchChatDeliveryCommand) async throws {
        try await self.chatDeliveryHandler?(command)
    }

    func emitChatReceiptAck(_ acknowledgment: OpenClawWatchChatDeliveryReceiptAck) async throws {
        try await self.chatReceiptAckHandler?(acknowledgment)
    }

    func emitLegacyChat() {
        self.legacyChatRejectedHandler?()
    }

    func emitExecApprovalResolve(_ event: WatchExecApprovalResolveEvent) {
        self.execApprovalResolveHandler?(event)
    }

    func emitExecApprovalSnapshotRequest(_ event: WatchExecApprovalSnapshotRequestEvent) {
        self.execApprovalSnapshotRequestHandler?(event)
    }

    func emitAppSnapshotRequest(_ event: WatchAppSnapshotRequestEvent) {
        self.appSnapshotRequestHandler?(event)
    }

    func emitAppCommand(_ event: WatchAppCommandEvent) {
        self.appCommandHandler?(event)
    }
}

@MainActor
private final class WatchMessageSendGate {
    private(set) var commandIDs: [String] = []
    private var continuation: CheckedContinuation<Void, Never>?
    private var released = false
    private let firstSend = AsyncStream<String>.makeStream(bufferingPolicy: .bufferingNewest(1))

    func waitForFirstSend() async throws -> String? {
        if let commandID = self.commandIDs.first { return commandID }
        let stream = self.firstSend.stream
        return try await AsyncTimeout.withTimeout(
            seconds: 2,
            onTimeout: { URLError(.timedOut) })
        {
            var iterator = stream.makeAsyncIterator()
            return await iterator.next()
        }
    }

    func holdFirstSend(commandID: String) async -> Int {
        self.commandIDs.append(commandID)
        if self.commandIDs.count == 1 {
            self.firstSend.continuation.yield(commandID)
            self.firstSend.continuation.finish()
        }
        let attempt = self.commandIDs.count { $0 == commandID }
        if self.commandIDs.count == 1, !self.released {
            await withCheckedContinuation { self.continuation = $0 }
        }
        return attempt
    }

    func release() {
        self.released = true
        self.continuation?.resume()
        self.continuation = nil
    }
}

/// Shared by the phone coordinator and actual WC delegate admission tests.
@MainActor
final class WatchDeliveryFixture {
    let directory: URL
    let databases: OpenClawClientDatabases
    let journal: OpenClawWatchMessageJournal
    let context: OpenClawWatchChatDeliveryContext
    let gateway = GatewayNodeSession()
    fileprivate let messaging = MockWatchMessagingService()
    var chatChanges: [OpenClawWatchChatDeliveryContext] {
        self.messaging.chatChanges
    }

    let coordinator: WatchReplyCoordinator

    init(legacy: OpenClawWatchMessageLegacyImport = .init(messages: [], recentMessageIDs: [])) async throws {
        self.directory = FileManager.default.temporaryDirectory
            .appendingPathComponent("watch-delivery-\(UUID().uuidString)", isDirectory: true)
        self.databases = try OpenClawClientDatabases(directoryURL: self.directory)
        self.journal = self.databases.watchMessages
        try await self.journal.importLegacy(legacy, nowMs: WatchMessagingPayloadCodec.nowMs())
        try await self.journal.recoverInterruptedWork(nowMs: WatchMessagingPayloadCodec.nowMs())
        let gatewayID = "watch-journal-\(UUID().uuidString)"
        let identity = try #require(OpenClawChatSessionRoutingIdentity(
            scope: "per-sender", mainSessionKey: "main", defaultAgentID: "main"))
        let cache = self.databases.store(gatewayID: gatewayID)
        await cache.storeSessionRoutingIdentity(identity)
        await cache.retire()
        let route = try #require(try await self.journal.route(gatewayStableID: gatewayID))
        self.context = try OpenClawWatchChatDeliveryContext(
            gatewayStableID: gatewayID,
            routeGeneration: #require(route.owner.routeGeneration),
            agentId: "researcher",
            sessionKey: "agent:researcher:main",
            deliverySessionKey: "agent:researcher:main",
            sessionRoutingContract: identity.contract)
        self.coordinator = WatchReplyCoordinator(
            journal: self.journal,
            gateway: self.gateway,
            messaging: self.messaging,
            reportStorageWarning: { message in
                if message != nil { Issue.record("unexpected journal failure") }
            },
            chatChanged: { [messaging = self.messaging] in messaging.chatChanges.append($0) })
    }

    func command(
        id: String = UUID().uuidString,
        body: OpenClawWatchChatDeliveryBody = .chat(text: "A synthetic Watch message"))
        -> OpenClawWatchChatDeliveryCommand
    {
        OpenClawWatchChatDeliveryCommand(
            context: self.context,
            commandId: id,
            submittedAtMs: WatchMessagingPayloadCodec.nowMs(),
            body: body)
    }

    func close() async {
        await self.gateway.disconnect()
        await self.coordinator.stopAndWait()
        try? self.databases.close()
        try? FileManager.default.removeItem(at: self.directory)
    }
}

@MainActor
private func withWatchDeliveryFixture(
    legacy: OpenClawWatchMessageLegacyImport = .init(messages: [], recentMessageIDs: []),
    _ body: (WatchDeliveryFixture) async throws -> Void) async throws
{
    let fixture = try await WatchDeliveryFixture(legacy: legacy)
    do {
        try await body(fixture)
    } catch {
        await fixture.close()
        throw error
    }
    await fixture.close()
}

private final class MockBootstrapNotificationCenter: NotificationCentering, @unchecked Sendable {
    var status: NotificationAuthorizationStatus = .notDetermined
    var authorizationStatusHandler: (@Sendable () async -> NotificationAuthorizationStatus)?
    var addCalls = 0
    var lastAddedRequest: UNNotificationRequest?
    let notificationAdded = AsyncTestGate()
    var pendingRemovedIdentifiers: [[String]] = []
    var deliveredRemovedIdentifiers: [[String]] = []
    var delivered: [NotificationSnapshot] = []

    func authorizationStatus() async -> NotificationAuthorizationStatus {
        if let authorizationStatusHandler {
            return await authorizationStatusHandler()
        }
        return self.status
    }

    func add(_ request: UNNotificationRequest) async throws {
        self.addCalls += 1
        self.lastAddedRequest = request
        self.notificationAdded.open()
    }

    func removePendingNotificationRequests(withIdentifiers identifiers: [String]) async {
        self.pendingRemovedIdentifiers.append(identifiers)
    }

    func removeDeliveredNotifications(withIdentifiers identifiers: [String]) async {
        self.deliveredRemovedIdentifiers.append(identifiers)
    }

    func deliveredNotifications() async -> [NotificationSnapshot] {
        self.delivered
    }
}

private actor NotificationAuthorizationGate {
    private var didStart = false
    private var continuation: CheckedContinuation<NotificationAuthorizationStatus, Never>?

    func wait() async -> NotificationAuthorizationStatus {
        self.didStart = true
        return await withCheckedContinuation { continuation in
            self.continuation = continuation
        }
    }

    func hasStarted() -> Bool {
        self.didStart
    }

    func resume(returning status: NotificationAuthorizationStatus) {
        self.continuation?.resume(returning: status)
        self.continuation = nil
    }
}

private actor WatchSnapshotSendGate {
    private var didStart = false
    private var resumePending = false
    private var continuation: CheckedContinuation<Void, Never>?

    func wait() async {
        self.didStart = true
        if self.resumePending {
            self.resumePending = false
            return
        }
        await withCheckedContinuation { continuation in
            self.continuation = continuation
        }
    }

    func hasStarted() -> Bool {
        self.didStart
    }

    func resume() {
        guard let continuation else {
            self.resumePending = true
            return
        }
        continuation.resume()
        self.continuation = nil
    }
}

private actor ExecApprovalResolutionGate {
    private var calls = 0
    private var continuation: CheckedContinuation<Void, Never>?

    func waitForFirstCall() async -> String {
        self.calls += 1
        guard self.calls == 1 else { return "unexpected duplicate approval write" }
        await withCheckedContinuation { continuation in
            self.continuation = continuation
        }
        return "simulated approval write failure"
    }

    func callCount() -> Int {
        self.calls
    }

    func hasStarted() -> Bool {
        self.calls > 0
    }

    func resume() {
        self.continuation?.resume()
        self.continuation = nil
    }
}

private actor ExecApprovalConcurrentWriteProbe {
    private var calls: [String] = []
    private var activeWrites = 0
    private var maximumActiveWrites = 0
    private var firstContinuation: CheckedContinuation<Void, Never>?

    func resolve(decision: String) async -> String {
        self.calls.append(decision)
        self.activeWrites += 1
        self.maximumActiveWrites = max(self.maximumActiveWrites, self.activeWrites)
        if self.calls.count == 1 {
            await withCheckedContinuation { continuation in
                self.firstContinuation = continuation
            }
        }
        self.activeWrites -= 1
        return "simulated approval write failure"
    }

    func snapshot() -> (calls: [String], maximumActiveWrites: Int) {
        (calls: self.calls, maximumActiveWrites: self.maximumActiveWrites)
    }

    func releaseFirst() {
        self.firstContinuation?.resume()
        self.firstContinuation = nil
    }
}

private func overrideNotificationServingPreference(_ enabled: Bool) -> () -> Void {
    let defaults = UserDefaults.standard
    let previous = defaults.object(forKey: NotificationServingPreference.storageKey)
    defaults.set(enabled, forKey: NotificationServingPreference.storageKey)
    return {
        if let previous {
            defaults.set(previous, forKey: NotificationServingPreference.storageKey)
        } else {
            defaults.removeObject(forKey: NotificationServingPreference.storageKey)
        }
    }
}

@MainActor
private final class BatteryMonitoringDevice: UIDevice {
    private var monitoringEnabled: Bool
    private(set) var monitoringStatesDuringBatteryReads: [Bool] = []

    init(monitoringEnabled: Bool) {
        self.monitoringEnabled = monitoringEnabled
        super.init()
    }

    override var isBatteryMonitoringEnabled: Bool {
        get { self.monitoringEnabled }
        set { self.monitoringEnabled = newValue }
    }

    override var batteryLevel: Float {
        self.monitoringStatesDuringBatteryReads.append(self.monitoringEnabled)
        return 0.5
    }

    override var batteryState: UIDevice.BatteryState {
        self.monitoringStatesDuringBatteryReads.append(self.monitoringEnabled)
        return .charging
    }
}

@MainActor
private final class TimingOutDeviceStatusService: DeviceStatusServicing {
    func status() async throws -> OpenClawDeviceStatusPayload {
        throw URLError(.timedOut)
    }

    func info() -> OpenClawDeviceInfoPayload {
        DeviceStatusService().info()
    }
}

@Suite(.serialized, .testWaitLimit) struct NodeAppModelInvokeTests {
    @Test @MainActor func `chat owner tracks saved gateway while offline`() async throws {
        let registry = await GatewayRegistryTestIsolation()
        defer { registry.restore() }
        let model = NodeAppModel(restoringSavedGatewayRoute: true)
        defer { model.voiceWake.stop() }
        let unpairedOwner = model.chatViewModelOwnerID
        #expect(model.chatTranscriptCacheGatewayID == nil)

        let changed = Mutex(false)
        withObservationTracking {
            _ = model.chatViewModelOwnerID
        } onChange: {
            changed.withLock { $0 = true }
        }

        let first = "audit-\u{E9}"
        let second = "audit-e\u{301}"
        for stableID in [first, second] {
            try #require(GatewaySettingsStore.upsertGatewayRegistryEntry(.init(
                stableID: stableID, kind: .manual, name: "Offline Gateway", host: "localhost", port: 443,
                useTLS: true, contextPath: nil, lastConnectedAtMs: nil), activate: false))
        }
        #expect(!changed.withLock { $0 })
        try #require(GatewaySettingsStore.setActiveGateway(stableID: first))
        #expect(changed.withLock { $0 })
        #expect(GatewayStableIdentifier.matches(model.chatTranscriptCacheGatewayID, first))
        let firstOwner = model.chatViewModelOwnerID
        #expect(firstOwner != unpairedOwner)

        try #require(GatewaySettingsStore.setActiveGateway(stableID: second))
        #expect(GatewayStableIdentifier.matches(model.chatTranscriptCacheGatewayID, second))
        #expect(model.chatViewModelOwnerID != firstOwner)
        try #require(GatewaySettingsStore.removeGatewayRegistryEntry(stableID: second))
        #expect(model.chatTranscriptCacheGatewayID == nil)
        #expect(model.chatViewModelOwnerID == unpairedOwner)
        #expect(!model.isOperatorGatewayConnected)
    }

    @Test @MainActor func `cold launch opens the last agent main chat before and after offline restore`() async throws {
        let registry = await GatewayRegistryTestIsolation()
        defer { registry.restore() }
        let stableID = "scroll-launch-\(UUID().uuidString)"
        let sessionKey = "agent:research:dashboard:last-used"
        defer {
            GatewaySettingsStore.saveGatewayFocusedChatSessionKey(stableID: stableID, sessionKey: nil)
            GatewaySettingsStore.saveGatewaySelectedAgentId(stableID: stableID, agentId: nil)
        }
        try #require(GatewaySettingsStore.upsertGatewayRegistryEntry(.init(
            stableID: stableID, kind: .manual, name: "Launch test", host: "localhost", port: 443,
            useTLS: true, contextPath: nil, lastConnectedAtMs: nil), activate: true))
        GatewaySettingsStore.saveGatewayFocusedChatSessionKey(stableID: stableID, sessionKey: sessionKey)
        GatewaySettingsStore.saveGatewaySelectedAgentId(stableID: stableID, agentId: "research")
        let model = NodeAppModel(restoringSavedGatewayRoute: true)
        defer { model.voiceWake.stop() }
        #expect(model.chatSessionKey == "agent:research:main")
        #expect(model.newChatRequestID == 0)
        #expect(model.connectedGatewayID == stableID)
        #expect(model.selectedAgentId == "research")
        let cache = try #require(await model.prepareChatOfflineStore())
        let identity = try #require(OpenClawChatSessionRoutingIdentity(
            scope: "per-sender", mainSessionKey: "home", defaultAgentID: "main"))
        await cache.storeSessionRoutingIdentity(identity)
        await model.restoreChatSessionRoutingIdentityIfNeeded()
        #expect(model.chatSessionKey == "agent:research:home")
        #expect(!model.isOperatorGatewayConnected)
        await model.purgeChatTranscriptCache(gatewayID: stableID)
    }

    @Test @MainActor func `agent switch forgets the previous agent's saved chat`() {
        let registry = GatewaySettingsStore.loadGatewayRegistry()
        let stableID = "agent-switch-\(UUID().uuidString)"
        let agentAChat = "agent:alpha:dashboard:last-used"
        defer {
            _ = GatewaySettingsStore.saveGatewayRegistry(registry)
            GatewaySettingsStore.saveGatewayFocusedChatSessionKey(stableID: stableID, sessionKey: nil)
            GatewaySettingsStore.saveGatewaySelectedAgentId(stableID: stableID, agentId: nil)
        }
        #expect(GatewaySettingsStore.upsertGatewayRegistryEntry(.init(
            stableID: stableID, kind: .manual, name: "Agent switch test", host: "localhost", port: 443,
            useTLS: true, contextPath: nil, lastConnectedAtMs: nil), activate: true))
        GatewaySettingsStore.saveGatewaySelectedAgentId(stableID: stableID, agentId: "alpha")
        let model = NodeAppModel(restoringSavedGatewayRoute: true)
        defer { model.voiceWake.stop() }
        model.focusChatSession(agentAChat)
        #expect(GatewaySettingsStore.loadGatewayFocusedChatSessionKey(stableID: stableID) == agentAChat)
        model.setSelectedAgentId("beta")
        #expect(GatewaySettingsStore.loadGatewayFocusedChatSessionKey(stableID: stableID) == nil)
        let relaunched = NodeAppModel(restoringSavedGatewayRoute: true)
        defer { relaunched.voiceWake.stop() }
        #expect(relaunched.selectedAgentId == "beta")
        #expect(relaunched.chatSessionKey != agentAChat)
    }

    @Test @MainActor func `roster removal of the selected agent forgets its saved chat`() {
        let registry = GatewaySettingsStore.loadGatewayRegistry()
        let stableID = "agent-roster-\(UUID().uuidString)"
        let alphaChat = "agent:alpha:dashboard:last-used"
        defer {
            _ = GatewaySettingsStore.saveGatewayRegistry(registry)
            GatewaySettingsStore.saveGatewayFocusedChatSessionKey(stableID: stableID, sessionKey: nil)
            GatewaySettingsStore.saveGatewaySelectedAgentId(stableID: stableID, agentId: nil)
        }
        #expect(GatewaySettingsStore.upsertGatewayRegistryEntry(.init(
            stableID: stableID, kind: .manual, name: "Agent roster test", host: "localhost", port: 443,
            useTLS: true, contextPath: nil, lastConnectedAtMs: nil), activate: true))
        GatewaySettingsStore.saveGatewaySelectedAgentId(stableID: stableID, agentId: "alpha")
        let model = NodeAppModel(restoringSavedGatewayRoute: true)
        defer { model.voiceWake.stop() }
        model.focusChatSession(alphaChat)
        #expect(model.chatSessionKey == alphaChat)
        model.retireSelectedAgentIfRemoved(from: [AgentSummary(
            id: "beta", name: "Beta", identity: nil, workspace: nil, workspacegit: nil,
            model: nil, agentruntime: nil)])
        #expect(model.selectedAgentId == nil)
        #expect(model.chatSessionKey != alphaChat)
        #expect(GatewaySettingsStore.loadGatewayFocusedChatSessionKey(stableID: stableID) == nil)
        let relaunched = NodeAppModel(restoringSavedGatewayRoute: true)
        defer { relaunched.voiceWake.stop() }
        #expect(relaunched.selectedAgentId == nil)
        #expect(relaunched.chatSessionKey != alphaChat)
    }

    @Test(arguments: [false, true]) @MainActor
    func `chat preserves a typed draft on initial agent resolution only for the same account`(
        changesAccount: Bool) throws
    {
        let appModel = NodeAppModel()
        appModel.enterScreenshotFixtureMode()
        appModel.gatewayDefaultAgentId = nil
        let url = try #require(URL(string: "wss://draft.example.test"))
        let (first, second) = try makeGatewayPair(
            firstURL: url, firstStableID: "draft-fixture", firstToken: "synthetic-first",
            secondURL: url, secondStableID: "draft-fixture", secondToken: "synthetic-second")
        appModel.activeGatewayConnectConfig = first
        let owner = appModel.chatPresentation
        owner.sync(appModel: appModel)
        let original = try #require(owner.viewModel)
        defer { owner.viewModel?.detachTransport() }
        let gatewayOwner = appModel.chatViewModelOwnerID
        let sessionKey = appModel.chatSessionKey
        #expect(appModel.chatDeliveryAgentId == nil)
        original.input = "Keep this draft while the default agent resolves"

        appModel.gatewayDefaultAgentId = "main"
        if changesAccount { appModel.activeGatewayConnectConfig = second }
        #expect(appModel.chatViewModelOwnerID == gatewayOwner)
        #expect(appModel.chatSessionKey == sessionKey)
        owner.sync(appModel: appModel)

        let current = try #require(owner.viewModel)
        #expect(appModel.chatDeliveryAgentId == "main")
        #expect(current.input == (changesAccount ? "" : "Keep this draft while the default agent resolves"))
    }

    @Test(arguments: [false, true]) @MainActor
    func `chat account replacement retires pinned questions and preserves attachment cleanup`(
        restoresOriginalAccount: Bool) throws
    {
        let appModel = NodeAppModel()
        appModel.enterScreenshotFixtureMode()
        let url = try #require(URL(string: "wss://attention.example.test"))
        let (first, second) = try makeGatewayPair(
            firstURL: url, firstStableID: "attention-fixture", firstToken: "synthetic-first",
            secondURL: url, secondStableID: "attention-fixture", secondToken: "synthetic-second")
        appModel.activeGatewayConnectConfig = first
        let owner = appModel.chatPresentation
        owner.sync(appModel: appModel)
        let original = try #require(owner.viewModel)
        defer { owner.viewModel?.detachTransport() }
        let attachment = OpenClawPendingAttachment(
            url: nil, data: Data("fixture".utf8), fileName: "fixture.txt", mimeType: "text/plain", preview: nil)
        original.attachments = [attachment]
        original.input = "Keep this draft with its attachment"
        original.upsertQuestion(QuestionRecord(
            id: "old-account-question",
            questions: [Question(
                questionid: "choice", header: "Choice", question: "Choose the deployment target",
                options: [QuestionOption(label: "Staging")])],
            createdatms: 1, expiresatms: Int.max, status: .pending))
        appModel.activeGatewayConnectConfig = second
        owner.sync(appModel: appModel)
        #expect(owner.viewModel === original)
        #expect(original.isQuestionAuthorityRetired)
        #expect(original.questionCards.isEmpty)
        #expect(original.attachments.map(\.id) == [attachment.id])
        #expect(original.input == "Keep this draft with its attachment")
        if restoresOriginalAccount {
            appModel.activeGatewayConnectConfig = first
            owner.sync(appModel: appModel)
            #expect(owner.viewModel === original)
            #expect(original.questionCards.isEmpty)
            #expect(original.attachments.map(\.id) == [attachment.id])
        }
        original.removeAttachment(attachment.id)
        owner.sync(appModel: appModel)
        let replacement = try #require(owner.viewModel)
        #expect(replacement !== original)
        #expect(owner.isCurrent(appModel: appModel))
        replacement.upsertQuestion(QuestionRecord(
            id: "current-account-question",
            questions: [Question(
                questionid: "choice", header: "Choice", question: "Choose the current deployment target",
                options: [QuestionOption(label: "Staging")])],
            createdatms: 2, expiresatms: Int.max, status: .pending))
        #expect(replacement.questionCards.map(\.id) == ["current-account-question"])
    }

    @Test @MainActor func `throttled silent push reports no data while background refresh remains successful`() async {
        let lastSuccessKey = "gateway.backgroundAlive.lastSuccessAtMs"
        let previousSuccess = UserDefaults.standard.object(forKey: lastSuccessKey)
        defer {
            if let previousSuccess {
                UserDefaults.standard.set(previousSuccess, forKey: lastSuccessKey)
            } else {
                UserDefaults.standard.removeObject(forKey: lastSuccessKey)
            }
        }
        UserDefaults.standard.set(Date().timeIntervalSince1970 * 1000, forKey: lastSuccessKey)

        let appModel = NodeAppModel()
        appModel.isBackgrounded = true
        appModel.apply(.connected(GatewaySessionInfo()), to: .node, route: nil)
        let delegate = OpenClawAppDelegate()
        delegate.appModel = appModel

        let result = await withCheckedContinuation { continuation in
            delegate.application(
                UIApplication.shared,
                didReceiveRemoteNotification: ["aps": ["content-available": 1]],
                fetchCompletionHandler: { continuation.resume(returning: $0) })
        }

        #expect(result == .noData)
        #expect(await appModel.handleBackgroundRefreshWake())

        let expiredRefresh = Task { @MainActor in
            await appModel.handleBackgroundRefreshWake()
        }
        expiredRefresh.cancel()
        #expect(await expiredRefresh.value == false)
    }

    @Test @MainActor func `expired background refresh settles unsuccessful exactly once`() {
        let wakeTask = Task { true }
        var completions: [Bool] = []
        let attempt = BackgroundWakeRefreshAttempt(wakeTask: wakeTask) {
            completions.append($0)
        }

        attempt.expire()
        attempt.complete(success: true)
        attempt.expire()

        #expect(completions == [false])
        #expect(wakeTask.isCancelled)
    }

    @Test @MainActor func `completed background refresh ignores later expiration`() {
        let wakeTask = Task { true }
        var completions: [Bool] = []
        let attempt = BackgroundWakeRefreshAttempt(wakeTask: wakeTask) {
            completions.append($0)
        }

        attempt.complete(success: true)
        attempt.expire()

        #expect(completions == [true])
        #expect(!wakeTask.isCancelled)
    }

    @Test @MainActor func `replaced background refresh settles before its successor`() {
        let replacedTask = Task { true }
        let replacementTask = Task { true }
        var completions: [Bool] = []
        let replaced = BackgroundWakeRefreshAttempt(wakeTask: replacedTask) {
            completions.append($0)
        }
        let replacement = BackgroundWakeRefreshAttempt(wakeTask: replacementTask) {
            completions.append($0)
        }

        replaced.expire()
        replacement.complete(success: true)
        replaced.complete(success: true)

        #expect(completions == [false, true])
        #expect(replacedTask.isCancelled)
        #expect(!replacementTask.isCancelled)
    }

    @Test func `network status timeout never invents offline network facts`() async {
        await #expect(throws: URLError(.timedOut)) {
            try await NetworkStatusService().currentStatus(timeoutMs: 0)
        }
    }

    @Test @MainActor func `device status reports unavailable when its network observation times out`() async {
        let appModel = NodeAppModel(deviceStatusService: TimingOutDeviceStatusService())
        let request = BridgeInvokeRequest(
            id: "device-status-network-timeout",
            command: OpenClawDeviceCommand.status.rawValue,
            paramsJSON: "{}")

        let response = await appModel.handleInvoke(request)

        #expect(response.ok == false)
        #expect(response.error?.code == .unavailable)
    }

    @Test @MainActor func `device status battery snapshot preserves monitoring ownership`() {
        for initial in [false, true] {
            let device = BatteryMonitoringDevice(monitoringEnabled: initial)

            let payload = DeviceStatusService.batteryStatus(device: device)

            #expect(payload.level == 0.5)
            #expect(payload.state == .charging)
            #expect(!device.monitoringStatesDuringBatteryReads.isEmpty)
            #expect(!device.monitoringStatesDuringBatteryReads.contains(false))
            #expect(device.isBatteryMonitoringEnabled == initial)
        }
    }

    @Test @MainActor func `health summary routes a fixed period to the health service`() async throws {
        let service = MockHealthSummaryService()
        let appModel = NodeAppModel(healthSummaryService: service)
        let request = BridgeInvokeRequest(
            id: "health-1",
            command: OpenClawHealthCommand.summary.rawValue,
            paramsJSON: #"{"period":"today"}"#)

        let response = await appModel.handleInvoke(request)
        let payload = try decodeTalkPayload(OpenClawHealthSummaryPayload.self, from: response)

        #expect(response.ok)
        #expect(payload.period == .today)
        #expect(payload.stepCount == 42000)
        #expect(await service.periods == [.today])
    }

    @Test @MainActor func `health summary rejects arbitrary periods before querying`() async {
        let service = MockHealthSummaryService()
        let appModel = NodeAppModel(healthSummaryService: service)
        let request = BridgeInvokeRequest(
            id: "health-invalid",
            command: OpenClawHealthCommand.summary.rawValue,
            paramsJSON: #"{"period":"90d"}"#)

        let response = await appModel.handleInvoke(request)

        #expect(response.ok == false)
        #expect(response.error?.code == .invalidRequest)
        #expect(await service.periods.isEmpty)
    }

    @Test @MainActor func `chat session key defaults to main base`() {
        let appModel = NodeAppModel()
        #expect(appModel.chatSessionKey == "main")
        #expect(appModel.chatDeliveryAgentId == nil)
    }

    @Test @MainActor func `chat delivery owner and refresh identity follow gateway ownership`() {
        let appModel = NodeAppModel()
        let ownerlessIdentity = appModel.chatViewModelIdentityID
        #expect(appModel.chatDeliveryAgentId == nil)

        appModel.gatewayDefaultAgentId = " Agent-A "
        let defaultIdentity = appModel.chatViewModelIdentityID
        #expect(appModel.chatDeliveryAgentId == "agent-a")
        #expect(defaultIdentity != ownerlessIdentity)

        appModel.setSelectedAgentId(" Agent-B ")
        let selectedIdentity = appModel.chatViewModelIdentityID
        #expect(appModel.chatDeliveryAgentId == "agent-b")
        #expect(selectedIdentity != defaultIdentity)

        appModel.openChat(sessionKey: "agent:Agent-C:incident")
        #expect(appModel.chatDeliveryAgentId == "agent-c")
        #expect(appModel.chatViewModelIdentityID != selectedIdentity)
    }

    @Test @MainActor func `a fresh launch starts with Talk off and never starts it`() async {
        await withUserDefaults(["talk.enabled": true]) {
            // A previous run left Talk on. Starting is the path that asks for the microphone.
            let talkMode = TalkModeManager(allowSimulatorCapture: true)
            var startAttempts = 0
            talkMode._test_setStartEntryHandler { startAttempts += 1 }
            defer { talkMode._test_setStartEntryHandler(nil) }
            let appModel = NodeAppModel(talkMode: talkMode)
            // The connection becoming ready used to resume a restored Talk.
            appModel.talkMode.updateGatewayConnected(true)
            await Task.yield()

            #expect(!appModel.talkMode.isEnabled)
            #expect(startAttempts == 0)
            #expect(UserDefaults.standard.object(forKey: "talk.enabled") == nil)
        }
    }

    @Test @MainActor func `chat session key uses agent scoped key for non default agent`() {
        let appModel = NodeAppModel()
        appModel.gatewayDefaultAgentId = "main"
        appModel.setSelectedAgentId("agent-123")
        #expect(appModel.chatSessionKey == SessionKey.makeAgentSessionKey(agentId: "agent-123", baseKey: "main"))
        #expect(appModel.mainSessionKey == "agent:agent-123:main")
    }

    @Test @MainActor func `session key extracts canonical agent ID`() {
        #expect(OpenClawChatSessionKey.agentID(from: "agent:rust-claw:mattermost:channel:w6g") == "rust-claw")
        #expect(OpenClawChatSessionKey.agentID(from: " agent:main:main ") == "main")
        #expect(OpenClawChatSessionKey.agentID(from: "main") == nil)
        #expect(OpenClawChatSessionKey.agentID(from: "agent::main") == nil)
        #expect(OpenClawChatSessionKey.agentID(from: nil) == nil)
    }

    @Test @MainActor func `chat agent name uses focused canonical session agent`() {
        let appModel = NodeAppModel()
        appModel.gatewayDefaultAgentId = "main"
        appModel.gatewayAgents = [
            AgentSummary(
                id: "main",
                name: "Joshtimus Prime",
                identity: nil,
                workspace: nil,
                workspacegit: nil,
                model: nil,
                agentruntime: nil),
            AgentSummary(
                id: "rust-claw",
                name: "Rust Claw",
                identity: nil,
                workspace: nil,
                workspacegit: nil,
                model: nil,
                agentruntime: nil),
        ]
        appModel.setSelectedAgentId("main")

        appModel.openChat(sessionKey: "agent:rust-claw:mattermost:channel:w6gjp6iz3fyp3fo15q4fwfpnno")

        #expect(appModel.selectedAgentId == "main")
        #expect(appModel.activeAgentName == "Joshtimus Prime")
        #expect(appModel.chatAgentId == "rust-claw")
        #expect(appModel.chatAgentName == "Rust Claw")
    }

    @Test @MainActor func `chat agent name falls back to selected agent for unscoped session`() {
        let appModel = NodeAppModel()
        appModel.gatewayDefaultAgentId = "main"
        appModel.gatewayAgents = [
            AgentSummary(
                id: "rust-claw",
                name: "Rust Claw",
                identity: nil,
                workspace: nil,
                workspacegit: nil,
                model: nil,
                agentruntime: nil),
        ]
        appModel.setSelectedAgentId("rust-claw")

        appModel.openChat(sessionKey: "incident-42")

        #expect(appModel.chatAgentId == "rust-claw")
        #expect(appModel.chatAgentName == "Rust Claw")
    }

    @Test @MainActor func `selecting agent clears explicit chat focus`() {
        let appModel = NodeAppModel()
        appModel.gatewayDefaultAgentId = "main"
        let rustSessionKey = SessionKey.makeAgentSessionKey(agentId: "rust-claw", baseKey: "main")

        appModel.setSelectedAgentId("rust-claw")
        #expect(appModel.chatSessionKey == rustSessionKey)
        appModel.focusChatSession(rustSessionKey)

        appModel.setSelectedAgentId("main")
        #expect(appModel.mainSessionKey == "main")
        #expect(appModel.chatSessionKey == "main")
    }

    @Test @MainActor func `same selected agent keeps explicit chat focus`() {
        let appModel = NodeAppModel()
        appModel.gatewayDefaultAgentId = "main"
        appModel.setSelectedAgentId("main")
        appModel.openChat(sessionKey: "incident-42")

        appModel.setSelectedAgentId("main")
        #expect(appModel.mainSessionKey == "main")
        #expect(appModel.chatSessionKey == "incident-42")
    }

    @Test @MainActor func `main session key ignores explicit chat focus`() {
        let appModel = NodeAppModel()
        appModel.gatewayDefaultAgentId = "main"
        appModel.setSelectedAgentId("rust-claw")
        appModel.openChat(sessionKey: "incident-42")

        #expect(appModel.mainSessionKey == SessionKey.makeAgentSessionKey(
            agentId: "rust-claw",
            baseKey: "main"))
        #expect(appModel.chatSessionKey == "incident-42")
    }

    @Test @MainActor func `opening a chat from its list row keeps the row for the header`() {
        let appModel = NodeAppModel()
        var row = OpenClawChatSessionEntry(key: "agent:main:release-notes")
        row.label = "Release notes"

        appModel.openChat(sessionKey: row.key, preview: row)
        #expect(appModel.chatSessionPreview(for: "agent:main:release-notes")?.label == "Release notes")
        #expect(appModel.chatSessionPreview(for: "agent:main:pricing") == nil)

        appModel.openChat(sessionKey: "agent:main:pricing")
        #expect(appModel.chatSessionPreview(for: "agent:main:release-notes") == nil)
    }

    @Test @MainActor func `a message opened from search reaches its chat once and is dropped by the next chat`() async throws {
        let registryIsolation = await GatewayRegistryTestIsolation()
        defer { registryIsolation.restore() }
        let appModel = NodeAppModel()
        defer { appModel.chatPresentation.viewModel?.detachTransport() }
        appModel.openChat(sessionKey: "agent:main:garden", messageID: "m7")
        appModel.chatPresentation.sync(appModel: appModel)
        let chat = try #require(appModel.chatPresentation.viewModel)
        #expect(chat.openedMessage?.messageID == "m7")

        chat.openedMessage = nil
        appModel.chatPresentation.sync(appModel: appModel)
        #expect(chat.openedMessage == nil)

        appModel.openChat(sessionKey: "agent:main:garden", messageID: "m7")
        appModel.openChat(sessionKey: "agent:main:pricing")
        appModel.chatPresentation.sync(appModel: appModel)
        #expect(appModel.chatPresentation.viewModel?.openedMessageID == nil)
    }

    @Test @MainActor func `opening nil chat session clears explicit chat focus`() {
        let appModel = NodeAppModel()
        appModel.gatewayDefaultAgentId = "main"
        appModel.setSelectedAgentId("rust-claw")
        appModel.openChat(sessionKey: "incident-42")

        appModel.openChat(sessionKey: nil)

        #expect(appModel.chatSessionKey == SessionKey.makeAgentSessionKey(
            agentId: "rust-claw",
            baseKey: "main"))

        appModel.setSelectedAgentId("main")
        #expect(appModel.chatSessionKey == "main")
    }

    @Test @MainActor func `exec approval prompt presentation tracks latest notification tap`() throws {
        let appModel = NodeAppModel()
        configureMockApprovalRoute(appModel)
        try appModel._test_presentExecApprovalPrompt(
            #require(
                NodeAppModel._test_makeExecApprovalPrompt(
                    id: "approval-1",
                    commandText: "echo first",
                    expiresAtMs: 1)))

        let firstPrompt = try #require(appModel.pendingExecApprovalPrompt)
        #expect(firstPrompt.id == "approval-1")
        #expect(firstPrompt.commandText == "echo first")
        #expect(firstPrompt.allowsAllowAlways == false)

        try appModel._test_presentExecApprovalPrompt(
            #require(
                NodeAppModel._test_makeExecApprovalPrompt(
                    id: "approval-2",
                    commandText: "echo second",
                    allowedDecisions: ["allow-once", "allow-always", "deny"],
                    nodeId: "node-2",
                    agentId: nil,
                    expiresAtMs: 2)))

        let secondPrompt = try #require(appModel.pendingExecApprovalPrompt)
        #expect(secondPrompt.id == "approval-2")
        #expect(secondPrompt.commandText == "echo second")
        #expect(secondPrompt.allowsAllowAlways)

        appModel.dismissPendingExecApprovalPrompt()
        #expect(appModel.pendingExecApprovalPrompt == nil)
    }

    @Test @MainActor func `explicit notification tap replaces visible approval after canonical fetch`() async throws {
        let fetchGate = WatchSnapshotSendGate()
        let appModel = makeNodeModelWithMockServices()
        configureMockApprovalRoute(appModel)
        try appModel._test_presentExecApprovalPrompt(#require(
            NodeAppModel._test_makeExecApprovalPrompt(
                id: "approval-visible-a",
                commandText: "echo visible-a",
                expiresAtMs: 4_000_000_000_000)))
        appModel._test_setUnifiedExecApprovalGetResponse(
            makePendingExecApprovalJSON("approval-tapped-b", commandText: "echo tapped-b"),
            beforeResponse: { await fetchGate.wait() })

        let fetching = Task { @MainActor in
            await appModel._test_presentExecApprovalNotificationPrompt(ApprovalNotificationPrompt(
                approvalId: "approval-tapped-b",
                gatewayDeviceId: nil))
        }
        let deadline = ContinuousClock().now.advanced(by: .seconds(2))
        while await !(fetchGate.hasStarted()), ContinuousClock().now < deadline {
            await Task.yield()
        }

        #expect(appModel.pendingExecApprovalPrompt?.id == "approval-visible-a")
        await fetchGate.resume()
        await fetching.value
        #expect(appModel.pendingExecApprovalPrompt?.id == "approval-tapped-b")
        #expect(appModel.pendingExecApprovalPrompt?.commandText == "echo tapped-b")
    }

    @Test @MainActor func `inactive session approvals cannot resolve unreviewed system requests`() async throws {
        NodeAppModel._test_resetPersistedWatchExecApprovalBridgeState()
        defer { NodeAppModel._test_resetPersistedWatchExecApprovalBridgeState() }
        let (watchService, appModel) = makeWatchModel(notificationCenter: MockBootstrapNotificationCenter())
        configureMockApprovalRoute(appModel)
        try appModel._test_setUnifiedExecApprovalGetResponses([
            ("exec-inactive", makePendingExecApprovalJSON("exec-inactive", commandText: "echo canonical")),
            ("plugin-inactive", makePendingApprovalJSON(
                id: "plugin-inactive",
                presentation: pluginApprovalPresentation(
                    title: "Review plugin action",
                    description: "Send the request."))),
            ("system-inactive", makePendingApprovalJSON(
                id: "system-inactive", presentation: systemAgentApprovalPresentation())),
        ], listResponses: [
            "exec.approval.list": makePendingApprovalListJSON(
                id: "exec-inactive", kind: .exec, sessionKey: "agent:worker:inactive", createdAtMs: 51),
            "plugin.approval.list": makePendingApprovalListJSON(
                id: "plugin-inactive", kind: .plugin, sessionKey: "agent:worker:plugin", createdAtMs: 52),
            "openclaw.approval.list": makePendingApprovalListJSON(
                id: "system-inactive", kind: .systemAgent, sessionKey: "agent:worker:system", createdAtMs: 53),
        ])

        await appModel.refreshPendingApprovalInbox()

        let requests = appModel.pendingApprovalAttentionRequests
        #expect(requests.count == 3)
        let exec = try #require(requests.first { $0.id == "exec-inactive" })
        #expect(exec.sessionKey == "agent:worker:inactive")
        #expect(exec.agentID == "worker")
        #expect(exec.createdAtMs == 51)
        #expect(exec.preview == "echo canonical")
        #expect(exec.expiresAtMs == 4_000_000_000_000)
        let system = try #require(appModel.pendingExecApprovalInboxItems.first { $0.prompt.id == "system-inactive" })
        #expect(system.prompt.kind == "system-agent")
        #expect(system.prompt.allowedDecisions == ["allow-once", "deny"])
        appModel.presentPendingExecApprovalFromInbox(system.id)
        await appModel.resolvePendingExecApprovalPrompt(decision: "deny")
        #expect(appModel.pendingExecApprovalPromptOutcome == nil)
        await Task.yield()
        #expect(watchService.lastSentExecApprovalPrompt == nil)
        let plugin = try #require(appModel.pendingExecApprovalInboxItems.first { $0.prompt.id == "plugin-inactive" })
        #expect(plugin.prompt.allowedDecisions == ["allow-once", "deny"])

        let persisted = try JSONDecoder().decode(
            NodeAppModel.ExecApprovalPrompt.self,
            from: JSONEncoder().encode(plugin.prompt))
        #expect(persisted.attentionSource == nil)
        #expect(persisted.createdAtMs == nil)
        let (_, restoredModel) = makeWatchModel(notificationCenter: MockBootstrapNotificationCenter())
        configureMockApprovalRoute(restoredModel)
        #expect(restoredModel.pendingApprovalAttentionRequests.isEmpty)

        appModel._test_setUnifiedExecApprovalGetResponse(makePendingExecApprovalJSON("exec-inactive"))
        await appModel.presentExecApprovalGatewayEventPrompt(approvalId: "exec-inactive")
        #expect(appModel.pendingApprovalAttentionRequests.first { $0.id == "exec-inactive" }?.createdAtMs == 51)
    }

    @Test(arguments: [([String](), false), (["operator.approvals"], true), (["operator.admin"], true)])
    @MainActor func `approval inbox asks for lists only when the connection may review approvals`(
        _ grantedScopes: [String],
        expectsLists: Bool) async throws
    {
        NodeAppModel._test_resetPersistedWatchExecApprovalBridgeState()
        defer { NodeAppModel._test_resetPersistedWatchExecApprovalBridgeState() }
        let (_, appModel) = makeWatchModel(notificationCenter: MockBootstrapNotificationCenter())
        configureMockApprovalRoute(appModel)
        let methods = WatchApprovalReadbackProbe()
        let socket = GatewayTestWebSocketTask(sendHook: { socket, message, sendIndex in
            guard sendIndex > 0,
                  let id = GatewayWebSocketTestSupport.requestID(from: message),
                  let method = GatewayWebSocketTestSupport.requestMethod(from: message)
            else { return }
            await methods.record(method)
            socket.emitReceiveSuccess(.data(Data(#"{"type":"res","id":"\#(id)","ok":true,"payload":[]}"#.utf8)))
        }, receiveHook: { socket, index in
            if index == 0 { return .data(GatewayWebSocketTestSupport.connectChallengeData()) }
            return .data(GatewayWebSocketTestSupport.connectOkData(
                id: socket.snapshotConnectRequestID() ?? "connect",
                scopes: ["operator.read", "operator.write"] + grantedScopes))
        })
        var options = GatewayWebSocketTestSupport.identityFreeOperatorConnectOptions
        options.allowStoredDeviceAuth = false
        options.deviceAuthGatewayID = "test-gateway"
        try await appModel.operatorSession.connect(
            url: #require(URL(string: "ws://approval-scope-test.invalid")),
            credentials: .init(),
            connectOptions: options,
            sessionBox: WebSocketSessionBox(session: GatewayTestWebSocketSession(taskFactory: { socket })),
            onConnected: {},
            onDisconnected: { _ in },
            onInvoke: { BridgeInvokeResponse(id: $0.id, ok: true) })
        appModel.apply(.connected(GatewaySessionInfo()), to: .operator, route: nil)

        await appModel.refreshPendingApprovalInbox()
        await appModel.operatorSession.disconnect()

        let listed = await methods.snapshot().filter { $0.hasSuffix(".approval.list") }
        #expect(listed == (expectsLists
                ? ["exec.approval.list", "plugin.approval.list", "openclaw.approval.list"]
                : []))
    }

    @Test @MainActor func `the session card resolves its own request rather than the selected inbox review`() async throws {
        NodeAppModel._test_resetPersistedWatchExecApprovalBridgeState()
        defer { NodeAppModel._test_resetPersistedWatchExecApprovalBridgeState() }
        let (_, model) = makeWatchModel(notificationCenter: MockBootstrapNotificationCenter())
        configureMockApprovalRoute(model)
        try model._test_setUnifiedExecApprovalGetResponses([
            ("request-a", makePendingExecApprovalJSON("request-a")),
            ("request-b", makePendingApprovalJSON(
                id: "request-b", presentation: pluginApprovalPresentation(
                    title: "Review a request",
                    description: "Test request."))),
        ], listResponses: [
            "exec.approval.list": makePendingApprovalListJSON(
                id: "request-a", kind: .exec, sessionKey: "agent:worker:room-a"),
            "plugin.approval.list": makePendingApprovalListJSON(
                id: "request-b", kind: .plugin, sessionKey: "agent:worker:room-b"),
        ])
        await model.refreshPendingApprovalInbox()
        let card = try #require(model.pendingApproval(forSession: "agent:worker:room-a", agentID: "worker"))
        let other = try #require(model.pendingApproval(forSession: "agent:worker:room-b", agentID: "worker"))
        model.presentPendingExecApprovalFromInbox(other.id)

        let writes = WatchApprovalReadbackProbe()
        model._test_setExecApprovalResolutionSuccessHandler { id, _, decision, _ in
            await writes.record(id + ":" + decision)
        }
        await model.resolveSessionApproval(card, decision: .deny)

        #expect(await writes.snapshot() == ["request-a:deny"])
        #expect(model.pendingApproval(forSession: "agent:worker:room-a", agentID: "worker") == nil)
        #expect(model.pendingApproval(forSession: "agent:worker:room-b", agentID: "worker")?.id == other.id)
    }

    @Test @MainActor func `a command opens its review and only the review offers always allow`() async throws {
        NodeAppModel._test_resetPersistedWatchExecApprovalBridgeState()
        defer { NodeAppModel._test_resetPersistedWatchExecApprovalBridgeState() }
        let (_, model) = makeWatchModel(notificationCenter: MockBootstrapNotificationCenter())
        configureMockApprovalRoute(model)
        try model._test_setUnifiedExecApprovalGetResponses([
            ("request-a", makePendingExecApprovalJSON("request-a")),
        ], listResponses: [
            "exec.approval.list": makePendingApprovalListJSON(
                id: "request-a", kind: .exec, sessionKey: "agent:worker:room-a"),
        ])
        await model.refreshPendingApprovalInbox()
        let card = try #require(model.pendingApproval(forSession: "agent:worker:room-a", agentID: "worker"))
        #expect(model.approvalReviewItem(for: card.prompt) == card)
        #expect(model.systemApprovalReviewItem(for: card.prompt) == nil)

        let prompt = try #require(NodeAppModel._test_makeExecApprovalPrompt(
            id: "approval-2",
            commandText: "echo second",
            allowedDecisions: ["allow-once", "allow-always", "deny"],
            expiresAtMs: 2))
        #expect(prompt.cardDecisions == [.deny, .allowOnce])
        #expect(prompt.reviewDecisions == [.deny, .allowAlways, .allowOnce])
    }

    @Test(arguments: ["allow-once", "deny", "account", "gateway", "other-reviewer", "expired"])
    @MainActor func `system approval only resolves the reviewed request`(_ scenario: String) async throws {
        NodeAppModel._test_resetPersistedWatchExecApprovalBridgeState()
        defer { NodeAppModel._test_resetPersistedWatchExecApprovalBridgeState() }
        let (_, model) = makeWatchModel(notificationCenter: MockBootstrapNotificationCenter())
        configureMockApprovalRoute(model)
        model.apply(.connected(GatewaySessionInfo(hasAdminScope: true, profileID: "first")), to: .operator, route: nil)
        let id = "system-request"
        let presentation = systemAgentApprovalPresentation()
        try model._test_setUnifiedExecApprovalGetResponses([
            (id, makePendingApprovalJSON(id: id, presentation: presentation)),
        ], listResponses: [
            "openclaw.approval.list": makePendingApprovalListJSON(
                id: id, kind: .systemAgent, sessionKey: "agent:main:main"),
        ])
        await model.refreshPendingApprovalInbox()
        let item = try #require(model.pendingExecApprovalInboxItems.first)
        #expect(model.systemApprovalReviewItem(for: item.prompt) == item)
        model.presentPendingExecApprovalFromInbox(item.id)
        let writes = WatchApprovalReadbackProbe()
        model._test_setExecApprovalResolutionSuccessHandler { id, kind, decision, _ in
            await writes.record([id, kind.rawValue, decision].joined(separator: ":"))
        }
        await model.resolveSessionApproval(item, decision: .allowAlways)
        #expect(await writes.snapshot().isEmpty)
        switch scenario {
        case "account":
            model.apply(
                .connected(GatewaySessionInfo(hasAdminScope: true, profileID: "second")),
                to: .operator,
                route: nil)
        case "gateway":
            configureMockApprovalRoute(model, stableID: "second-gateway")
        case "other-reviewer", "expired":
            let terminal: TerminalApprovalSnapshot = scenario == "expired"
                ? .expired(ExpiredApprovalSnapshot(
                    id: id,
                    urlpath: "/approve/" + id,
                    createdatms: 100,
                    expiresatms: 200,
                    presentation: presentation,
                    resolvedatms: 200,
                    status: "expired",
                    reason: .timeout))
                : .denied(DeniedApprovalSnapshot(
                    id: id,
                    urlpath: "/approve/" + id,
                    createdatms: 100,
                    expiresatms: 200,
                    presentation: presentation,
                    resolvedatms: 150,
                    status: "denied",
                    decision: "deny",
                    reason: .user))
            let result = ApprovalResolveResult(applied: false, approval: terminal)
            #expect(try await model._test_applyUnifiedExecApprovalResolveResult(
                encodedFixtureJSON(result), approvalID: id, attemptedDecision: .allowOnce))
            #expect(model.pendingExecApprovalPromptResolvedText == (scenario == "expired"
                    ? "This approval has expired." : "This approval was already denied."))
        default:
            let decision = try #require(ApprovalDecision(rawValue: scenario))
            await model.resolveSessionApproval(item, decision: decision)
            #expect(await writes.snapshot() == [id + ":system-agent:" + scenario])
            #expect(model
                .pendingExecApprovalPromptResolvedText ==
                (decision == .deny ? "Approval denied." : "Approval allowed once."))
            return
        }
        #expect(model.systemApprovalReviewItem(for: item.prompt) == nil)
        await model.resolveSessionApproval(item, decision: .allowOnce)
        #expect(await writes.snapshot().isEmpty)
    }

    @Test(arguments: ["terminal", "gateway", "operator"])
    @MainActor func `approval list cannot revive terminal or previous route attention`(
        _ transition: String) async throws
    {
        NodeAppModel._test_resetPersistedWatchExecApprovalBridgeState()
        defer { NodeAppModel._test_resetPersistedWatchExecApprovalBridgeState() }
        let (_, appModel) = makeWatchModel(notificationCenter: MockBootstrapNotificationCenter())
        let (firstConfig, secondConfig) = try makeGatewayPair(
            firstURL: #require(URL(string: "wss://test.invalid")),
            firstStableID: "test-gateway",
            secondURL: #require(URL(string: "wss://test.invalid")),
            secondStableID: transition == "operator" ? "test-gateway" : "other-gateway")
        appModel.activeGatewayConnectConfig = firstConfig
        appModel.connectedGatewayID = "test-gateway"
        let gate = WatchSnapshotSendGate()
        try appModel._test_setUnifiedExecApprovalGetResponses([
            ("late-list", makePendingExecApprovalJSON("late-list")),
        ], listResponses: [
            "exec.approval.list": makePendingApprovalListJSON(
                id: "late-list", kind: .exec, sessionKey: "agent:worker:inactive"),
        ], beforeListResponse: { method in
            if method == "exec.approval.list" { await gate.wait() }
        })
        let refresh = Task { @MainActor in await appModel.refreshPendingApprovalInbox() }
        let deadline = ContinuousClock().now + .seconds(2)
        while await !gate.hasStarted(), ContinuousClock().now < deadline {
            await Task.yield()
        }
        #expect(await gate.hasStarted())
        if transition == "terminal" {
            _ = await appModel._test_applyLegacyExecApprovalTerminal(approvalID: "late-list", decision: .deny)
        } else {
            appModel.activeGatewayConnectConfig = secondConfig
            appModel.connectedGatewayID = secondConfig.effectiveStableID
        }
        await gate.resume()
        await refresh.value
        #expect(appModel.pendingApprovalAttentionRequests.isEmpty)
        #expect(appModel.pendingExecApprovalInboxItems.isEmpty)
    }

    @Test @MainActor func `approval attention expires without another gateway event`() async throws {
        NodeAppModel._test_resetPersistedWatchExecApprovalBridgeState()
        defer { NodeAppModel._test_resetPersistedWatchExecApprovalBridgeState() }
        let (_, appModel) = makeWatchModel(notificationCenter: MockBootstrapNotificationCenter())
        configureMockApprovalRoute(appModel)
        let expiresAtMs = Int(Date().timeIntervalSince1970 * 1000) + 1000
        try appModel._test_setUnifiedExecApprovalGetResponses([
            ("expires", makePendingApprovalJSON(
                id: "expires", presentation: execApprovalPresentation(commandText: "echo expiry"),
                expiresAtMs: expiresAtMs)),
        ], listResponses: [
            "exec.approval.list": makePendingApprovalListJSON(
                id: "expires", kind: .exec, sessionKey: "agent:worker:inactive", expiresAtMs: Double(expiresAtMs)),
        ])
        await appModel.refreshPendingApprovalInbox()
        #expect(appModel.pendingApprovalAttentionRequests.count == 1)
        let retired = WatchApprovalReadbackProbe()
        withObservationTracking {
            _ = appModel.pendingExecApprovalInboxItems
        } onChange: {
            Task { await retired.record("expired") }
        }
        let deadline = ContinuousClock().now + .seconds(2)
        while await retired.snapshot().isEmpty, ContinuousClock().now < deadline {
            try await Task.sleep(for: .milliseconds(10))
        }
        #expect(await retired.snapshot() == ["expired"])
        #expect(appModel.pendingApprovalAttentionRequests.isEmpty)
        #expect(appModel.pendingExecApprovalInboxItems.isEmpty)
    }

    @Test(arguments: [ApprovalKind.exec, .plugin, .systemAgent])
    @MainActor func `requested approval events retain source session and advertised decisions`(
        _ kind: ApprovalKind) async throws
    {
        NodeAppModel._test_resetPersistedWatchExecApprovalBridgeState()
        defer { NodeAppModel._test_resetPersistedWatchExecApprovalBridgeState() }
        let (_, appModel) = makeWatchModel(notificationCenter: MockBootstrapNotificationCenter())
        configureMockApprovalRoute(appModel)
        let presentation: ApprovalPresentation = switch kind {
        case .exec: execApprovalPresentation(commandText: "echo event")
        case .plugin: pluginApprovalPresentation(title: "Review plugin action", description: "Send the request.")
        case .systemAgent: systemAgentApprovalPresentation()
        }
        appModel._test_setUnifiedExecApprovalGetResponse(makePendingApprovalJSON(
            id: "event-source", presentation: presentation))
        let event = kind == .systemAgent ? "openclaw.approval.requested" : "\(kind.rawValue).approval.requested"
        await appModel.handleOperatorGatewayServerEvent(EventFrame(
            type: "event",
            event: event,
            payload: AnyCodable([
                "id": "event-source",
                "approvalKind": kind.rawValue,
                "request": ["sessionKey": "agent:worker:inactive", "agentId": "worker"],
                "createdAtMs": 75,
                "expiresAtMs": 4_000_000_000_000,
            ]),
            seq: nil,
            stateversion: nil))
        let request = try #require(appModel.pendingApprovalAttentionRequests.first)
        #expect(request.id == "event-source")
        #expect(request.sessionKey == "agent:worker:inactive")
        #expect(request.agentID == "worker")
        #expect(request.createdAtMs == 75)
        let prompt = try #require(appModel.pendingExecApprovalInboxItems.first?.prompt)
        #expect(prompt.kind == kind.rawValue)
        #expect(prompt.allowedDecisions == ["allow-once", "deny"])
    }

    @Test @MainActor func `participant approvals carry their arguments verbatim with allow once`() throws {
        let prompt = try #require(
            try NodeAppModel._test_decodeUnifiedExecApprovalPrompt(
                #"""
                {
                  "approval": {
                    "id": "plugin:participant",
                    "status": "pending",
                    "urlPath": "/approve/plugin%3Aparticipant",
                    "createdAtMs": 100,
                    "expiresAtMs": 200,
                    "presentation": {
                      "kind": "plugin",
                      "title": "Allow Carol to use write?",
                      "description": "Carol is a participant in this session.",
                      "detail": "{\n  \"content\": \"a  b\"\n}",
                      "severity": "warning",
                      "pluginId": null,
                      "toolName": "write",
                      "agentId": "main",
                      "allowedDecisions": ["allow-once", "deny"]
                    }
                  },
                  "canDecide": true
                }
                """#,
                approvalID: "plugin:participant"))
        #expect(prompt.detailText == "{\n  \"content\": \"a  b\"\n}")
        #expect(prompt.allowedDecisions == ["allow-once", "deny"])
        #expect(prompt.cardDecisions == [.deny, .allowOnce])
    }

    @Test @MainActor func `unified approval get accepts matching exec and plugin presentations`() throws {
        let execJSON = #"""
        {
          "approval": {
            "id": "approval-unified",
            "status": "pending",
            "urlPath": "/approve/approval-unified",
            "createdAtMs": 100,
            "expiresAtMs": 200,
            "presentation": {
              "kind": "exec",
              "commandText": "echo unified",
              "commandPreview": "echo unified",
              "warningText": "  Review shell expansion  ",
              "host": "gateway",
              "nodeId": null,
              "agentId": "main",
              "allowedDecisions": ["allow-once", "deny"]
            }
          }
        }
        """#

        let decodedPrompt = try NodeAppModel._test_decodeUnifiedExecApprovalPrompt(
            execJSON,
            approvalID: "approval-unified")
        let prompt = try #require(decodedPrompt)
        #expect(prompt.kind == "exec")
        #expect(prompt.commandText == "echo unified")
        #expect(prompt.warningText == "Review shell expansion")
        #expect(prompt.allowedDecisions == ["allow-once", "deny"])
        #expect(prompt.gatewayStableID == "test-gateway")

        #expect(try NodeAppModel._test_decodeUnifiedExecApprovalPrompt(
            execJSON,
            approvalID: "different-approval") == nil)

        let composedID = "approval-\u{00E9}"
        let decomposedID = "approval-e\u{0301}"
        let composedJSON = execJSON.replacingOccurrences(
            of: "approval-unified",
            with: composedID)
        #expect(try NodeAppModel._test_decodeUnifiedExecApprovalPrompt(
            composedJSON,
            approvalID: composedID)?.id == composedID)
        #expect(try NodeAppModel._test_decodeUnifiedExecApprovalPrompt(
            composedJSON,
            approvalID: decomposedID) == nil)

        let pluginJSON = #"""
        {
          "approval": {
            "id": "approval-unified",
            "status": "pending",
            "urlPath": "/approve/approval-unified",
            "createdAtMs": 100,
            "expiresAtMs": 200,
            "presentation": {
              "kind": "plugin",
              "title": "Plugin approval",
              "description": "Review",
              "severity": "warning",
              "pluginId": "example",
              "toolName": "guarded",
              "agentId": "main",
              "allowedDecisions": ["allow-once", "deny"]
            }
          }
        }
        """#
        let decodedPluginPrompt = try NodeAppModel._test_decodeUnifiedExecApprovalPrompt(
            pluginJSON,
            approvalID: "approval-unified")
        let pluginPrompt = try #require(decodedPluginPrompt)
        #expect(pluginPrompt.kind == "plugin")
        #expect(pluginPrompt.commandText == "Plugin approval")
        #expect(pluginPrompt.descriptionText == "Review")
        #expect(pluginPrompt.pluginId == "example")
        #expect(pluginPrompt.toolName == "guarded")
        #expect(pluginPrompt.pluginSeverity == "warning")
        #expect(pluginPrompt.agentId == "main")
        #expect(pluginPrompt.allowedDecisions == ["allow-once", "deny"])
        #expect(pluginPrompt.allowsAllowOnce)
        #expect(!pluginPrompt.allowsAllowAlways)
        #expect(pluginPrompt.allowsDeny)

        let whitespaceDescriptionJSON = pluginJSON.replacingOccurrences(
            of: #""description": "Review""#,
            with: #""description": "   ""#)
        #expect(try NodeAppModel._test_decodeUnifiedExecApprovalPrompt(
            whitespaceDescriptionJSON,
            approvalID: "approval-unified") == nil)
    }

    @Test @MainActor func `plugin notification prompt resolves with plugin kind`() async throws {
        let pluginJSON = makePendingApprovalJSON(
            id: "approval-plugin",
            presentation: pluginApprovalPresentation(
                title: "Allow guarded plugin tool?",
                description: "The plugin wants to perform a guarded action."))
        let capture = ApprovalResolutionCapture()
        let (watchService, appModel) = makeWatchModel(
            notificationCenter: MockBootstrapNotificationCenter())
        configureMockApprovalRoute(appModel)
        appModel._test_setUnifiedExecApprovalGetResponse(pluginJSON)
        appModel._test_setExecApprovalResolutionSuccessHandler { _, kind, _, _ in
            await capture.record(kind: kind)
        }

        await appModel._test_presentExecApprovalNotificationPrompt(ApprovalNotificationPrompt(
            approvalId: "approval-plugin",
            gatewayDeviceId: nil,
            kind: .plugin))

        let prompt = try #require(appModel.pendingExecApprovalPrompt)
        #expect(prompt.kind == "plugin")
        #expect(prompt.commandText == "Allow guarded plugin tool?")
        #expect(prompt.descriptionText == "The plugin wants to perform a guarded action.")
        #expect(prompt.allowsAllowOnce)
        #expect(!prompt.allowsAllowAlways)
        #expect(prompt.allowsDeny)
        #expect(watchService.lastSentExecApprovalPrompt == nil)

        await appModel.resolvePendingExecApprovalPrompt(decision: "deny")

        #expect(await capture.recordedKind() == .plugin)
        #expect(appModel._test_pendingExecApprovalState().resolved == "Approval denied.")
        #expect(watchService.lastSentExecApprovalResolved == nil)
    }

    @Test @MainActor func `persisted plugin approval restores into phone inbox only`() throws {
        NodeAppModel._test_resetPersistedWatchExecApprovalBridgeState()
        defer { NodeAppModel._test_resetPersistedWatchExecApprovalBridgeState() }

        let firstWatchService = MockWatchMessagingService()
        let firstModel = NodeAppModel(watchMessagingService: firstWatchService)
        configureMockApprovalRoute(firstModel)
        try firstModel._test_presentExecApprovalPrompt(#require(
            NodeAppModel._test_makeExecApprovalPrompt(
                id: "approval-plugin-restored",
                kind: .plugin,
                commandText: "Allow guarded plugin tool?",
                allowedDecisions: ["allow-once", "deny"],
                descriptionText: "The plugin wants to perform a guarded action.",
                pluginId: "example",
                toolName: "guarded",
                pluginSeverity: "warning",
                expiresAtMs: 4_000_000_000_000)))
        #expect(firstWatchService.lastSentExecApprovalPrompt == nil)

        let restoredWatchService = MockWatchMessagingService()
        let restoredModel = NodeAppModel(watchMessagingService: restoredWatchService)
        configureMockApprovalRoute(restoredModel)

        #expect(restoredModel._test_pendingExecApprovalInboxItems().map(\.id) == [
            "approval-plugin-restored",
        ])
        restoredModel._test_presentPendingExecApprovalFromInbox(
            approvalID: "approval-plugin-restored",
            gatewayStableID: "test-gateway")
        #expect(restoredModel.pendingExecApprovalPrompt?.kind == "plugin")
        #expect(restoredWatchService.lastSentExecApprovalPrompt == nil)
    }

    @Test @MainActor func `exec approval prompt rejects malformed decision sets`() {
        for decisions in [
            ["allow-once"],
            ["allow-once", "allow-once", "deny"],
            ["accept", "deny"],
            [" allow-once ", "deny"],
            ["allow-once", "deny "],
        ] {
            #expect(NodeAppModel._test_makeExecApprovalPrompt(
                id: "approval-malformed",
                commandText: "echo guarded",
                allowedDecisions: decisions,
                expiresAtMs: 200) == nil)
        }
    }

    @Test @MainActor func `unified approval resolve reports and applies canonical late winner`() async throws {
        let paramsData = try JSONEncoder().encode(ApprovalResolveParams(
            id: "approval-race",
            kind: .exec,
            decision: .deny))
        let params = try #require(JSONSerialization.jsonObject(with: paramsData) as? [String: String])
        #expect(params == [
            "id": "approval-race",
            "kind": "exec",
            "decision": "deny",
        ])

        let responseJSON = #"""
        {
          "applied": false,
          "approval": {
            "id": "approval-race",
            "status": "allowed",
            "urlPath": "/approve/approval-race",
            "createdAtMs": 100,
            "expiresAtMs": 200,
            "resolvedAtMs": 150,
            "reason": "user",
            "decision": "allow-always",
            "presentation": {
              "kind": "exec",
              "commandText": "npm publish",
              "commandPreview": "npm publish",
              "warningText": "Publishes a package",
              "host": "gateway",
              "nodeId": null,
              "agentId": "main",
              "allowedDecisions": ["allow-once", "allow-always", "deny"]
            }
          }
        }
        """#

        let decodedResult = try NodeAppModel._test_decodeUnifiedExecApprovalResolution(
            responseJSON,
            approvalID: "approval-race")
        let result = try #require(decodedResult)
        #expect(!result.applied)
        #expect(result.status == "allowed")
        #expect(result.decision == "allow-always")
        #expect(result.text == "This approval was already set to Always Allow.")
        #expect(try NodeAppModel._test_isValidUnifiedExecApprovalResolveAck(
            responseJSON,
            approvalID: "approval-race",
            attemptedDecision: .deny))
        let mismatchedAppliedAck = try NodeAppModel._test_isValidUnifiedExecApprovalResolveAck(
            responseJSON.replacingOccurrences(of: #""applied": false"#, with: #""applied": true"#),
            approvalID: "approval-race",
            attemptedDecision: .deny)
        #expect(!mismatchedAppliedAck)
        #expect(try NodeAppModel._test_decodeUnifiedExecApprovalResolution(
            responseJSON,
            approvalID: "different-approval") == nil)
        for malformedResponse in [
            responseJSON.replacingOccurrences(
                of: #""urlPath": "/approve/approval-race""#,
                with: #""urlPath": """#),
            responseJSON.replacingOccurrences(
                of: #""createdAtMs": 100"#,
                with: #""createdAtMs": -1"#),
            responseJSON.replacingOccurrences(
                of: #""resolvedAtMs": 150"#,
                with: #""resolvedAtMs": -1"#),
            responseJSON.replacingOccurrences(
                of: #"["allow-once", "allow-always", "deny"]"#,
                with: #"["allow-once", "deny"]"#),
            responseJSON.replacingOccurrences(
                of: #"["allow-once", "allow-always", "deny"]"#,
                with: #"["allow-always", "allow-always", "deny"]"#),
        ] {
            #expect(try NodeAppModel._test_decodeUnifiedExecApprovalResolution(
                malformedResponse,
                approvalID: "approval-race") == nil)
        }

        let (watchService, appModel) = makeWatchModel(
            notificationCenter: MockBootstrapNotificationCenter())
        configureMockApprovalRoute(appModel)
        try appModel._test_presentExecApprovalPrompt(#require(
            NodeAppModel._test_makeExecApprovalPrompt(
                id: "approval-race",
                commandText: "npm publish",
                warningText: "Publishes a package",
                allowedDecisions: ["allow-once", "allow-always", "deny"],
                expiresAtMs: 200)))
        #expect(try await appModel._test_applyUnifiedExecApprovalResolveResult(
            responseJSON,
            approvalID: "approval-race",
            attemptedDecision: .deny))
        let canonicalReadback = try encodedFixtureJSON(JSONDecoder().decode(
            ApprovalGetResult.self, from: Data(responseJSON.utf8)))
        appModel._test_setUnifiedExecApprovalGetResponse(canonicalReadback)
        await appModel._test_handleExecApprovalResolvedForCurrentGateway(
            approvalId: "approval-race",
            recoveryPushGatewayDeviceID: nil)
        #expect(appModel.pendingExecApprovalPrompt?.id == "approval-race")
        #expect(appModel._test_pendingExecApprovalState().resolved ==
            "This approval was already set to Always Allow.")
        #expect(appModel._test_pendingExecApprovalState().tone == .success)
        #expect(appModel._test_pendingExecApprovalState().resolving == false)
        await appModel.resolvePendingExecApprovalPrompt(decision: "deny")
        #expect(appModel._test_pendingExecApprovalState().resolved ==
            "This approval was already set to Always Allow.")
        #expect(appModel._test_pendingExecApprovalState().resolving == false)
        #expect(watchService.lastSentExecApprovalResolved?.source == "another-reviewer")
        #expect(watchService.lastSentExecApprovalResolved?.outcome == .allowedAlways)
        #expect(watchService.lastSentExecApprovalResolved?.outcomeText ==
            "This approval was already set to Always Allow.")

        let (ownWinnerService, ownWinnerModel) = makeWatchModel(
            notificationCenter: MockBootstrapNotificationCenter())
        configureMockApprovalRoute(ownWinnerModel)
        try ownWinnerModel._test_presentExecApprovalPrompt(#require(
            NodeAppModel._test_makeExecApprovalPrompt(
                id: "approval-race",
                commandText: "npm publish",
                allowedDecisions: ["allow-once", "allow-always", "deny"],
                expiresAtMs: 200)))
        let ownWinnerResponse = responseJSON.replacingOccurrences(
            of: #""applied": false"#,
            with: #""applied": true"#)
        #expect(try await ownWinnerModel._test_applyUnifiedExecApprovalResolveResult(
            ownWinnerResponse,
            approvalID: "approval-race",
            attemptedDecision: .allowAlways))
        ownWinnerModel._test_setUnifiedExecApprovalGetResponse(canonicalReadback)
        await ownWinnerModel._test_handleExecApprovalResolvedForCurrentGateway(
            approvalId: "approval-race",
            recoveryPushGatewayDeviceID: nil)
        #expect(ownWinnerModel.pendingExecApprovalPrompt?.id == "approval-race")
        #expect(ownWinnerModel._test_pendingExecApprovalState().resolved ==
            "Approval set to Always Allow.")
        #expect(ownWinnerModel._test_pendingExecApprovalInboxItems().isEmpty)
        #expect(ownWinnerService.lastSentExecApprovalResolved?.source == "iphone")

        let pluginResponseJSON = makeDeniedPluginApprovalJSON("approval-race", applied: false)
        let decodedPluginResult = try NodeAppModel._test_decodeUnifiedExecApprovalResolution(
            pluginResponseJSON,
            approvalID: "approval-race")
        let pluginResult = try #require(decodedPluginResult)
        #expect(pluginResult.status == "denied")
        #expect(pluginResult.decision == "deny")
        #expect(pluginResult.text == "This approval was already denied.")
    }

    @Test @MainActor func `legacy approval resolve acknowledgment uses neutral gateway attribution`() async throws {
        let (watchService, appModel) = makeWatchModel(
            notificationCenter: MockBootstrapNotificationCenter())
        configureMockApprovalRoute(appModel)
        try appModel._test_presentExecApprovalPrompt(#require(
            NodeAppModel._test_makeExecApprovalPrompt(
                id: "approval-legacy-ack",
                commandText: "echo legacy",
                allowedDecisions: ["deny"],
                expiresAtMs: nil)))

        await appModel._test_applyLegacyExecApprovalTerminal(
            approvalID: "approval-legacy-ack",
            decision: .deny)

        #expect(appModel.pendingExecApprovalPrompt?.id == "approval-legacy-ack")
        #expect(appModel._test_pendingExecApprovalState().resolved == "Approval denied.")
        #expect(watchService.lastSentExecApprovalResolved?.source == "gateway")
        #expect(watchService.lastSentExecApprovalResolved?.outcome == .denied)
        #expect(watchService.lastSentExecApprovalResolved?.outcomeText == "Approval denied.")
    }

    @Test @MainActor func `canonical denial keeps destructive terminal tone`() async throws {
        let responseJSON = makeDeniedExecApprovalJSON(
            "approval-denied-elsewhere",
            commandText: "rm -rf build",
            commandPreview: "rm build",
            warningText: "Deletes build output",
            applied: false)
        let appModel = makeNodeModelWithMockServices()
        configureMockApprovalRoute(appModel)
        try appModel._test_presentExecApprovalPrompt(#require(
            NodeAppModel._test_makeExecApprovalPrompt(
                id: "approval-denied-elsewhere",
                commandText: "rm -rf build",
                warningText: "Deletes build output",
                expiresAtMs: 200)))

        #expect(try await appModel._test_applyUnifiedExecApprovalResolveResult(
            responseJSON,
            approvalID: "approval-denied-elsewhere",
            attemptedDecision: .allowOnce))
        #expect(appModel._test_pendingExecApprovalState().resolved ==
            "This approval was already denied.")
        #expect(appModel._test_pendingExecApprovalState().tone == .danger)
    }

    @Test @MainActor func `gateway switch invalidates privileged approval surfaces`() async throws {
        NodeAppModel._test_resetPersistedWatchExecApprovalBridgeState()
        defer { NodeAppModel._test_resetPersistedWatchExecApprovalBridgeState() }
        let watchService = MockWatchMessagingService()
        let notificationCenter = MockBootstrapNotificationCenter()
        notificationCenter.delivered = [
            NotificationSnapshot(
                identifier: "old-requested-approval",
                userInfo: [
                    "openclaw": [
                        "kind": ApprovalNotificationBridge.exec.requestedKind,
                        "approvalId": "recovery-a",
                        "gatewayDeviceId": "device-a",
                    ],
                ]),
            NotificationSnapshot(
                identifier: "new-requested-approval",
                userInfo: [
                    "openclaw": [
                        "kind": ApprovalNotificationBridge.exec.requestedKind,
                        "approvalId": "recovery-b",
                        "gatewayDeviceId": "device-b",
                    ],
                ]),
        ]
        let appModel = NodeAppModel(
            notificationCenter: notificationCenter,
            watchMessagingService: watchService)
        defer { appModel.disconnectGateway() }
        let (gatewayA, gatewayB) = try makeGatewayPair(
            firstURL: #require(URL(string: "wss://127.0.0.1:1")),
            secondURL: #require(URL(string: "wss://127.0.0.1:2")))

        appModel.applyGatewayConnectConfig(gatewayA)
        try appModel._test_presentExecApprovalPrompt(#require(
            NodeAppModel._test_makeExecApprovalPrompt(
                id: "shared-approval-id",
                gatewayStableID: gatewayA.effectiveStableID,
                commandText: "deploy gateway A",
                host: "gateway-a",
                expiresAtMs: nil)))
        appModel._test_recordPendingWatchExecApprovalRecoveryID(
            "recovery-a",
            gatewayDeviceId: "device-a")

        appModel.applyGatewayConnectConfig(gatewayB)
        for _ in 0..<1000
            where notificationCenter.deliveredRemovedIdentifiers.isEmpty
            || watchService.lastSentExecApprovalSnapshot?.approvals.isEmpty != true
        {
            await Task.yield()
        }

        #expect(appModel.pendingExecApprovalPrompt == nil)
        #expect(appModel._test_pendingWatchExecApprovalRecoveryIDs().isEmpty)
        #expect(watchService.lastSentExecApprovalSnapshot?.approvals.isEmpty == true)
        #expect(notificationCenter.pendingRemovedIdentifiers.contains([
            "exec.approval-v2.8:device-a.recovery-a",
            "exec.approval.device-a.recovery-a",
        ]))
        #expect(notificationCenter.deliveredRemovedIdentifiers.contains([
            "old-requested-approval",
        ]))
        #expect(!notificationCenter.deliveredRemovedIdentifiers
            .flatMap(\.self)
            .contains("new-requested-approval"))

        try appModel._test_presentExecApprovalPrompt(#require(
            NodeAppModel._test_makeExecApprovalPrompt(
                id: "shared-approval-id",
                gatewayStableID: gatewayB.effectiveStableID,
                commandText: "deploy gateway B",
                host: "gateway-b",
                expiresAtMs: nil)))

        watchService.emitExecApprovalResolve(WatchExecApprovalResolveEvent(
            replyId: "stale-watch-reply",
            approvalId: "shared-approval-id",
            gatewayStableID: gatewayA.effectiveStableID,
            decision: .allowOnce,
            sentAtMs: nil,
            transport: "test"))
        await Task.yield()
        await Task.yield()

        #expect(watchService.lastSentExecApprovalResolved == nil)
        #expect(watchService.lastSentExecApprovalExpired == nil)
        #expect(watchService.lastSentExecApprovalSnapshot?.approvals.first?.gatewayStableID == gatewayB
            .effectiveStableID)
    }

    @Test @MainActor func `uncertain approval survives dismiss and restart until canonical readback`() async throws {
        NodeAppModel._test_resetPersistedWatchExecApprovalBridgeState()
        defer { NodeAppModel._test_resetPersistedWatchExecApprovalBridgeState() }
        let appModel = makeNodeModelWithMockServices()
        configureMockApprovalRoute(appModel)
        let approvalID = "approval-uncertain-dismissible"
        let prompt = try #require(NodeAppModel._test_makeExecApprovalPrompt(
            id: approvalID,
            commandText: "echo uncertain",
            expiresAtMs: 4_000_000_000_000))
        appModel._test_presentExecApprovalPrompt(prompt)

        let uncertainMessage = "Decision status is unknown. Actions remain locked until OpenClaw reconnects."
        appModel._test_setPendingExecApprovalPromptUncertain(uncertainMessage)

        #expect(appModel._test_pendingExecApprovalState().resolving)
        #expect(appModel._test_pendingExecApprovalState().canDismiss)
        appModel.dismissPendingExecApprovalPrompt()
        #expect(appModel.pendingExecApprovalPrompt == nil)

        appModel._test_presentPendingExecApprovalFromInbox(
            approvalID: approvalID,
            gatewayStableID: prompt.gatewayStableID)
        #expect(appModel._test_pendingExecApprovalState().resolving)
        #expect(appModel._test_pendingExecApprovalState().error == uncertainMessage)
        #expect(appModel.pendingExecApprovalFailureText == nil)

        let restoredModel = makeNodeModelWithMockServices()
        configureMockApprovalRoute(restoredModel, stableID: prompt.gatewayStableID)
        restoredModel._test_presentExecApprovalPrompt(prompt)
        #expect(restoredModel._test_pendingExecApprovalState().resolving)
        #expect(restoredModel._test_pendingExecApprovalState().error == uncertainMessage)

        restoredModel._test_setUnifiedExecApprovalGetResponse(makePendingExecApprovalJSON(approvalID))
        await restoredModel.reconcileWatchExecApprovalCache(reason: "operator_reconnected")
        #expect(!restoredModel._test_pendingExecApprovalState().resolving)
        #expect(restoredModel._test_pendingExecApprovalState().error ==
            "The previous decision was not recorded. Review and try again.")
    }

    @Test @MainActor func `readback started before uncertainty cannot unlock approval`() async throws {
        NodeAppModel._test_resetPersistedWatchExecApprovalBridgeState()
        defer { NodeAppModel._test_resetPersistedWatchExecApprovalBridgeState() }
        let approvalID = "approval-uncertain-readback-fence"
        let appModel = NodeAppModel(watchMessagingService: MockWatchMessagingService())
        configureMockApprovalRoute(appModel)
        try appModel._test_presentExecApprovalPrompt(#require(
            NodeAppModel._test_makeExecApprovalPrompt(
                id: approvalID,
                commandText: "echo fenced",
                expiresAtMs: 4_000_000_000_000)))
        let fetchGate = WatchSnapshotSendGate()
        appModel._test_setUnifiedExecApprovalGetResponse(
            makePendingExecApprovalJSON(approvalID),
            beforeResponse: { await fetchGate.wait() })

        let reconciliation = Task { @MainActor in
            await appModel.reconcileWatchExecApprovalCache(reason: "operator_reconnected")
        }
        let deadline = ContinuousClock().now.advanced(by: .seconds(2))
        while await !fetchGate.hasStarted(), ContinuousClock().now < deadline {
            await Task.yield()
        }
        #expect(await fetchGate.hasStarted())
        let uncertainMessage = "Decision status is unknown while an older readback is in flight."
        appModel._test_setPendingExecApprovalPromptUncertain(uncertainMessage)
        await fetchGate.resume()
        _ = await reconciliation.value

        #expect(appModel._test_pendingExecApprovalState().resolving)
        #expect(appModel._test_pendingExecApprovalState().error == uncertainMessage)
    }

    @Test @MainActor func `expired persisted uncertainty remains a canonical readback candidate`() async throws {
        NodeAppModel._test_resetPersistedWatchExecApprovalBridgeState()
        defer { NodeAppModel._test_resetPersistedWatchExecApprovalBridgeState() }
        let approvalID = "approval-expired-uncertainty-readback"
        let prompt = try #require(NodeAppModel._test_makeExecApprovalPrompt(
            id: approvalID,
            commandText: "echo expired",
            expiresAtMs: 1))
        let firstModel = NodeAppModel(watchMessagingService: MockWatchMessagingService())
        configureMockApprovalRoute(firstModel, stableID: prompt.gatewayStableID)
        firstModel._test_presentExecApprovalPrompt(prompt)
        firstModel._test_setPendingExecApprovalPromptUncertain("Awaiting expired terminal truth.")
        #expect(firstModel._test_watchExecApprovalCacheIDs().isEmpty)
        #expect(firstModel._test_pendingPersistedExecApprovalReadbacks().map(\.approvalId) == [approvalID])

        let restoredModel = NodeAppModel(
            notificationCenter: MockBootstrapNotificationCenter(),
            watchMessagingService: MockWatchMessagingService())
        configureMockApprovalRoute(restoredModel, stableID: prompt.gatewayStableID)
        #expect(restoredModel._test_watchExecApprovalCacheIDs().isEmpty)
        #expect(restoredModel._test_pendingPersistedExecApprovalReadbacks().map(\.approvalId) == [approvalID])
        restoredModel._test_setUnifiedExecApprovalGetResponse(makeExpiredExecApprovalJSON(approvalID))
        await restoredModel.reconcileWatchExecApprovalCache(reason: "operator_reconnected")

        #expect(restoredModel._test_pendingPersistedExecApprovalReadbacks().isEmpty)
        restoredModel._test_presentExecApprovalPrompt(prompt)
        #expect(restoredModel.pendingExecApprovalPrompt == nil)
    }

    @Test(arguments: [true, false]) @MainActor
    func `startup main chat retains delivered watch decision without an approval route`(
        matchingCachedPrompt: Bool) async throws
    {
        let isolation = await GatewayRegistryTestIsolation()
        defer { isolation.restore() }
        let state = try TemporaryOpenClawState(instanceID: "startup-watch-\(UUID().uuidString)")
        defer { state.restore() }
        let defaults = UserDefaults.standard
        let bridgeKey = "watch.execApproval.bridge.state.v1"
        let previousBridgeState = defaults.object(forKey: bridgeKey)
        let stableID = "startup-approval-\(UUID().uuidString)"
        let savedChat = "agent:main:dashboard:startup-watch-custody"
        defer {
            defaults.removeObject(forKey: bridgeKey)
            if let previousBridgeState { defaults.set(previousBridgeState, forKey: bridgeKey) }
            GatewaySettingsStore.saveGatewayFocusedChatSessionKey(stableID: stableID, sessionKey: nil)
            GatewaySettingsStore.saveGatewaySelectedAgentId(stableID: stableID, agentId: nil)
        }
        defaults.removeObject(forKey: bridgeKey)
        try #require(GatewaySettingsStore.upsertGatewayRegistryEntry(.init(
            stableID: stableID, kind: .manual, name: "Startup approval test",
            host: "approval-fixture.example.test", port: 443, useTLS: true,
            contextPath: nil, lastConnectedAtMs: nil), activate: true))
        GatewaySettingsStore.saveGatewaySelectedAgentId(stableID: stableID, agentId: "main")
        GatewaySettingsStore.saveGatewayFocusedChatSessionKey(stableID: stableID, sessionKey: savedChat)

        struct CachedApproval: Decodable {
            let id: String
            let gatewayStableID: String
        }
        struct DeliveredDecision: Decodable, Equatable {
            let replyId: String
            let approvalId: String
            let gatewayStableID: String
            let decision: String
        }
        struct BridgeState: Decodable {
            let approvals: [CachedApproval]
            let pendingResolutions: [DeliveredDecision]
        }
        func persistedBridge() throws -> BridgeState {
            try JSONDecoder().decode(
                BridgeState.self, from: #require(defaults.data(forKey: bridgeKey)))
        }

        let cachedID = matchingCachedPrompt ? "startup-delivered-approval" : "startup-unrelated-approval"
        do {
            let producer = NodeAppModel(
                notificationCenter: MockBootstrapNotificationCenter(),
                watchMessagingService: MockWatchMessagingService(),
                audioAdmissionInitiallyAllowed: false)
            defer { producer.voiceWake.stop() }
            configureMockApprovalRoute(producer, stableID: stableID)
            try producer._test_presentExecApprovalPrompt(#require(NodeAppModel._test_makeExecApprovalPrompt(
                id: cachedID, gatewayStableID: stableID, commandText: "echo startup custody",
                expiresAtMs: 4_000_000_000_000)))
        }
        let seeded = try persistedBridge()
        #expect(seeded.approvals.map(\.id) == [cachedID])
        #expect(seeded.approvals.map(\.gatewayStableID) == [stableID])
        #expect(seeded.pendingResolutions.isEmpty)

        // Use the real startup constructor and resolve owner, with no fetch/resolve hook.
        // Remembered Gateway identity must not admit a cached write or consume an uncached reply.
        let model = NodeAppModel(
            notificationCenter: MockBootstrapNotificationCenter(),
            watchMessagingService: MockWatchMessagingService(),
            audioAdmissionInitiallyAllowed: false, restoringSavedGatewayRoute: true)
        defer { model.voiceWake.stop() }
        #expect(model.activeGatewayConnectConfig == nil)
        #expect(!model.gatewayConnected)
        #expect(!model.isOperatorGatewayConnected)
        #expect(await model.operatorSession.currentRoute() == nil)
        #expect(model.connectedGatewayID == stableID)
        #expect(model.chatSessionKey == model.mainSessionKey)
        let delivered = WatchExecApprovalResolveEvent(
            replyId: "startup-delivered-reply", approvalId: "startup-delivered-approval",
            gatewayStableID: stableID, decision: .deny, sentAtMs: 123, transport: "transferUserInfo")
        let expected = [DeliveredDecision(
            replyId: "startup-delivered-reply", approvalId: "startup-delivered-approval",
            gatewayStableID: stableID, decision: "deny")]

        #expect(await model.handleWatchExecApprovalResolve(delivered) == false)
        #expect(try persistedBridge().pendingResolutions == expected)
        #expect(await model.handleWatchExecApprovalResolve(delivered) == false)
        #expect(try persistedBridge().pendingResolutions == expected)

        let recreated = NodeAppModel(
            notificationCenter: MockBootstrapNotificationCenter(),
            watchMessagingService: MockWatchMessagingService(),
            audioAdmissionInitiallyAllowed: false, restoringSavedGatewayRoute: true)
        defer { recreated.voiceWake.stop() }
        #expect(recreated.activeGatewayConnectConfig == nil)
        #expect(!recreated.gatewayConnected)
        #expect(!recreated.isOperatorGatewayConnected)
        #expect(recreated.connectedGatewayID == stableID)
        #expect(recreated.chatSessionKey == recreated.mainSessionKey)
        #expect(try persistedBridge().pendingResolutions == expected)
    }

    @Test @MainActor func `canonical pending readback resumes queued watch decision`() async throws {
        NodeAppModel._test_resetPersistedWatchExecApprovalBridgeState()
        defer { NodeAppModel._test_resetPersistedWatchExecApprovalBridgeState() }
        let approvalID = "approval-watch-uncertain-resume"
        let appModel = NodeAppModel(
            notificationCenter: MockBootstrapNotificationCenter(),
            watchMessagingService: MockWatchMessagingService())
        configureMockApprovalRoute(appModel)
        let prompt = try #require(NodeAppModel._test_makeExecApprovalPrompt(
            id: approvalID,
            commandText: "echo watch",
            expiresAtMs: 4_000_000_000_000))
        appModel._test_presentExecApprovalPrompt(prompt)
        appModel._test_setPendingExecApprovalPromptUncertain("Awaiting canonical state.")
        let watchEvent = WatchExecApprovalResolveEvent(
            replyId: "watch-uncertain-resume",
            approvalId: approvalID,
            gatewayStableID: prompt.gatewayStableID,
            decision: .deny,
            sentAtMs: 123,
            transport: "test")
        let resolvedImmediately = await appModel.handleWatchExecApprovalResolve(watchEvent)
        #expect(!resolvedImmediately)

        let writeGate = ExecApprovalResolutionGate()
        appModel._test_setExecApprovalResolutionFailureHandler { _, _, _ in
            await writeGate.waitForFirstCall()
        }
        appModel._test_setUnifiedExecApprovalGetResponse(makePendingExecApprovalJSON(approvalID))
        await appModel.reconcileWatchExecApprovalCache(reason: "operator_reconnected")
        let deadline = ContinuousClock().now.advanced(by: .seconds(10))
        while await !writeGate.hasStarted(), ContinuousClock().now < deadline {
            try await Task.sleep(for: .milliseconds(10))
        }
        let writeCount = await writeGate.callCount()
        #expect(writeCount == 1)
        await writeGate.resume()
    }

    @Test @MainActor func `uncertain result stays owner scoped after another prompt replaces it`() async throws {
        NodeAppModel._test_resetPersistedWatchExecApprovalBridgeState()
        defer { NodeAppModel._test_resetPersistedWatchExecApprovalBridgeState() }
        let appModel = NodeAppModel(watchMessagingService: MockWatchMessagingService())
        configureMockApprovalRoute(appModel)
        let firstPrompt = try #require(NodeAppModel._test_makeExecApprovalPrompt(
            id: "approval-uncertain-replaced",
            commandText: "echo first",
            expiresAtMs: 4_000_000_000_000))
        let secondPrompt = try #require(NodeAppModel._test_makeExecApprovalPrompt(
            id: "approval-visible-replacement",
            commandText: "echo second",
            allowedDecisions: ["deny"],
            expiresAtMs: 4_000_000_000_000))
        appModel._test_presentExecApprovalPrompt(firstPrompt)
        let writeGate = ExecApprovalResolutionGate()
        appModel._test_setExecApprovalResolutionUncertainHandler { _, _, _ in
            await writeGate.waitForFirstCall()
        }

        let firstWrite = Task { @MainActor in
            await appModel.resolvePendingExecApprovalPrompt(decision: "allow-once")
        }
        let deadline = ContinuousClock().now.advanced(by: .seconds(2))
        while await !writeGate.hasStarted(), ContinuousClock().now < deadline {
            await Task.yield()
        }
        #expect(await writeGate.hasStarted())
        appModel._test_presentExecApprovalPrompt(secondPrompt)
        await writeGate.resume()
        await firstWrite.value

        #expect(appModel.pendingExecApprovalPrompt?.id == secondPrompt.id)
        appModel.dismissPendingExecApprovalPrompt()
        appModel._test_presentPendingExecApprovalFromInbox(
            approvalID: firstPrompt.id,
            gatewayStableID: firstPrompt.gatewayStableID)
        #expect(appModel._test_pendingExecApprovalState().resolving)
        #expect(appModel._test_pendingExecApprovalState().error == "simulated approval write failure")
    }

    @Test @MainActor func `canonical terminal invalidates an in flight uncertain result`() async throws {
        NodeAppModel._test_resetPersistedWatchExecApprovalBridgeState()
        defer { NodeAppModel._test_resetPersistedWatchExecApprovalBridgeState() }
        let appModel = NodeAppModel(
            notificationCenter: MockBootstrapNotificationCenter(),
            watchMessagingService: MockWatchMessagingService())
        configureMockApprovalRoute(appModel)
        let approvalID = "approval-terminal-beats-uncertain"
        try appModel._test_presentExecApprovalPrompt(#require(
            NodeAppModel._test_makeExecApprovalPrompt(
                id: approvalID,
                commandText: "echo terminal",
                expiresAtMs: 4_000_000_000_000)))
        let writeGate = ExecApprovalResolutionGate()
        appModel._test_setExecApprovalResolutionUncertainHandler { _, _, _ in
            await writeGate.waitForFirstCall()
        }

        let pendingWrite = Task { @MainActor in
            await appModel.resolvePendingExecApprovalPrompt(decision: "allow-once")
        }
        let deadline = ContinuousClock().now.advanced(by: .seconds(2))
        while await !writeGate.hasStarted(), ContinuousClock().now < deadline {
            await Task.yield()
        }
        #expect(await writeGate.hasStarted())
        let terminalApplied = await appModel._test_applyLegacyExecApprovalTerminal(
            approvalID: approvalID,
            decision: .deny)
        #expect(terminalApplied)
        await writeGate.resume()
        await pendingWrite.value

        #expect(appModel._test_pendingExecApprovalState().resolved == "Approval denied.")
        #expect(!appModel._test_pendingExecApprovalState().resolving)
        #expect(appModel._test_pendingExecApprovalInboxItems().isEmpty)
    }

    @Test @MainActor func `gateway switch during uncertain resolve keeps owner frozen after switching back`() async throws {
        NodeAppModel._test_resetPersistedWatchExecApprovalBridgeState()
        defer { NodeAppModel._test_resetPersistedWatchExecApprovalBridgeState() }
        let appModel = makeNodeModelWithMockServices()
        defer { appModel.disconnectGateway() }
        let (gatewayA, gatewayB) = try makeGatewayPair(
            firstURL: #require(URL(string: "wss://127.0.0.1:1")),
            secondURL: #require(URL(string: "wss://127.0.0.1:2")))
        let approvalID = "approval-switch-mid-uncertain"
        let prompt = try #require(NodeAppModel._test_makeExecApprovalPrompt(
            id: approvalID,
            gatewayStableID: gatewayA.effectiveStableID,
            commandText: "echo switch",
            host: "gateway-a",
            expiresAtMs: 4_000_000_000_000))

        appModel.applyGatewayConnectConfig(gatewayA)
        appModel._test_presentExecApprovalPrompt(prompt)
        let writeGate = ExecApprovalResolutionGate()
        appModel._test_setExecApprovalResolutionUncertainHandler { _, _, _ in
            await writeGate.waitForFirstCall()
        }

        let pendingWrite = Task { @MainActor in
            await appModel.resolvePendingExecApprovalPrompt(decision: "allow-once")
        }
        let deadline = ContinuousClock().now.advanced(by: .seconds(2))
        while await !writeGate.hasStarted(), ContinuousClock().now < deadline {
            await Task.yield()
        }
        #expect(await writeGate.hasStarted())
        appModel.applyGatewayConnectConfig(gatewayB)
        await writeGate.resume()
        await pendingWrite.value

        // The invalidated attempt must not surface UI on the newly selected gateway,
        // but the lost outcome must survive as an owner-scoped readback candidate.
        #expect(appModel.pendingExecApprovalPrompt == nil)
        #expect(appModel._test_pendingPersistedExecApprovalReadbacks().contains { readback in
            readback.approvalId == approvalID && readback.gatewayStableID == gatewayA.effectiveStableID
        })

        appModel.applyGatewayConnectConfig(gatewayA)
        appModel._test_presentExecApprovalPrompt(prompt)
        #expect(appModel._test_pendingExecApprovalState().resolving)
        #expect(appModel._test_pendingExecApprovalState().error == "simulated approval write failure")

        let restoredModel = makeNodeModelWithMockServices()
        configureMockApprovalRoute(restoredModel, stableID: prompt.gatewayStableID)
        restoredModel._test_presentExecApprovalPrompt(prompt)
        #expect(restoredModel._test_pendingExecApprovalState().resolving)
        #expect(restoredModel._test_pendingExecApprovalState().error == "simulated approval write failure")
    }

    @Test @MainActor func `gateway switch during in flight resolve keeps the owner write fence`() async throws {
        NodeAppModel._test_resetPersistedWatchExecApprovalBridgeState()
        defer { NodeAppModel._test_resetPersistedWatchExecApprovalBridgeState() }
        let appModel = makeNodeModelWithMockServices()
        defer { appModel.disconnectGateway() }
        let (gatewayA, gatewayB) = try makeGatewayPair(
            firstURL: #require(URL(string: "wss://127.0.0.1:1")),
            secondURL: #require(URL(string: "wss://127.0.0.1:2")))
        let approvalID = "approval-switch-mid-write"
        let prompt = try #require(NodeAppModel._test_makeExecApprovalPrompt(
            id: approvalID,
            gatewayStableID: gatewayA.effectiveStableID,
            commandText: "echo fence",
            host: "gateway-a",
            expiresAtMs: 4_000_000_000_000))

        appModel.applyGatewayConnectConfig(gatewayA)
        appModel._test_presentExecApprovalPrompt(prompt)
        let writeGate = ExecApprovalResolutionGate()
        appModel._test_setExecApprovalResolutionFailureHandler { _, _, _ in
            await writeGate.waitForFirstCall()
        }

        let pendingWrite = Task { @MainActor in
            await appModel.resolvePendingExecApprovalPrompt(decision: "allow-once")
        }
        let deadline = ContinuousClock().now.advanced(by: .seconds(2))
        while await !writeGate.hasStarted(), ContinuousClock().now < deadline {
            await Task.yield()
        }
        #expect(await writeGate.hasStarted())

        appModel.applyGatewayConnectConfig(gatewayB)
        appModel.applyGatewayConnectConfig(gatewayA)
        appModel._test_presentExecApprovalPrompt(prompt)
        // The preserved write fence keeps the owner card non-actionable: the prompt
        // renders as resolving and a second resolution attempt never reaches transport.
        #expect(appModel._test_pendingExecApprovalState().resolving)
        await appModel.resolvePendingExecApprovalPrompt(decision: "deny")
        #expect(await writeGate.callCount() == 1)

        await writeGate.resume()
        await pendingWrite.value

        // Settling the original write releases the fence and reports its outcome.
        #expect(!appModel._test_pendingExecApprovalState().resolving)
        #expect(appModel._test_pendingExecApprovalState().error == "simulated approval write failure")
        await appModel.resolvePendingExecApprovalPrompt(decision: "deny")
        #expect(await writeGate.callCount() == 2)
    }

    @Test @MainActor func `gateway switch during unknown ack readback keeps re-presented card resolving`() async throws {
        NodeAppModel._test_resetPersistedWatchExecApprovalBridgeState()
        defer { NodeAppModel._test_resetPersistedWatchExecApprovalBridgeState() }
        let appModel = makeNodeModelWithMockServices()
        defer { appModel.disconnectGateway() }
        let (gatewayA, gatewayB) = try makeGatewayPair(
            firstURL: #require(URL(string: "wss://127.0.0.1:1")),
            secondURL: #require(URL(string: "wss://127.0.0.1:2")))
        let approvalID = "approval-switch-mid-readback"
        let prompt = try #require(NodeAppModel._test_makeExecApprovalPrompt(
            id: approvalID,
            gatewayStableID: gatewayA.effectiveStableID,
            commandText: "echo readback",
            host: "gateway-a",
            expiresAtMs: 4_000_000_000_000))

        appModel.applyGatewayConnectConfig(gatewayA)
        appModel._test_presentExecApprovalPrompt(prompt)
        appModel._test_setExecApprovalResolutionUnknownAck()
        let fetchGate = ExecApprovalResolutionGate()
        appModel._test_setUnifiedExecApprovalGetResponse(
            makePendingExecApprovalJSON(approvalID),
            beforeResponse: { _ = await fetchGate.waitForFirstCall() })

        let pendingWrite = Task { @MainActor in
            await appModel.resolvePendingExecApprovalPrompt(decision: "allow-once")
        }
        let deadline = ContinuousClock().now.advanced(by: .seconds(2))
        while await !fetchGate.hasStarted(), ContinuousClock().now < deadline {
            await Task.yield()
        }
        #expect(await fetchGate.hasStarted())

        appModel.applyGatewayConnectConfig(gatewayB)
        appModel.applyGatewayConnectConfig(gatewayA)
        appModel._test_presentExecApprovalPrompt(prompt)
        // The write settled but readback has not classified it: the attempt lease is
        // still held, so the re-presented card must render resolving (non-actionable)
        // and a second resolution attempt must never reach the transport.
        #expect(appModel._test_pendingExecApprovalState().resolving)
        await appModel.resolvePendingExecApprovalPrompt(decision: "deny")
        #expect(await fetchGate.callCount() == 1)

        await fetchGate.resume()
        await pendingWrite.value

        // The gated readback lost its route to the A->B->A switch, so the settle is the
        // owner-frozen uncertain contract with a durable readback record.
        #expect(appModel._test_pendingExecApprovalState().resolving)
        #expect(appModel._test_pendingExecApprovalState().error ==
            "Decision status is unknown. Actions remain locked until OpenClaw reconnects.")
        #expect(appModel._test_pendingPersistedExecApprovalReadbacks().contains { readback in
            readback.approvalId == approvalID && readback.gatewayStableID == gatewayA.effectiveStableID
        })
    }

    @Test @MainActor func `watch pending retry after unknown ack unlocks the phone card`() async throws {
        NodeAppModel._test_resetPersistedWatchExecApprovalBridgeState()
        defer { NodeAppModel._test_resetPersistedWatchExecApprovalBridgeState() }
        let appModel = makeNodeModelWithMockServices()
        configureMockApprovalRoute(appModel)
        let approvalID = "approval-watch-unknown-ack-retry"
        let prompt = try #require(NodeAppModel._test_makeExecApprovalPrompt(
            id: approvalID,
            commandText: "echo watch retry",
            expiresAtMs: 4_000_000_000_000))
        appModel._test_presentExecApprovalPrompt(prompt)
        appModel._test_setExecApprovalResolutionUnknownAck()
        let fetchGate = ExecApprovalResolutionGate()
        appModel._test_setUnifiedExecApprovalGetResponse(
            makePendingExecApprovalJSON(approvalID),
            beforeResponse: { _ = await fetchGate.waitForFirstCall() })

        let watchResolve = Task { @MainActor in
            await appModel.handleWatchExecApprovalResolve(WatchExecApprovalResolveEvent(
                replyId: "watch-unknown-ack-retry",
                approvalId: approvalID,
                gatewayStableID: prompt.gatewayStableID,
                decision: .allowOnce,
                sentAtMs: nil,
                transport: "test"))
        }
        let deadline = ContinuousClock().now.advanced(by: .seconds(2))
        while await !fetchGate.hasStarted(), ContinuousClock().now < deadline {
            await Task.yield()
        }
        #expect(await fetchGate.hasStarted())

        // Re-presenting during the gated readback keeps the card fenced as resolving.
        appModel._test_presentExecApprovalPrompt(prompt)
        #expect(appModel._test_pendingExecApprovalState().resolving)

        await fetchGate.resume()
        let completed = await watchResolve.value
        #expect(completed)

        // Pending readback settled the watch attempt: the phone card must unlock with
        // the same retry message the phone path stamps.
        #expect(!appModel._test_pendingExecApprovalState().resolving)
        #expect(appModel._test_pendingExecApprovalState().error ==
            "The previous decision was not recorded. Review and try again.")

        // The released lease admits a fresh resolve that reaches the transport again.
        await appModel.resolvePendingExecApprovalPrompt(decision: "deny")
        #expect(await fetchGate.callCount() == 2)
    }

    @Test @MainActor func `gateway switch during uncertain watch resolve records owner uncertainty`() async throws {
        NodeAppModel._test_resetPersistedWatchExecApprovalBridgeState()
        defer { NodeAppModel._test_resetPersistedWatchExecApprovalBridgeState() }
        let appModel = makeNodeModelWithMockServices()
        defer { appModel.disconnectGateway() }
        let (gatewayA, gatewayB) = try makeGatewayPair(
            firstURL: #require(URL(string: "wss://127.0.0.1:1")),
            secondURL: #require(URL(string: "wss://127.0.0.1:2")))
        let approvalID = "approval-watch-switch-mid-uncertain"
        let prompt = try #require(NodeAppModel._test_makeExecApprovalPrompt(
            id: approvalID,
            gatewayStableID: gatewayA.effectiveStableID,
            commandText: "echo watch switch",
            host: "gateway-a",
            expiresAtMs: 4_000_000_000_000))

        appModel.applyGatewayConnectConfig(gatewayA)
        appModel._test_presentExecApprovalPrompt(prompt)
        let writeGate = ExecApprovalResolutionGate()
        appModel._test_setExecApprovalResolutionUncertainHandler { _, _, _ in
            await writeGate.waitForFirstCall()
        }

        let watchResolve = Task { @MainActor in
            await appModel.handleWatchExecApprovalResolve(WatchExecApprovalResolveEvent(
                replyId: "watch-switch-mid-uncertain",
                approvalId: approvalID,
                gatewayStableID: gatewayA.effectiveStableID,
                decision: .allowOnce,
                sentAtMs: nil,
                transport: "test"))
        }
        let deadline = ContinuousClock().now.advanced(by: .seconds(2))
        while await !writeGate.hasStarted(), ContinuousClock().now < deadline {
            await Task.yield()
        }
        #expect(await writeGate.hasStarted())
        appModel.applyGatewayConnectConfig(gatewayB)
        await writeGate.resume()
        let completed = await watchResolve.value

        // The Watch decision was written with an unknown outcome: consume it, keep the
        // owner-scoped uncertainty + readback record instead of dropping every trace.
        #expect(completed)
        #expect(appModel._test_pendingPersistedExecApprovalReadbacks().contains { readback in
            readback.approvalId == approvalID && readback.gatewayStableID == gatewayA.effectiveStableID
        })

        appModel.applyGatewayConnectConfig(gatewayA)
        appModel._test_presentExecApprovalPrompt(prompt)
        #expect(appModel._test_pendingExecApprovalState().resolving)
        #expect(appModel._test_pendingExecApprovalState().error == "simulated approval write failure")
    }

    @Test @MainActor func `canonically equivalent gateway owners stay distinct across switch and resolve`() async throws {
        NodeAppModel._test_resetPersistedWatchExecApprovalBridgeState()
        defer { NodeAppModel._test_resetPersistedWatchExecApprovalBridgeState() }
        let composedGatewayID = "gateway-\u{00E9}"
        let decomposedGatewayID = "gateway-e\u{0301}"
        #expect(composedGatewayID == decomposedGatewayID)
        #expect(GatewayStableIdentifier.key(composedGatewayID) !=
            GatewayStableIdentifier.key(decomposedGatewayID))
        let switchModel = makeNodeModelWithMockServices()
        defer { switchModel.disconnectGateway() }
        let (composedGateway, decomposedGateway) = try makeGatewayPair(
            firstURL: #require(URL(string: "wss://127.0.0.1:1")),
            firstStableID: composedGatewayID,
            secondURL: #require(URL(string: "wss://127.0.0.1:2")),
            secondStableID: decomposedGatewayID)

        switchModel.applyGatewayConnectConfig(composedGateway)
        try switchModel._test_presentExecApprovalPrompt(#require(
            NodeAppModel._test_makeExecApprovalPrompt(
                id: "approval-exact-gateway-switch",
                gatewayStableID: composedGatewayID,
                commandText: "echo composed",
                expiresAtMs: 4_000_000_000_000)))
        switchModel.applyGatewayConnectConfig(decomposedGateway)
        #expect(switchModel.pendingExecApprovalPrompt == nil)
        #expect(switchModel._test_watchExecApprovalCacheIDs().isEmpty)

        let watchService = MockWatchMessagingService()
        let resolveModel = NodeAppModel(
            notificationCenter: MockBootstrapNotificationCenter(),
            watchMessagingService: watchService)
        configureMockApprovalRoute(resolveModel, stableID: composedGatewayID)
        try resolveModel._test_presentExecApprovalPrompt(#require(
            NodeAppModel._test_makeExecApprovalPrompt(
                id: "approval-exact-gateway-resolve",
                gatewayStableID: composedGatewayID,
                commandText: "echo resolve",
                allowedDecisions: ["deny"],
                expiresAtMs: 4_000_000_000_000)))
        configureMockApprovalRoute(resolveModel, stableID: decomposedGatewayID)

        let applied = await resolveModel._test_applyLegacyExecApprovalTerminal(
            approvalID: "approval-exact-gateway-resolve",
            decision: .deny,
            expectedGatewayStableID: composedGatewayID)
        #expect(!applied)
        #expect(resolveModel.pendingExecApprovalPrompt?.id == "approval-exact-gateway-resolve")
        #expect(watchService.lastSentExecApprovalResolved == nil)
    }

    @Test @MainActor func `offline resolution push remains durable until its gateway reconnects`() async {
        NodeAppModel._test_resetPersistedWatchExecApprovalBridgeState()
        defer { NodeAppModel._test_resetPersistedWatchExecApprovalBridgeState() }
        let push = ApprovalNotificationPrompt(
            approvalId: "approval-resolved-offline",
            gatewayDeviceId: "gateway-device-a")
        let notificationCenter = MockBootstrapNotificationCenter()
        notificationCenter.delivered = [NotificationSnapshot(
            identifier: "offline-request-alert",
            userInfo: [
                "openclaw": [
                    "kind": ApprovalNotificationBridge.exec.requestedKind,
                    "approvalId": push.approvalId,
                    "gatewayDeviceId": "gateway-device-a",
                ],
            ])]
        let firstModel = NodeAppModel(notificationCenter: notificationCenter)

        await firstModel.handleExecApprovalResolvedRemotePush(push)
        #expect(firstModel.pendingExecApprovalResolvedPushes == [push])
        #expect(notificationCenter.pendingRemovedIdentifiers == [[
            "exec.approval-v2.16:gateway-device-a.approval-resolved-offline",
            "exec.approval.gateway-device-a.approval-resolved-offline",
        ]])
        #expect(notificationCenter.deliveredRemovedIdentifiers == [["offline-request-alert"]])

        let restoredModel = NodeAppModel(notificationCenter: MockBootstrapNotificationCenter())
        #expect(restoredModel.pendingExecApprovalResolvedPushes == [push])
    }

    @Test @MainActor func `offline approval request remains durable until its gateway reconnects`() async {
        NodeAppModel._test_resetPersistedWatchExecApprovalBridgeState()
        defer { NodeAppModel._test_resetPersistedWatchExecApprovalBridgeState() }
        let push = ApprovalNotificationPrompt(
            approvalId: "approval-requested-offline",
            gatewayDeviceId: "gateway-device-a")
        let firstModel = NodeAppModel(notificationCenter: MockBootstrapNotificationCenter())

        #expect(await firstModel.handleExecApprovalRequestedRemotePush(push))
        #expect(firstModel._test_pendingWatchExecApprovalRecoveryIDs() == [push.approvalId])

        let restoredModel = NodeAppModel(notificationCenter: MockBootstrapNotificationCenter())
        #expect(restoredModel._test_pendingWatchExecApprovalRecoveryIDs() == [push.approvalId])
    }

    @Test @MainActor func `offline approval notification tap retains watch recovery`() async {
        NodeAppModel._test_resetPersistedWatchExecApprovalBridgeState()
        defer { NodeAppModel._test_resetPersistedWatchExecApprovalBridgeState() }
        let push = ApprovalNotificationPrompt(
            approvalId: "approval-notification-offline",
            gatewayDeviceId: "gateway-device-a")
        let appModel = NodeAppModel(notificationCenter: MockBootstrapNotificationCenter())

        await appModel.presentExecApprovalNotificationPrompt(push)

        #expect(appModel._test_pendingWatchExecApprovalRecoveryIDs() == [push.approvalId])
    }

    @Test @MainActor func `failed PTT start restores voice wake suspension`() async {
        let (talkMode, appModel) = makeTalkModel()
        appModel.voiceWake.isEnabled = true
        appModel.voiceWake.isListening = true
        appModel.voiceWake.statusText = "Listening"

        let request = BridgeInvokeRequest(
            id: "ptt-start",
            command: OpenClawTalkCommand.pttStart.rawValue)
        let response = await appModel.handleInvoke(request)

        #expect(response.ok == false)
        #expect(response.error?.message.contains("Gateway not connected") == true)
        #expect(!appModel.voiceWake._test_isSuppressedByPushToTalk())
        appModel.voiceWake.stop()
    }

    @Test @MainActor func `Gateway PTT shows the Talk bar while it records`() async throws {
        let (talkMode, appModel) = makeTalkModel()
        talkMode.updateGatewayConnected(true)
        defer { appModel.voiceWake.stop() }
        #expect(!ChatProTab.talkControl(appModel: appModel).isEnabled)

        #expect(await appModel.handleInvoke(talkRequest(id: "start-stop", command: .pttStart)).ok)
        var control = ChatProTab.talkControl(appModel: appModel)
        #expect(control.isEnabled)
        #expect(control.phase == .listening)
        #expect(control.toggleMicrophone == nil)
        #expect(ChatProTab.voiceAccessibilityStatus(appModel: appModel) == String(localized: "Listening"))
        #expect(control.endAccessibilityLabel == String(localized: "Cancel recording"))
        #expect(control.cameraFacing == nil)
        #expect(control.flipCamera == nil)
        #expect(await appModel.handleInvoke(talkRequest(id: "stop", command: .pttStop)).ok)
        let stopped = ChatProTab.talkControl(appModel: appModel)
        #expect(!stopped.isEnabled)
        #expect(ChatProTab.voiceAccessibilityStatus(appModel: appModel) == String(localized: "Voice off"))
        #expect(stopped.endAccessibilityLabel == nil)
        if UIDevice.current.userInterfaceIdiom == .pad {
            #expect(stopped.flipCamera != nil)
        }

        #expect(await appModel.handleInvoke(talkRequest(id: "start-cancel", command: .pttStart)).ok)
        #expect(ChatProTab.talkControl(appModel: appModel).isEnabled)
        #expect(await appModel.handleInvoke(talkRequest(id: "cancel", command: .pttCancel)).ok)
        #expect(!ChatProTab.talkControl(appModel: appModel).isEnabled)

        #expect(await appModel.handleInvoke(talkRequest(id: "start-end", command: .pttStart)).ok)
        control = ChatProTab.talkControl(appModel: appModel)
        control.toggle("main")
        #expect(!talkMode.isEnabled)
        #expect(!talkMode.isPushToTalkActive)
        #expect(!ChatProTab.talkControl(appModel: appModel).isEnabled)
        #expect(await appModel.handleInvoke(talkRequest(id: "stop-after-end", command: .pttStop)).ok)

        talkMode.updateGatewayConnected(false)
        #expect(await appModel.handleInvoke(talkRequest(id: "start-offline", command: .pttStart)).ok == false)
        #expect(!ChatProTab.talkControl(appModel: appModel).isEnabled)
        talkMode.updateGatewayConnected(true)
        await talkMode.setMicrophoneMuted(true)
        #expect(await appModel.handleInvoke(talkRequest(id: "start-after-mute", command: .pttStart)).ok)
        control = ChatProTab.talkControl(appModel: appModel)
        #expect(control.isEnabled)
        #expect(!control.isMicrophoneMuted)
        #expect(await appModel.handleInvoke(talkRequest(id: "cancel-after-mute", command: .pttCancel)).ok)
        await talkMode.setMicrophoneMuted(false)
        let dictation = try await talkMode.beginPushToTalk(transcriptionOnly: true)
        #expect(talkMode.isPushToTalkActive)
        #expect(!ChatProTab.talkControl(appModel: appModel).isEnabled)
        _ = talkMode.cancelPushToTalk(captureId: dictation.captureId)
    }

    @Test @MainActor func `PTT start preserves an active voice note`() async {
        let capture = MockVoiceNoteAudioCapture()
        let recorder = OpenClawVoiceNoteRecorder(capture: capture)
        #expect(await recorder.start())
        let appModel = NodeAppModel(
            talkMode: TalkModeManager(allowSimulatorCapture: true),
            voiceNoteRecorder: recorder)

        let request = BridgeInvokeRequest(
            id: "ptt-start-with-voice-note",
            command: OpenClawTalkCommand.pttStart.rawValue)
        let response = await appModel.handleInvoke(request)

        #expect(response.ok == false)
        #expect(response.error?.message.contains("active voice note") == true)
        #expect(recorder.isRecording)
        #expect(capture.cancelCallCount == 0)
        recorder.cancel()
    }

    @Test @MainActor func `cancelled queued PTT start never acquires preparation`() async throws {
        let (talkMode, appModel) = makeTalkModel()
        let barrier = TalkPreparationBarrier()
        talkMode.updateGatewayConnected(true)
        appModel.testTalkCapturePreparationHandler = { await barrier.suspendFirstPreparation() }
        defer {
            appModel.testTalkCapturePreparationHandler = nil
            appModel.voiceWake.stop()
        }

        let active = Task { @MainActor in
            await appModel.handleInvoke(talkRequest(id: "ptt-active", command: .pttStart))
        }
        await barrier.waitUntilEntered()
        let queued = Task { @MainActor in
            await appModel.handleInvoke(talkRequest(id: "ptt-queued", command: .pttStart))
        }
        await waitForTalkCondition { appModel.talkPreparationWaiters.count == 1 }

        queued.cancel()
        await waitForTalkCondition { appModel.talkPreparationWaiters.count == 0 }
        barrier.release()

        let activeResponse = await active.value
        let queuedResponse = await queued.value
        let activePayload = try decodeTalkPayload(OpenClawTalkPTTStartPayload.self, from: activeResponse)
        #expect(activeResponse.ok)
        #expect(!queuedResponse.ok)
        #expect(talkMode._test_activePushToTalkCaptureId() == activePayload.captureId)

        #expect(await appModel.handleInvoke(talkRequest(id: "cleanup", command: .pttCancel)).ok)
    }

    @Test @MainActor func `PTT cancel invalidates suspended preparation without waiting`() async {
        let (talkMode, appModel) = makeTalkModel()
        let barrier = TalkPreparationBarrier()
        talkMode.updateGatewayConnected(true)
        appModel.testTalkCapturePreparationHandler = { await barrier.suspendFirstPreparation() }
        defer {
            appModel.testTalkCapturePreparationHandler = nil
            appModel.voiceWake.stop()
        }

        let start = Task { @MainActor in
            await appModel.handleInvoke(talkRequest(id: "stale-start", command: .pttStart))
        }
        await barrier.waitUntilEntered()
        let epoch = appModel.talkPttCommandEpoch

        let cancel = await appModel.handleInvoke(talkRequest(id: "cancel", command: .pttCancel))
        #expect(cancel.ok)
        #expect(appModel.talkPttCommandEpoch == epoch + 1)
        barrier.release()

        #expect(await start.value.ok == false)
        #expect(talkMode._test_activePushToTalkCaptureId() == nil)
        #expect(appModel._test_pttVoiceWakeLeaseCaptureIds().isEmpty)
    }

    @Test @MainActor func `PTT start after cancel uses the new command epoch`() async throws {
        let (talkMode, appModel) = makeTalkModel()
        let barrier = TalkPreparationBarrier()
        talkMode.updateGatewayConnected(true)
        appModel.testTalkCapturePreparationHandler = { await barrier.suspendFirstPreparation() }
        defer {
            appModel.testTalkCapturePreparationHandler = nil
            appModel.voiceWake.stop()
        }

        let stale = Task { @MainActor in
            await appModel.handleInvoke(talkRequest(id: "old-epoch", command: .pttStart))
        }
        await barrier.waitUntilEntered()
        #expect(await appModel.handleInvoke(talkRequest(id: "cancel", command: .pttCancel)).ok)
        let fresh = Task { @MainActor in
            await appModel.handleInvoke(talkRequest(id: "new-epoch", command: .pttStart))
        }
        await waitForTalkCondition { appModel.talkPreparationWaiters.count == 1 }
        barrier.release()

        #expect(await stale.value.ok == false)
        let freshResponse = await fresh.value
        let freshPayload = try decodeTalkPayload(OpenClawTalkPTTStartPayload.self, from: freshResponse)
        #expect(freshResponse.ok)
        #expect(talkMode._test_activePushToTalkCaptureId() == freshPayload.captureId)

        #expect(await appModel.handleInvoke(talkRequest(id: "cleanup", command: .pttCancel)).ok)
    }

    @Test @MainActor func `chat focus switch invalidates reserved and queued PTT starts`() async {
        let (talkMode, appModel) = makeTalkModel()
        let barrier = TalkPreparationBarrier()
        talkMode.updateGatewayConnected(true)
        talkMode._test_setPTTReservedHandler { await barrier.suspendFirstPreparation() }
        defer {
            barrier.release()
            talkMode._test_setPTTReservedHandler(nil)
            appModel.voiceWake.stop()
        }

        let reserved = Task { @MainActor in
            await appModel.handleInvoke(talkRequest(id: "focus-reserved", command: .pttStart))
        }
        await barrier.waitUntilEntered()
        let queued = Task { @MainActor in
            await appModel.handleInvoke(talkRequest(id: "focus-queued", command: .pttStart))
        }
        await waitForTalkCondition { appModel.talkPreparationWaiters.count == 1 }
        let epoch = appModel.talkPttCommandEpoch

        appModel.focusChatSession("agent:main:focused-replacement")

        #expect(appModel.talkPttCommandEpoch == epoch + 1)
        #expect(talkMode.isUsingMainSessionKey("agent:main:focused-replacement"))
        barrier.release()
        #expect(await reserved.value.ok == false)
        #expect(await queued.value.ok == false)
        #expect(talkMode._test_activePushToTalkCaptureId() == nil)
        #expect(appModel._test_pttVoiceWakeLeaseCaptureIds().isEmpty)
    }

    @Test @MainActor func `same-session route replacement invalidates reserved and queued PTT starts`() async {
        let (talkMode, appModel) = makeTalkModel()
        let barrier = TalkPreparationBarrier()
        talkMode.updateGatewayConnected(true)
        talkMode._test_setPTTReservedHandler { await barrier.suspendFirstPreparation() }
        defer {
            barrier.release()
            talkMode._test_setPTTReservedHandler(nil)
            appModel.voiceWake.stop()
        }

        let reserved = Task { @MainActor in
            await appModel.handleInvoke(talkRequest(id: "route-reserved", command: .pttStart))
        }
        await barrier.waitUntilEntered()
        let queued = Task { @MainActor in
            await appModel.handleInvoke(talkRequest(id: "route-queued", command: .pttStart))
        }
        await waitForTalkCondition { appModel.talkPreparationWaiters.count == 1 }
        let epoch = appModel.talkPttCommandEpoch

        appModel.invalidateOperatorTalkRoute()
        talkMode.updateGatewayConnected(true)

        #expect(appModel.talkPttCommandEpoch == epoch + 1)
        barrier.release()
        #expect(await reserved.value.ok == false)
        #expect(await queued.value.ok == false)
        #expect(appModel.talkPreparationWaiters.count == 0)
        #expect(appModel._test_pttVoiceWakeLeaseCaptureIds().isEmpty)
    }

    @Test @MainActor func `same-route reconnect preserves routing restore before Talk admission`() async throws {
        let (talkMode, appModel) = makeTalkModel()
        let barrier = TalkPreparationBarrier()
        let stableID = "talk-routing-restore-\(UUID().uuidString)"
        let databaseDirectoryURL = try #require(NodeAppModel.chatDatabaseDirectoryURL())
        let databases = try OpenClawClientDatabases(directoryURL: databaseDirectoryURL)
        let identity = try #require(OpenClawChatSessionRoutingIdentity(
            scope: "per-sender",
            mainSessionKey: "restored-main",
            defaultAgentID: "main"))
        let store = databases.store(gatewayID: stableID)
        await store.storeSessionRoutingIdentity(identity)
        await store.retire()
        appModel.testChatSessionRoutingRestoreHandler = {
            await barrier.suspendFirstPreparation()
        }
        defer {
            barrier.release()
            appModel.testChatSessionRoutingRestoreHandler = nil
            try? databases.removeGatewayData(gatewayID: stableID)
            appModel.voiceWake.stop()
        }

        appModel.prepareForGatewayConnect(stableID: stableID)
        await barrier.waitUntilEntered()
        appModel.invalidateOperatorTalkRoute()

        #expect(appModel.chatSessionRoutingRestoreTask != nil)
        #expect(!talkMode.isGatewayConnected)
        #expect(appModel.chatSessionRoutingContract == nil)

        barrier.release()
        await appModel._test_admitTalkAfterSessionHydration()

        #expect(talkMode.isGatewayConnected)
        #expect(appModel.chatSessionRoutingContract == identity.contract)
        #expect(talkMode.isUsingMainSessionKey(appModel.chatSessionKey))
    }

    @Test @MainActor func `a connection attempt during launch keeps the saved chat route`() async throws {
        let appModel = NodeAppModel()
        let barrier = TalkPreparationBarrier()
        let stableID = "launch-routing-restore-\(UUID().uuidString)"
        let databases = try OpenClawClientDatabases(
            directoryURL: #require(NodeAppModel.chatDatabaseDirectoryURL()))
        let identity = try #require(OpenClawChatSessionRoutingIdentity(
            scope: "per-sender", mainSessionKey: "saved-main", defaultAgentID: "main"))
        let store = databases.store(gatewayID: stableID)
        await store.storeSessionRoutingIdentity(identity)
        await store.retire()
        appModel.connectedGatewayID = stableID
        appModel.testChatSessionRoutingRestoreHandler = { await barrier.suspendFirstPreparation() }
        defer {
            barrier.release()
            appModel.testChatSessionRoutingRestoreHandler = nil
            try? databases.removeGatewayData(gatewayID: stableID)
            appModel.voiceWake.stop()
        }

        let restore = Task { @MainActor in await appModel.restoreChatSessionRoutingIdentityIfNeeded() }
        await barrier.waitUntilEntered()
        _ = appModel.beginGatewayConnectAttempt()
        barrier.release()
        await restore.value

        #expect(appModel.chatSessionRoutingContract == identity.contract)
        #expect(appModel.hasVerifiedChatOfflineRoutingIdentity)
        await appModel.purgeChatTranscriptCache(gatewayID: stableID)
    }

    @Test @MainActor func `cancelled routing restore cannot apply after SQLite load`() async throws {
        let appModel = NodeAppModel()
        let barrier = TalkPreparationBarrier()
        let stableID = "cancelled-routing-restore-\(UUID().uuidString)"
        let databaseDirectoryURL = try #require(NodeAppModel.chatDatabaseDirectoryURL())
        let databases = try OpenClawClientDatabases(directoryURL: databaseDirectoryURL)
        let identity = try #require(OpenClawChatSessionRoutingIdentity(
            scope: "per-sender",
            mainSessionKey: "stale-main",
            defaultAgentID: "main"))
        let store = databases.store(gatewayID: stableID)
        await store.storeSessionRoutingIdentity(identity)
        await store.retire()
        appModel.connectedGatewayID = stableID
        appModel.testChatSessionRoutingRestoreHandler = {
            await barrier.suspendFirstPreparation()
        }
        defer {
            barrier.release()
            appModel.testChatSessionRoutingRestoreHandler = nil
            try? databases.removeGatewayData(gatewayID: stableID)
            appModel.voiceWake.stop()
        }

        let restore = Task { @MainActor in
            await appModel.restoreChatSessionRoutingIdentityIfNeeded()
        }
        await barrier.waitUntilEntered()
        restore.cancel()
        barrier.release()
        await restore.value

        #expect(appModel.chatSessionRoutingContract == nil)
        await appModel.purgeChatTranscriptCache(gatewayID: stableID)
    }

    @Test @MainActor func `foreground storage recovers removals before import and retries preserved sources`() async throws {
        let isolation = await GatewayRegistryTestIsolation()
        defer { isolation.restore() }
        let directory = try #require(NodeAppModel.chatDatabaseDirectoryURL())
        let suffix = UUID().uuidString
        let keptID = "foreground-kept-\(suffix)"
        let forgottenID = "foreground-forgotten-\(suffix)"
        #expect(GatewaySettingsStore.upsertGatewayRegistryEntry(.init(
            stableID: keptID, kind: .manual, name: "Foreground test", host: "localhost", port: 443,
            useTLS: true, contextPath: nil, lastConnectedAtMs: nil)))
        let databases = try OpenClawClientDatabases(directoryURL: directory)
        defer {
            try? databases.removeGatewayData(gatewayID: keptID)
            try? databases.removeGatewayData(gatewayID: forgottenID)
            try? databases.close()
        }
        try databases.stageGatewayRemoval(gatewayID: keptID)
        try databases.stageGatewayRemoval(gatewayID: forgottenID)

        func writeLegacyIdentity(gatewayID: String, mainSessionKey: String, updatedAt: Int) throws -> URL {
            let url = OpenClawClientDatabases.legacyPerGatewayDatabaseURL(
                gatewayID: gatewayID, directoryURL: directory)
            let legacy = try DatabaseQueue(path: url.path)
            defer { try? legacy.close() }
            try legacy.write { db in
                try db.execute(sql: """
                CREATE TABLE IF NOT EXISTS gateway_routing_identity(
                    gateway_id TEXT PRIMARY KEY, scope TEXT NOT NULL, main_session_key TEXT NOT NULL,
                    default_agent_id TEXT NOT NULL, updated_at REAL NOT NULL
                );
                PRAGMA user_version = 6;
                """)
                try db.execute(sql: """
                INSERT OR REPLACE INTO gateway_routing_identity
                    (gateway_id, scope, main_session_key, default_agent_id, updated_at)
                VALUES (?, 'per-sender', ?, 'main', ?)
                """, arguments: [gatewayID, mainSessionKey, updatedAt])
            }
            return url
        }

        let keptURL = try writeLegacyIdentity(gatewayID: keptID, mainSessionKey: "restored", updatedAt: 1)
        let forgottenURL = try writeLegacyIdentity(gatewayID: forgottenID, mainSessionKey: "excluded", updatedAt: 1)
        let appModel = NodeAppModel(audioAdmissionInitiallyAllowed: false)
        defer { appModel.voiceWake.stop() }

        appModel.setScenePhase(.active)
        #expect(databases.hasPendingGatewayRemoval(gatewayID: keptID))
        #expect(databases.hasPendingGatewayRemoval(gatewayID: forgottenID))
        _ = try await appModel.localMediaCacheBytes()

        #expect(!databases.hasPendingGatewayRemoval(gatewayID: keptID))
        #expect(!databases.hasPendingGatewayRemoval(gatewayID: forgottenID))
        #expect(databases.loadSessionRoutingIdentity(gatewayID: keptID)?.mainSessionKey == "restored")
        #expect(databases.loadSessionRoutingIdentity(gatewayID: forgottenID) == nil)
        #expect(!FileManager.default.fileExists(atPath: keptURL.path))
        #expect(!FileManager.default.fileExists(atPath: forgottenURL.path))

        // A source that could not be imported must remain retryable on a later activation,
        // including inactive -> active without a background transition.
        let preserved = try DatabaseQueue(path: keptURL.path)
        try await preserved.write { db in try db.execute(sql: "PRAGMA user_version = 99") }
        try preserved.close()
        appModel.setScenePhase(.inactive)
        appModel.setScenePhase(.active)
        #expect(FileManager.default.fileExists(atPath: keptURL.path))
        #expect(databases.loadSessionRoutingIdentity(gatewayID: keptID)?.mainSessionKey == "restored")

        _ = try writeLegacyIdentity(gatewayID: keptID, mainSessionKey: "retried", updatedAt: 2)
        // A late source for a forgotten gateway is still excluded on the warm path.
        _ = try writeLegacyIdentity(gatewayID: forgottenID, mainSessionKey: "must-not-return", updatedAt: 2)
        appModel.setScenePhase(.inactive)
        appModel.setScenePhase(.active)

        #expect(databases.loadSessionRoutingIdentity(gatewayID: keptID)?.mainSessionKey == "retried")
        #expect(databases.loadSessionRoutingIdentity(gatewayID: forgottenID) == nil)
        #expect(!FileManager.default.fileExists(atPath: keptURL.path))
        #expect(!FileManager.default.fileExists(atPath: forgottenURL.path))
    }

    @Test @MainActor func `cold chat presentation waits for database preparation`() async {
        let appModel = NodeAppModel(audioAdmissionInitiallyAllowed: false)
        let gatewayID = "cold-storage-\(UUID().uuidString)"
        appModel.connectedGatewayID = gatewayID
        defer {
            appModel.voiceWake.stop()
            appModel.chatPresentation.viewModel?.detachTransport()
        }
        appModel.chatPresentation.sync(appModel: appModel)
        #expect(appModel.chatPresentation.viewModel == nil)
        await appModel.restoreChatSessionRoutingIdentityIfNeeded()
        appModel.chatPresentation.sync(appModel: appModel)
        #expect(appModel.chatPresentation.viewModel != nil)
        #expect(appModel.makeChatOfflineStore()?.gatewayID == gatewayID)
        _ = await appModel.purgeChatTranscriptCache(gatewayID: gatewayID)
    }

    @Test @MainActor func `offline stores keep byte-distinct gateway owners isolated`() async throws {
        let appModel = NodeAppModel()
        let suffix = UUID().uuidString
        let composedGatewayID = "offline-gateway-\u{00E9}-\(suffix)"
        let decomposedGatewayID = "offline-gateway-e\u{0301}-\(suffix)"
        #expect(composedGatewayID.precomposedStringWithCanonicalMapping ==
            decomposedGatewayID.precomposedStringWithCanonicalMapping)
        #expect(GatewayStableIdentifier.key(composedGatewayID) !=
            GatewayStableIdentifier.key(decomposedGatewayID))
        defer {
            appModel.cancelChatOfflineDataRemoval(gatewayID: composedGatewayID)
        }

        appModel.connectedGatewayID = composedGatewayID
        let composedStore = try #require(await appModel.prepareChatOfflineStore())
        let composedOwnerID = appModel.chatViewModelOwnerID
        #expect(await appModel.stageChatOfflineDataRemoval(gatewayID: composedGatewayID))

        appModel.connectedGatewayID = decomposedGatewayID
        let decomposedStore = try #require(await appModel.prepareChatOfflineStore())

        #expect(ObjectIdentifier(composedStore) != ObjectIdentifier(decomposedStore))
        #expect(Array(composedStore.gatewayID.utf8) == Array(composedGatewayID.utf8))
        #expect(Array(decomposedStore.gatewayID.utf8) == Array(decomposedGatewayID.utf8))
        #expect(appModel.chatViewModelOwnerID != composedOwnerID)

        appModel.cancelChatOfflineDataRemoval(gatewayID: composedGatewayID)
        _ = await appModel.purgeChatTranscriptCache(gatewayID: composedGatewayID)
        _ = await appModel.purgeChatTranscriptCache(gatewayID: decomposedGatewayID)
    }

    @Test @MainActor func `failed full offline reset never reuses retired facade`() async throws {
        let appModel = NodeAppModel()
        let gatewayID = "offline-reset-failure-\(UUID().uuidString)"
        appModel.connectedGatewayID = gatewayID
        let originalStore = try #require(await appModel.prepareChatOfflineStore())
        let defaults = UserDefaults.standard
        let queueKey = "watch.chat.command.queue.v1"
        let metadataKey = "watch.message.outbox.metadata.v1"
        let sentinelKey = "watch-reset-unrelated-\(UUID().uuidString)"
        let previousQueue = defaults.object(forKey: queueKey)
        let previousMetadata = defaults.object(forKey: metadataKey)
        defaults.set("malformed old queue", forKey: queueKey)
        defaults.set(Data("{}".utf8), forKey: metadataKey)
        defaults.set("keep", forKey: sentinelKey)
        var reachedRemoval = false
        appModel.testRemoveAllChatDatabaseFilesHandler = {
            reachedRemoval = true
            #expect(defaults.object(forKey: queueKey) == nil)
            #expect(defaults.object(forKey: metadataKey) == nil)
            #expect(defaults.string(forKey: sentinelKey) == "keep")
            throw CocoaError(.fileWriteUnknown)
        }
        defer {
            appModel.testRemoveAllChatDatabaseFilesHandler = nil
            defaults.set(previousQueue, forKey: queueKey)
            defaults.set(previousMetadata, forKey: metadataKey)
            defaults.removeObject(forKey: sentinelKey)
        }

        let didPurge = await appModel.purgeChatTranscriptCache()
        #expect(!didPurge)
        #expect(reachedRemoval)
        let replacementStore = try #require(await appModel.prepareChatOfflineStore())

        #expect(ObjectIdentifier(originalStore) != ObjectIdentifier(replacementStore))
        appModel.testRemoveAllChatDatabaseFilesHandler = nil
        defaults.removeObject(forKey: queueKey)
        defaults.removeObject(forKey: metadataKey)
        _ = await appModel.purgeChatTranscriptCache(gatewayID: gatewayID)
    }

    @Test @MainActor func `gateway main key refresh preserves focused Talk session`() {
        let (talkMode, appModel) = makeTalkModel()
        appModel.focusChatSession("agent:focused:thread")
        let epoch = appModel.talkPttCommandEpoch

        appModel.applyMainSessionKey("gateway-main")

        #expect(appModel.chatSessionKey == "agent:focused:thread")
        #expect(talkMode.isUsingMainSessionKey("agent:focused:thread"))
        #expect(appModel.talkPttCommandEpoch == epoch)
    }

    @Test @MainActor func `gateway replacement waits for final Talk session before admission`() async {
        let (talkMode, appModel) = makeTalkModel()
        appModel.focusChatSession("agent:old:thread")
        let epoch = appModel.talkPttCommandEpoch
        let stableID = "talk-session-replacement-\(UUID().uuidString)"
        defer { GatewaySettingsStore.saveGatewaySelectedAgentId(stableID: stableID, agentId: nil) }

        appModel.prepareForGatewayConnect(stableID: stableID)

        #expect(appModel.chatSessionKey != "agent:old:thread")
        #expect(talkMode.isUsingMainSessionKey(appModel.chatSessionKey))
        #expect(appModel.talkPttCommandEpoch > epoch)
        #expect(!talkMode.isGatewayConnected)
        let blocked = await appModel.handleInvoke(
            talkRequest(id: "pre-hydration", command: .pttStart))
        #expect(!blocked.ok)

        appModel.applyMainSessionKey("custom-main")
        appModel.gatewayDefaultAgentId = "main"
        appModel.setSelectedAgentId("worker")
        await appModel._test_admitTalkAfterSessionHydration()

        #expect(talkMode.isGatewayConnected)
        #expect(appModel.chatSessionKey == "agent:worker:custom-main")
        #expect(talkMode.isUsingMainSessionKey(appModel.chatSessionKey))
        let admitted = await appModel.handleInvoke(
            talkRequest(id: "post-hydration", command: .pttStart))
        #expect(admitted.ok)
        _ = await appModel.handleInvoke(
            talkRequest(id: "post-hydration-cleanup", command: .pttCancel))
    }

    @Test @MainActor func `cancelled PTT start after capture activation cleans up the capture`() async {
        let (talkMode, appModel) = makeTalkModel()
        let barrier = TalkPreparationBarrier()
        talkMode.updateGatewayConnected(true)
        appModel.testTalkCaptureStartedHandler = { await barrier.suspendFirstPreparation() }
        defer {
            appModel.testTalkCaptureStartedHandler = nil
            appModel.voiceWake.stop()
        }

        let start = Task { @MainActor in
            await appModel.handleInvoke(talkRequest(id: "cancel-after-start", command: .pttStart))
        }
        await barrier.waitUntilEntered()
        #expect(talkMode._test_activePushToTalkCaptureId() != nil)

        start.cancel()
        barrier.release()

        #expect(await start.value.ok == false)
        #expect(talkMode._test_activePushToTalkCaptureId() == nil)
        #expect(appModel._test_pttVoiceWakeLeaseCaptureIds().isEmpty)
    }

    @Test @MainActor func `session switch cannot return a cancelled PTT capture id`() async {
        let (talkMode, appModel) = makeTalkModel()
        let barrier = TalkPreparationBarrier()
        talkMode.updateGatewayConnected(true)
        appModel.testTalkCaptureStartedHandler = { await barrier.suspendFirstPreparation() }
        defer {
            barrier.release()
            appModel.testTalkCaptureStartedHandler = nil
            appModel.voiceWake.stop()
        }

        let start = Task { @MainActor in
            await appModel.handleInvoke(talkRequest(id: "session-switch-after-start", command: .pttStart))
        }
        await barrier.waitUntilEntered()
        #expect(talkMode._test_activePushToTalkCaptureId() != nil)

        talkMode.updateMainSessionKey("agent:main:replacement-after-start")
        barrier.release()

        #expect(await start.value.ok == false)
        #expect(talkMode._test_activePushToTalkCaptureId() == nil)
        #expect(appModel._test_pttVoiceWakeLeaseCaptureIds().isEmpty)
    }

    @Test @MainActor func `session switch cannot strand a one shot PTT waiter`() async {
        let (talkMode, appModel) = makeTalkModel()
        let barrier = TalkPreparationBarrier()
        talkMode.updateGatewayConnected(true)
        talkMode._test_setPTTOnceStartedHandler { await barrier.suspendFirstPreparation() }
        defer {
            barrier.release()
            talkMode._test_setPTTOnceStartedHandler(nil)
            appModel.voiceWake.stop()
        }

        let once = Task { @MainActor in
            await appModel.handleInvoke(talkRequest(id: "session-switch-once", command: .pttOnce))
        }
        await barrier.waitUntilEntered()
        #expect(talkMode._test_activePushToTalkCaptureId() != nil)

        talkMode.updateMainSessionKey("agent:main:replacement-once")
        barrier.release()

        #expect(await once.value.ok == false)
        #expect(talkMode._test_activePushToTalkCaptureId() == nil)
        #expect(appModel._test_pttVoiceWakeLeaseCaptureIds().isEmpty)
    }

    @Test @MainActor func `node route invalidation cancels active and preparing PTT`() async throws {
        let (talkMode, appModel) = makeTalkModel()
        let barrier = TalkPreparationBarrier()
        talkMode.updateGatewayConnected(true)
        defer {
            barrier.release()
            appModel.testTalkCapturePreparationHandler = nil
            appModel.voiceWake.stop()
        }

        let activeResponse = await appModel.handleInvoke(
            talkRequest(id: "node-route-active", command: .pttStart))
        let active = try decodeTalkPayload(OpenClawTalkPTTStartPayload.self, from: activeResponse)
        #expect(talkMode._test_activePushToTalkCaptureId() == active.captureId)

        appModel.invalidateNodePushToTalkRoute()

        #expect(talkMode._test_activePushToTalkCaptureId() == nil)
        #expect(appModel._test_pttVoiceWakeLeaseCaptureIds().isEmpty)

        appModel.testTalkCapturePreparationHandler = { await barrier.suspendFirstPreparation() }
        let preparing = Task { @MainActor in
            await appModel.handleInvoke(talkRequest(id: "node-route-preparing", command: .pttStart))
        }
        await barrier.waitUntilEntered()

        appModel.invalidateNodePushToTalkRoute()
        barrier.release()

        #expect(await preparing.value.ok == false)
        #expect(talkMode._test_activePushToTalkCaptureId() == nil)
        #expect(appModel._test_pttVoiceWakeLeaseCaptureIds().isEmpty)
    }

    @Test @MainActor func `cancelled stale interrupt cannot stop a newer PTT capture`() async throws {
        let (talkMode, appModel) = makeTalkModel()
        let barrier = TalkPreparationBarrier()
        talkMode.updateGatewayConnected(true)
        defer {
            barrier.release()
            _ = talkMode.cancelPushToTalk(expectedTranscriptionOnly: false)
        }
        let startResponse = await appModel.handleInvoke(
            talkRequest(id: "fresh-before-stale-cancel", command: .pttStart))
        let active = try decodeTalkPayload(OpenClawTalkPTTStartPayload.self, from: startResponse)
        let staleCancel = Task { @MainActor in
            await barrier.suspendFirstPreparation()
            return await appModel.handleInvoke(
                talkRequest(id: "stale-route-cancel", command: .pttCancel))
        }
        await barrier.waitUntilEntered()

        staleCancel.cancel()
        barrier.release()

        #expect(await staleCancel.value.ok == false)
        #expect(talkMode._test_activePushToTalkCaptureId() == active.captureId)
        #expect(appModel._test_pttVoiceWakeLeaseCaptureIds() == [active.captureId])
    }

    @Test @MainActor func `PTT stop during reserved preparation restores idle capture state`() async throws {
        let talkMode = TalkModeManager(allowSimulatorCapture: true)
        let barrier = TalkPreparationBarrier()
        talkMode.updateGatewayConnected(true)
        talkMode._test_setPTTReservedHandler { await barrier.suspendFirstPreparation() }
        defer {
            barrier.release()
            talkMode._test_setPTTReservedHandler(nil)
        }

        let start = Task { @MainActor in
            try await talkMode.beginPushToTalk()
        }
        await barrier.waitUntilEntered()
        let captureId = try #require(talkMode._test_activePushToTalkCaptureId())

        let stopped = talkMode.endPushToTalk(captureId: captureId)
        #expect(stopped.status == "idle")
        #expect(talkMode._test_activePushToTalkCaptureId() == nil)
        #expect(talkMode._test_pushToTalkCaptureIsIdle())

        barrier.release()
        var startFailed = false
        do {
            _ = try await start.value
        } catch {
            startFailed = true
        }
        #expect(startFailed)
    }

    @Test @MainActor func `session switch cancels reserved and active PTT`() async throws {
        let talkMode = TalkModeManager(allowSimulatorCapture: true)
        let barrier = TalkPreparationBarrier()
        talkMode.updateGatewayConnected(true)
        talkMode._test_setPTTReservedHandler { await barrier.suspendFirstPreparation() }
        defer {
            barrier.release()
            talkMode._test_setPTTReservedHandler(nil)
            talkMode.stop()
        }

        let preparing = Task { @MainActor in try await talkMode.beginPushToTalk() }
        await barrier.waitUntilEntered()
        talkMode.updateMainSessionKey("agent:main:reserved-replacement")
        #expect(talkMode._test_activePushToTalkCaptureId() == nil)
        barrier.release()
        await #expect(throws: Error.self) {
            _ = try await preparing.value
        }

        talkMode._test_setPTTReservedHandler(nil)
        let active = try await talkMode.beginPushToTalk()
        talkMode.updateMainSessionKey("agent:main:active-replacement")
        #expect(talkMode._test_activePushToTalkCaptureId() == nil)
        #expect(!talkMode.isPushToTalkActive)
        #expect(talkMode.cancelPushToTalk(captureId: active.captureId).status == "idle")
    }

    @Test @MainActor func `PTT stop and cancel interrupt active one-shot capture`() async throws {
        let (talkMode, appModel) = makeTalkModel()
        talkMode.updateGatewayConnected(true)
        defer { appModel.voiceWake.stop() }

        let cancelledOnce = Task { @MainActor in
            await appModel.handleInvoke(talkRequest(id: "once-cancel", command: .pttOnce))
        }
        await waitForTalkCondition { talkMode._test_activePushToTalkCaptureId() != nil }
        let cancelledCaptureId = try #require(talkMode._test_activePushToTalkCaptureId())
        let cancelResponse = await appModel.handleInvoke(talkRequest(id: "cancel", command: .pttCancel))
        let cancelPayload = try decodeTalkPayload(OpenClawTalkPTTStopPayload.self, from: cancelResponse)
        let cancelledOncePayload = try await decodeTalkPayload(
            OpenClawTalkPTTStopPayload.self,
            from: cancelledOnce.value)
        #expect(cancelPayload.captureId == cancelledCaptureId)
        #expect(cancelPayload.status == "cancelled")
        #expect(cancelledOncePayload == cancelPayload)

        let stoppedOnce = Task { @MainActor in
            await appModel.handleInvoke(talkRequest(id: "once-stop", command: .pttOnce))
        }
        await waitForTalkCondition { talkMode._test_activePushToTalkCaptureId() != nil }
        let stoppedCaptureId = try #require(talkMode._test_activePushToTalkCaptureId())
        let stopResponse = await appModel.handleInvoke(talkRequest(id: "stop", command: .pttStop))
        let stopPayload = try decodeTalkPayload(OpenClawTalkPTTStopPayload.self, from: stopResponse)
        let stoppedOncePayload = try await decodeTalkPayload(OpenClawTalkPTTStopPayload.self, from: stoppedOnce.value)
        #expect(stopPayload.captureId == stoppedCaptureId)
        #expect(stopPayload.status == "empty")
        #expect(stoppedOncePayload == stopPayload)
        #expect(appModel._test_pttVoiceWakeLeaseCaptureIds().isEmpty)
    }

    @Test @MainActor func `stale PTT cleanup cannot stop a newer capture`() async throws {
        let talkMode = TalkModeManager(allowSimulatorCapture: true)
        talkMode.updateGatewayConnected(true)

        let first = try await talkMode.beginPushToTalk()
        #expect(talkMode.cancelPushToTalk(captureId: first.captureId).status == "cancelled")
        let second = try await talkMode.beginPushToTalk()

        let stale = talkMode.cancelPushToTalk(captureId: first.captureId)
        #expect(stale.status == "idle")
        #expect(talkMode._test_activePushToTalkCaptureId() == second.captureId)
        #expect(talkMode.isPushToTalkActive)

        #expect(talkMode.cancelPushToTalk(captureId: second.captureId).status == "cancelled")
    }

    @Test @MainActor func `transcribed PTT releases audio once before replacement capture`() async throws {
        var ownershipEvents: [String] = []
        let talkMode = TalkModeManager(
            allowSimulatorCapture: true,
            audioSessionDeactivationAction: { ownershipEvents.append("deactivate") })
        talkMode.setPushToTalkAudioOwnershipEndHandler {
            ownershipEvents.append("release:\($0)")
        }
        defer {
            talkMode.setPushToTalkAudioOwnershipEndHandler(nil)
            talkMode.stop()
        }

        let first = try await talkMode.beginPushToTalk(transcriptionOnly: true)
        await talkMode._test_handlePushToTalkTranscript(
            "transcription survives release",
            isFinal: false,
            captureId: first.captureId)

        let finished = talkMode.endPushToTalk(captureId: first.captureId)

        #expect(finished.status == "transcribed")
        #expect(finished.transcript == "transcription survives release")
        #expect(ownershipEvents == ["deactivate", "release:\(first.captureId)"])
        #expect(talkMode._test_activePushToTalkCaptureId() == nil)
        #expect(talkMode._test_pushToTalkCaptureIsIdle())

        let replacement = try await talkMode.beginPushToTalk(transcriptionOnly: true)
        #expect(replacement.captureId != first.captureId)
        #expect(talkMode.cancelPushToTalk(captureId: replacement.captureId).status == "cancelled")
        #expect(ownershipEvents == [
            "deactivate",
            "release:\(first.captureId)",
            "deactivate",
            "release:\(replacement.captureId)",
        ])
    }

    @Test @MainActor func `standalone PTT deactivates audio before releasing ownership`() async throws {
        var events: [String] = []
        let talkMode = TalkModeManager(
            allowSimulatorCapture: true,
            audioSessionDeactivationAction: { events.append("deactivate") })
        talkMode.setPushToTalkAudioOwnershipEndHandler { _ in events.append("release") }
        talkMode.updateGatewayConnected(true)

        let capture = try await talkMode.beginPushToTalk()
        #expect(talkMode.cancelPushToTalk(captureId: capture.captureId).status == "cancelled")

        #expect(events == ["deactivate", "release"])
    }

    @Test @MainActor func `failed audio deactivation remains retryable`() async throws {
        var deactivationAttempts = 0
        let talkMode = TalkModeManager(
            allowSimulatorCapture: true,
            audioSessionDeactivationAction: {
                deactivationAttempts += 1
                if deactivationAttempts == 1 {
                    throw NSError(domain: "TalkModeTests", code: 1)
                }
            })
        talkMode.updateGatewayConnected(true)

        let capture = try await talkMode.beginPushToTalk()
        _ = talkMode.cancelPushToTalk(captureId: capture.captureId)
        #expect(deactivationAttempts == 1)

        talkMode.stop()
        #expect(deactivationAttempts == 2)
    }

    @Test @MainActor func `blocked continuous resume releases the PTT audio session`() async throws {
        var deactivationCount = 0
        let talkMode = TalkModeManager(
            allowSimulatorCapture: true,
            audioSessionDeactivationAction: { deactivationCount += 1 })
        talkMode.updateGatewayConnected(true)
        talkMode.gatewayTalkConfigLoaded = true
        talkMode.gatewayTalkPermissionState = .missingScope("operator.talk.secrets")
        defer { talkMode.stop() }

        let capture = try await talkMode.beginPushToTalk()
        talkMode.setEnabled(true)
        #expect(talkMode.cancelPushToTalk(captureId: capture.captureId).status == "cancelled")
        await waitForTalkCondition { talkMode.statusText == "Gateway permission required" }

        #expect(deactivationCount == 1)
        #expect(!talkMode._test_audioSessionIsActive())
        #expect(!talkMode.isListening)
    }

    @Test @MainActor func `enabling unified voice requests a missing Talk scope upgrade`() async throws {
        let (talkMode, appModel) = makeTalkModel()
        let config = try GatewayConnectConfig(
            url: #require(URL(string: "wss://127.0.0.1:1")),
            stableID: "manual|gateway.example.com|443",
            tls: nil,
            token: nil,
            bootstrapToken: nil,
            password: nil,
            nodeOptions: GatewayConnectOptions(
                role: "node",
                scopes: [],
                caps: [],
                commands: [],
                permissions: [:],
                clientId: "openclaw-ios",
                clientMode: "node",
                clientDisplayName: nil))
        appModel.activeGatewayConnectConfig = config
        talkMode.gatewayTalkPermissionState = .missingScope("operator.talk.secrets")
        defer {
            appModel.setTalkEnabled(false)
            appModel.disconnectGateway()
        }

        appModel.setTalkEnabled(true)
        await waitForTalkCondition { talkMode.gatewayTalkPermissionState == .requestingUpgrade }

        #expect(appModel._test_forceTalkPermissionUpgradeRequest())
        let pairingProblem = GatewayConnectionProblem(
            kind: .pairingScopeUpgradeRequired,
            owner: .gateway,
            title: "Additional permissions required",
            message: "Approve the requested permissions on the gateway.",
            requestId: "req-talk",
            retryable: false,
            pauseReconnect: true)
        appModel.applyOperatorGatewayConnectionProblem(pairingProblem, route: nil)
        appModel.setTalkEnabled(false)
        #expect(!appModel._test_forceTalkPermissionUpgradeRequest())
        #expect(appModel.canAutoReconnect)

        appModel.applyOperatorGatewayConnectionProblem(pairingProblem, route: nil)
        appModel.setTalkEnabled(false)
        #expect(!appModel.canAutoReconnect)
    }

    @Test @MainActor func `Talk approval polling resumes pairing pauses but not rate limits`() async throws {
        let (talkMode, appModel) = makeTalkModel()
        try appModel.applyGatewayConnectConfig(GatewayConnectConfig(
            url: #require(URL(string: "ws://127.0.0.1:1")),
            stableID: "manual|talk-poll|1",
            tls: nil,
            token: nil,
            bootstrapToken: nil,
            password: nil,
            nodeOptions: GatewayConnectOptions(
                role: "node",
                scopes: [],
                caps: [],
                commands: [],
                permissions: [:],
                clientId: "openclaw-ios",
                clientMode: "node",
                clientDisplayName: nil)))
        talkMode.gatewayTalkPermissionState = .missingScope("operator.talk.secrets")
        defer {
            appModel.setTalkEnabled(false)
            appModel.disconnectGateway()
        }
        appModel.setTalkEnabled(true)
        await waitForTalkCondition { talkMode.gatewayTalkPermissionState == .requestingUpgrade }

        let rateLimit = try #require(GatewayConnectionProblemMapper.map(error: GatewayConnectAuthError(
            message: "too many failed authentication attempts",
            detailCode: "AUTH_RATE_LIMITED",
            canRetryWithDeviceToken: false)))
        appModel.applyOperatorGatewayConnectionProblem(rateLimit, route: nil)
        await appModel._test_pollTalkPermissionUpgradeNow()
        #expect(!appModel.canAutoReconnect)

        let pairing = GatewayConnectionProblem(
            kind: .pairingScopeUpgradeRequired,
            owner: .gateway,
            title: "Additional permissions required",
            message: "Approve the requested permissions on the gateway.",
            requestId: "req-talk-poll",
            retryable: false,
            pauseReconnect: true)
        appModel.resumeAfterUserAction()
        appModel.applyOperatorGatewayConnectionProblem(pairing, route: nil)
        await appModel._test_pollTalkPermissionUpgradeNow()
        #expect(appModel.canAutoReconnect)
    }

    @Test @MainActor func `stale PTT recognition callback cannot mutate a newer capture`() async throws {
        let talkMode = TalkModeManager(allowSimulatorCapture: true)
        talkMode.updateGatewayConnected(true)

        let first = try await talkMode.beginPushToTalkOnce(maxDurationSeconds: 0)
        let firstCaptureId = try #require(talkMode._test_activePushToTalkCaptureId())
        _ = talkMode.cancelPushToTalk(captureId: firstCaptureId)
        _ = await talkMode.awaitPushToTalkOnce(first)

        let second = try await talkMode.beginPushToTalkOnce(maxDurationSeconds: 0)
        let secondCaptureId = try #require(talkMode._test_activePushToTalkCaptureId())
        await talkMode._test_handlePushToTalkTranscript(
            "stale transcript",
            isFinal: true,
            captureId: firstCaptureId)

        #expect(talkMode._test_activePushToTalkCaptureId() == secondCaptureId)
        #expect(talkMode.isPushToTalkActive)

        _ = talkMode.cancelPushToTalk(captureId: secondCaptureId)
        _ = await talkMode.awaitPushToTalkOnce(second)
    }

    @Test @MainActor func `chat dictation returns transcript and releases audio ownership`() async throws {
        let (talkMode, appModel) = makeTalkModel()
        let preparation = TalkPreparationBarrier()
        let reservation = TalkPreparationBarrier()
        appModel.testTalkCapturePreparationHandler = { await preparation.suspendFirstPreparation() }
        talkMode._test_setPTTReservedHandler { await reservation.suspendFirstPreparation() }
        defer {
            preparation.release()
            reservation.release()
            appModel.testTalkCapturePreparationHandler = nil
            talkMode._test_setPTTReservedHandler(nil)
            appModel.cancelChatDictation()
        }
        let transcription = Task { @MainActor in
            try await appModel.transcribeChatDraft()
        }
        await preparation.waitUntilEntered()
        #expect(appModel.chatDictationPhase == .starting)
        #expect(appModel.chatDictationPartialTranscript.isEmpty)
        #expect(appModel.chatDictationLevel == 0)
        preparation.release()

        await reservation.waitUntilEntered()
        #expect(appModel.chatDictationPhase == .starting)
        let captureId = try #require(talkMode._test_activePushToTalkCaptureId())
        #expect(appModel._test_pttVoiceWakeLeaseCaptureIds() == [captureId])
        reservation.release()

        await waitForTalkCondition { appModel.chatDictationPhase == .listening }
        await talkMode._test_handlePushToTalkTranscript(
            "draft from speech",
            isFinal: false,
            captureId: captureId)
        let tabInvalidated = Mutex(false)
        let control = withObservationTracking {
            ChatProTab.dictationControl(appModel: appModel)
        } onChange: {
            tabInvalidated.withLock { $0 = true }
        }
        let waveformInvalidated = Mutex(false)
        let row = ChatDictationActivityRow(control: control, onCancel: control.cancel)
        withObservationTracking {
            _ = row.body
        } onChange: {
            waveformInvalidated.withLock { $0 = true }
        }
        talkMode.micLevel = 0.6
        #expect(!tabInvalidated.withLock { $0 })
        #expect(waveformInvalidated.withLock { $0 })
        #expect(control.resolvedLevel == 0.6)
        #expect(appModel.chatDictationPartialTranscript == "draft from speech")
        #expect(appModel.chatDictationLevel == 0.6)

        control.finish()
        #expect(appModel.chatDictationPhase == .processing)
        #expect(appModel.chatDictationLevel == 0)
        #expect(control.resolvedLevel == 0)
        let transcript = try await transcription.value
        #expect(transcript == "draft from speech")
        #expect(!appModel.isChatDictationActive)
        #expect(appModel.chatDictationPhase == .idle)
        #expect(appModel.chatDictationPartialTranscript.isEmpty)
        #expect(appModel._test_pttVoiceWakeLeaseCaptureIds().isEmpty)
    }

    @Test @MainActor func `finishing chat dictation without speech explains how to retry`() async throws {
        let (talkMode, appModel) = makeTalkModel()
        let transcription = Task { @MainActor in
            try await appModel.transcribeChatDraft()
        }
        await waitForTalkCondition { appModel.chatDictationPhase == .listening }

        appModel.finishChatDictation()

        do {
            _ = try await transcription.value
            Issue.record("Empty dictation should explain how to retry")
        } catch {
            #expect(error.localizedDescription == "No speech heard. Try again and speak near the microphone.")
        }
        #expect(appModel.chatDictationPhase == .idle)
        #expect(talkMode._test_activePushToTalkCaptureId() == nil)
        #expect(appModel._test_pttVoiceWakeLeaseCaptureIds().isEmpty)
    }

    @Test @MainActor func `cancelling chat dictation clears capture and voice wake lease`() async throws {
        let (talkMode, appModel) = makeTalkModel()
        let transcription = Task { @MainActor in
            try await appModel.transcribeChatDraft()
        }
        await waitForTalkCondition { appModel.isChatDictationActive }
        let captureId = try #require(talkMode._test_activePushToTalkCaptureId())
        await talkMode._test_handlePushToTalkTranscript(
            "discard this partial draft",
            isFinal: false,
            captureId: captureId)

        appModel.cancelChatDictation()
        #expect(appModel.chatDictationPhase == .idle)
        #expect(appModel.chatDictationPartialTranscript.isEmpty)
        #expect(appModel.chatDictationLevel == 0)

        let transcript = try await transcription.value
        #expect(transcript == nil)
        #expect(!appModel.isChatDictationActive)
        #expect(talkMode._test_activePushToTalkCaptureId() == nil)
        #expect(appModel._test_pttVoiceWakeLeaseCaptureIds().isEmpty)
    }

    @Test @MainActor func `remote PTT cannot adopt or interrupt chat dictation`() async throws {
        let (talkMode, appModel) = makeTalkModel()
        talkMode.updateGatewayConnected(true)
        let transcription = Task { @MainActor in
            try await appModel.transcribeChatDraft()
        }
        await waitForTalkCondition { appModel.isChatDictationActive }
        let captureId = try #require(talkMode._test_activePushToTalkCaptureId())

        let remoteStart = await appModel.handleInvoke(
            talkRequest(id: "remote-start-during-dictation", command: .pttStart))
        #expect(!remoteStart.ok)
        #expect(remoteStart.error?.message.contains("PTT_BUSY") == true)

        for command in [OpenClawTalkCommand.pttStop, .pttCancel] {
            let response = await appModel.handleInvoke(
                talkRequest(id: "remote-\(command.rawValue)-during-dictation", command: command))
            let payload = try decodeTalkPayload(OpenClawTalkPTTStopPayload.self, from: response)
            #expect(payload.status == "idle")
            #expect(payload.captureId != captureId)
            #expect(talkMode._test_activePushToTalkCaptureId() == captureId)
            #expect(appModel.isChatDictationActive)
            #expect(appModel._test_pttVoiceWakeLeaseCaptureIds() == [captureId])
        }

        await talkMode._test_handlePushToTalkTranscript(
            "draft remains local",
            isFinal: false,
            captureId: captureId)
        appModel.finishChatDictation()

        #expect(try await transcription.value == "draft remains local")
        #expect(!appModel.isChatDictationActive)
        #expect(appModel._test_pttVoiceWakeLeaseCaptureIds().isEmpty)
    }

    @Test @MainActor func `chat dictation refuses a capture it did not reserve`() async throws {
        let (talkMode, appModel) = makeTalkModel()
        let existing = try await talkMode.beginPushToTalkOnce(
            maxDurationSeconds: 30,
            transcriptionOnly: true)
        let captureId = try #require(talkMode._test_activePushToTalkCaptureId())

        await talkMode._test_handlePushToTalkTranscript(
            "another capture's speech",
            isFinal: false,
            captureId: captureId)
        talkMode.micLevel = 0.6

        let transcript = try await appModel.transcribeChatDraft()

        #expect(transcript == nil)
        #expect(!appModel.isChatDictationActive)
        #expect(appModel.chatDictationPhase == .idle)
        #expect(appModel.chatDictationPartialTranscript.isEmpty)
        #expect(appModel.chatDictationLevel == 0)
        #expect(talkMode._test_activePushToTalkCaptureId() == captureId)
        _ = talkMode.cancelPushToTalk(captureId: captureId)
        _ = await talkMode.awaitPushToTalkOnce(existing)
    }

    @Test @MainActor func `gateway disconnect preserves local chat dictation`() async throws {
        let (talkMode, appModel) = makeTalkModel()
        talkMode.updateGatewayConnected(true)
        let transcription = Task { @MainActor in
            try await appModel.transcribeChatDraft()
        }
        await waitForTalkCondition { appModel.isChatDictationActive }
        let captureId = try #require(talkMode._test_activePushToTalkCaptureId())
        await talkMode._test_handlePushToTalkTranscript(
            "draft survives disconnect",
            isFinal: false,
            captureId: captureId)

        talkMode.updateGatewayConnected(false)

        #expect(talkMode._test_activePushToTalkCaptureId() == captureId)
        appModel.finishChatDictation()
        #expect(try await transcription.value == "draft survives disconnect")
        #expect(!appModel.isChatDictationActive)
        #expect(appModel._test_pttVoiceWakeLeaseCaptureIds().isEmpty)
    }

    @Test @MainActor func `gateway replacement preserves local chat dictation`() async throws {
        let (talkMode, appModel) = makeTalkModel()
        let initialGateway = GatewayNodeSession()
        let replacementGateway = GatewayNodeSession()
        talkMode.attachGateway(initialGateway)
        let transcription = Task { @MainActor in
            try await appModel.transcribeChatDraft()
        }
        await waitForTalkCondition { appModel.isChatDictationActive }
        let captureId = try #require(talkMode._test_activePushToTalkCaptureId())
        await talkMode._test_handlePushToTalkTranscript(
            "draft survives replacement",
            isFinal: false,
            captureId: captureId)

        talkMode.attachGateway(replacementGateway)

        #expect(talkMode._test_activePushToTalkCaptureId() == captureId)
        appModel.finishChatDictation()
        #expect(try await transcription.value == "draft survives replacement")
        #expect(!appModel.isChatDictationActive)
        #expect(appModel._test_pttVoiceWakeLeaseCaptureIds().isEmpty)
    }

    @Test @MainActor func `route and remote PTT invalidation preserve dictation preparation`() async throws {
        let (talkMode, appModel) = makeTalkModel()
        let barrier = TalkPreparationBarrier()
        appModel.testTalkCapturePreparationHandler = { await barrier.suspendFirstPreparation() }
        defer {
            barrier.release()
            appModel.testTalkCapturePreparationHandler = nil
            appModel.voiceWake.stop()
        }

        let transcription = Task { @MainActor in
            try await appModel.transcribeChatDraft()
        }
        await barrier.waitUntilEntered()

        #expect(await appModel.handleInvoke(talkRequest(id: "remote-cancel", command: .pttCancel)).ok)
        appModel.invalidateOperatorTalkRoute()
        barrier.release()

        await waitForTalkCondition { appModel.isChatDictationActive }
        let captureId = try #require(talkMode._test_activePushToTalkCaptureId())
        await talkMode._test_handlePushToTalkTranscript(
            "draft survives preparation invalidation",
            isFinal: false,
            captureId: captureId)
        appModel.finishChatDictation()

        #expect(try await transcription.value == "draft survives preparation invalidation")
        #expect(!appModel.isChatDictationActive)
        #expect(appModel._test_pttVoiceWakeLeaseCaptureIds().isEmpty)
    }

    @Test @MainActor func `backgrounding invalidates dictation preparation`() async {
        let (talkMode, appModel) = makeTalkModel()
        let barrier = TalkPreparationBarrier()
        appModel.testTalkCapturePreparationHandler = { await barrier.suspendFirstPreparation() }
        defer {
            barrier.release()
            appModel.testTalkCapturePreparationHandler = nil
            appModel.setScenePhase(.active)
            appModel.voiceWake.stop()
        }

        let transcription = Task { @MainActor in
            try await appModel.transcribeChatDraft()
        }
        await barrier.waitUntilEntered()

        appModel.setScenePhase(.background)
        barrier.release()

        await #expect(throws: Error.self) {
            try await transcription.value
        }
        #expect(!appModel.isChatDictationActive)
        #expect(talkMode._test_activePushToTalkCaptureId() == nil)
        #expect(appModel._test_pttVoiceWakeLeaseCaptureIds().isEmpty)
    }

    @Test @MainActor func `cancelling invalidates dictation preparation before capture reservation`() async {
        let (talkMode, appModel) = makeTalkModel()
        let barrier = TalkPreparationBarrier()
        appModel.testTalkCapturePreparationHandler = { await barrier.suspendFirstPreparation() }
        defer {
            barrier.release()
            appModel.testTalkCapturePreparationHandler = nil
            appModel.voiceWake.stop()
        }

        let transcription = Task { @MainActor in
            try await appModel.transcribeChatDraft()
        }
        await barrier.waitUntilEntered()
        #expect(appModel.isChatDictationPending)
        #expect(!appModel.isChatDictationActive)
        #expect(appModel.chatDictationPhase == .starting)

        appModel.cancelChatDictation()
        #expect(appModel.isChatDictationPending)
        barrier.release()

        await #expect(throws: Error.self) {
            try await transcription.value
        }
        #expect(!appModel.isChatDictationPending)
        #expect(!appModel.isChatDictationActive)
        #expect(appModel.chatDictationPhase == .idle)
        #expect(talkMode._test_activePushToTalkCaptureId() == nil)
        #expect(appModel._test_pttVoiceWakeLeaseCaptureIds().isEmpty)
    }

    @Test(arguments: [nil, "Meet at noon"]) @MainActor
    func `backgrounding keeps recognized chat dictation and releases audio`(partial: String?) async throws {
        let (talkMode, appModel) = makeTalkModel()
        defer { appModel.setScenePhase(.active) }
        let transcription = Task { @MainActor in
            try await appModel.transcribeChatDraft()
        }
        await waitForTalkCondition { appModel.chatDictationPhase == .listening }
        let id = try #require(talkMode._test_activePushToTalkCaptureId())
        await talkMode._test_handlePushToTalkTranscript(partial ?? "", isFinal: false, captureId: id)

        appModel.setScenePhase(.background)

        let transcript = try await transcription.value
        #expect(transcript == partial)
        #expect(!appModel.isChatDictationActive)
        #expect(talkMode._test_activePushToTalkCaptureId() == nil)
        #expect(appModel._test_pttVoiceWakeLeaseCaptureIds().isEmpty)
    }

    @Test @MainActor func `stale continuous recognition callback cannot stop newer PTT`() async throws {
        let talkMode = TalkModeManager(allowSimulatorCapture: true)
        talkMode.updateGatewayConnected(true)
        let staleGeneration = talkMode._test_recognitionGeneration()

        let once = try await talkMode.beginPushToTalkOnce(maxDurationSeconds: 0)
        let captureId = try #require(talkMode._test_activePushToTalkCaptureId())
        await talkMode._test_handleTranscript(
            "stale continuous transcript",
            isFinal: true,
            pttCaptureId: nil,
            recognitionGeneration: staleGeneration)

        #expect(talkMode._test_activePushToTalkCaptureId() == captureId)
        #expect(talkMode.isPushToTalkActive)

        _ = talkMode.cancelPushToTalk(captureId: captureId)
        _ = await talkMode.awaitPushToTalkOnce(once)
    }

    @Test @MainActor func `finishing PTT turn blocks replacement until finalizer exits`() async throws {
        var ownershipEvents: [String] = []
        let talkMode = TalkModeManager(
            allowSimulatorCapture: true,
            audioSessionDeactivationAction: { ownershipEvents.append("deactivate") })
        let barrier = TalkPreparationBarrier()
        talkMode.updateGatewayConnected(true)
        talkMode._test_setPTTFinalizerHandler { await barrier.suspendFirstPreparation() }
        talkMode.setPushToTalkAudioOwnershipEndHandler { _ in ownershipEvents.append("release") }
        defer {
            barrier.release()
            talkMode._test_setPTTFinalizerHandler(nil)
            talkMode.setPushToTalkAudioOwnershipEndHandler(nil)
        }

        let first = try await talkMode.beginPushToTalk()
        await talkMode._test_handlePushToTalkTranscript(
            "first turn",
            isFinal: false,
            captureId: first.captureId)
        let queued = talkMode.endPushToTalk(captureId: first.captureId)
        #expect(queued.status == "queued")
        await barrier.waitUntilEntered()
        #expect(talkMode._test_finishingPushToTalkCaptureId() == first.captureId)

        var busyError: Error?
        do {
            _ = try await talkMode.beginPushToTalk()
        } catch {
            busyError = error
        }
        #expect(busyError?.localizedDescription == "PTT_BUSY: previous push-to-talk turn is still finishing")

        let once = try await talkMode.beginPushToTalkOnce(maxDurationSeconds: 0)
        switch once {
        case let .busy(payload):
            #expect(payload.captureId == first.captureId)
            #expect(payload.status == "busy")
        case .started:
            Issue.record("one-shot PTT replaced a finishing turn")
        }

        barrier.release()
        await waitForTalkCondition { talkMode._test_finishingPushToTalkCaptureId() == nil }
        #expect(ownershipEvents == ["deactivate", "release"])

        let replacement = try await talkMode.beginPushToTalk()
        #expect(talkMode._test_activePushToTalkCaptureId() == replacement.captureId)
        _ = talkMode.cancelPushToTalk(captureId: replacement.captureId)
    }

    @Test @MainActor func `cancelled PTT finalizer keeps ownership until task exits`() async throws {
        let talkMode = TalkModeManager(allowSimulatorCapture: true)
        let barrier = TalkPreparationBarrier()
        var audioOwnershipEndCount = 0
        talkMode.updateGatewayConnected(true)
        talkMode._test_setPTTFinalizerHandler { await barrier.suspendFirstPreparation() }
        talkMode.setPushToTalkAudioOwnershipEndHandler { _ in audioOwnershipEndCount += 1 }
        defer {
            barrier.release()
            talkMode._test_setPTTFinalizerHandler(nil)
            talkMode.setPushToTalkAudioOwnershipEndHandler(nil)
        }

        let first = try await talkMode.beginPushToTalk()
        await talkMode._test_handlePushToTalkTranscript(
            "cancelled finalizer",
            isFinal: false,
            captureId: first.captureId)
        #expect(talkMode.endPushToTalk(captureId: first.captureId).status == "queued")
        await barrier.waitUntilEntered()
        #expect(audioOwnershipEndCount == 0)

        talkMode.stop()
        #expect(talkMode._test_finishingPushToTalkCaptureId() == first.captureId)
        #expect(audioOwnershipEndCount == 0)
        var busyError: Error?
        do {
            _ = try await talkMode.beginPushToTalk()
        } catch {
            busyError = error
        }
        #expect(busyError?.localizedDescription == "PTT_BUSY: previous push-to-talk turn is still finishing")

        barrier.release()
        await waitForTalkCondition { talkMode._test_finishingPushToTalkCaptureId() == nil }
        #expect(audioOwnershipEndCount == 1)
        #expect(talkMode.statusText == "Off")
        let replacement = try await talkMode.beginPushToTalk()
        _ = talkMode.cancelPushToTalk(captureId: replacement.captureId)
    }

    @Test @MainActor func `PTT finalizer cleanup ignores localized presentation text`() async throws {
        let talkMode = TalkModeManager(allowSimulatorCapture: true)
        talkMode.updateGatewayConnected(true)
        talkMode._test_setPTTFinalizerHandler {
            talkMode.statusText = "Generando voz…"
        }
        defer {
            talkMode._test_setPTTFinalizerHandler(nil)
            talkMode.stop()
        }

        let start = try await talkMode.beginPushToTalk()
        await talkMode._test_handlePushToTalkTranscript(
            "localized cleanup",
            isFinal: false,
            captureId: start.captureId)
        #expect(talkMode.endPushToTalk(captureId: start.captureId).status == "queued")
        await waitForTalkCondition { talkMode._test_finishingPushToTalkCaptureId() == nil }

        #expect(talkMode.statusText == "Ready")
        #expect(talkMode.phase == .idle)
    }

    @Test @MainActor func `enabling Talk during PTT finalization resumes after ownership clears`() async throws {
        var audioDeactivationCount = 0
        let talkMode = TalkModeManager(
            allowSimulatorCapture: true,
            audioSessionDeactivationAction: { audioDeactivationCount += 1 })
        let barrier = TalkPreparationBarrier()
        talkMode.updateGatewayConnected(true)
        talkMode._test_setPTTFinalizerHandler { await barrier.suspendFirstPreparation() }
        defer {
            barrier.release()
            talkMode._test_setPTTFinalizerHandler(nil)
            talkMode.stop()
        }

        let start = try await talkMode.beginPushToTalk()
        await talkMode._test_handlePushToTalkTranscript(
            "resume continuous Talk",
            isFinal: false,
            captureId: start.captureId)
        #expect(talkMode.endPushToTalk(captureId: start.captureId).status == "queued")
        await barrier.waitUntilEntered()

        talkMode.setEnabled(true)
        await talkMode.start()
        #expect(!talkMode.isListening)

        barrier.release()
        await waitForTalkCondition {
            talkMode._test_finishingPushToTalkCaptureId() == nil && talkMode.isListening
        }
        #expect(talkMode.isEnabled)
        #expect(talkMode.isListening)
        #expect(audioDeactivationCount == 1)
    }

    @Test @MainActor func `native Talk disconnect releases audio and reconnects once`() async {
        var audioDeactivationCount = 0
        let talkMode = TalkModeManager(
            allowSimulatorCapture: true,
            audioSessionDeactivationAction: { audioDeactivationCount += 1 })
        defer { talkMode.stop() }
        talkMode.updateGatewayConnected(true)
        talkMode.setEnabled(true)
        await waitForTalkCondition { talkMode.isListening }
        await talkMode._test_handleTranscript(
            "partial old route",
            isFinal: false,
            pttCaptureId: nil,
            recognitionGeneration: talkMode._test_recognitionGeneration())
        #expect(talkMode._test_lastTranscript() == "partial old route")

        talkMode.updateGatewayConnected(false)

        #expect(talkMode.isEnabled)
        #expect(!talkMode.isListening)
        #expect(talkMode._test_lastTranscript().isEmpty)
        #expect(audioDeactivationCount == 1)

        talkMode.updateGatewayConnected(true)
        await waitForTalkCondition { talkMode.isListening }
        #expect(talkMode.isListening)
        #expect(audioDeactivationCount == 1)
    }

    @Test @MainActor func `native Talk session switch discards old recognition and restarts`() async {
        var audioDeactivationCount = 0
        let talkMode = TalkModeManager(
            allowSimulatorCapture: true,
            audioSessionDeactivationAction: { audioDeactivationCount += 1 })
        talkMode.updateGatewayConnected(true)
        talkMode.setEnabled(true)
        defer { talkMode.stop() }
        await waitForTalkCondition { talkMode.isListening }
        let staleRecognitionGeneration = talkMode._test_recognitionGeneration()
        await talkMode._test_handleTranscript(
            "old session partial",
            isFinal: false,
            pttCaptureId: nil,
            recognitionGeneration: staleRecognitionGeneration)
        #expect(talkMode._test_lastTranscript() == "old session partial")

        talkMode.updateMainSessionKey("agent:main:replacement")

        #expect(talkMode._test_recognitionGeneration() > staleRecognitionGeneration)
        #expect(talkMode._test_lastTranscript().isEmpty)
        await waitForTalkCondition { talkMode.isListening }
        #expect(talkMode.isUsingMainSessionKey("agent:main:replacement"))
        #expect(audioDeactivationCount == 1)
    }

    @Test @MainActor func `session switch cancellation clears finalizer status`() async throws {
        let talkMode = TalkModeManager(allowSimulatorCapture: true)
        let barrier = TalkPreparationBarrier()
        talkMode.updateGatewayConnected(true)
        talkMode._test_setPTTFinalizerHandler {
            talkMode.statusText = "Aborted"
            await barrier.suspendFirstPreparation()
        }
        defer {
            barrier.release()
            talkMode._test_setPTTFinalizerHandler(nil)
            talkMode.stop()
        }

        let start = try await talkMode.beginPushToTalk()
        await talkMode._test_handlePushToTalkTranscript(
            "cancel old session",
            isFinal: false,
            captureId: start.captureId)
        #expect(talkMode.endPushToTalk(captureId: start.captureId).status == "queued")
        await barrier.waitUntilEntered()
        #expect(talkMode.statusText == "Aborted")

        talkMode.updateMainSessionKey("agent:main:replacement")
        barrier.release()
        await waitForTalkCondition { talkMode._test_finishingPushToTalkCaptureId() == nil }

        #expect(talkMode.statusText == "Ready")
    }

    @Test @MainActor func `backgrounding completes PTT once and releases its voice wake lease`() async throws {
        let (talkMode, appModel) = makeTalkModel()
        talkMode.updateGatewayConnected(true)
        defer { appModel.voiceWake.stop() }

        let once = Task { @MainActor in
            await appModel.handleInvoke(talkRequest(id: "once-background", command: .pttOnce))
        }
        await waitForTalkCondition { talkMode._test_activePushToTalkCaptureId() != nil }
        let captureId = try #require(talkMode._test_activePushToTalkCaptureId())
        #expect(appModel._test_pttVoiceWakeLeaseCaptureIds() == [captureId])

        talkMode.suspendForBackground()

        let payload = try await decodeTalkPayload(OpenClawTalkPTTStopPayload.self, from: once.value)
        #expect(payload.captureId == captureId)
        #expect(payload.status == "cancelled")
        #expect(talkMode._test_activePushToTalkCaptureId() == nil)
        #expect(appModel._test_pttVoiceWakeLeaseCaptureIds().isEmpty)
    }

    @Test @MainActor func `background PTT teardown cannot restart Voice Wake`() async throws {
        let (talkMode, appModel) = makeTalkModel()
        talkMode.updateGatewayConnected(true)
        appModel.voiceWake.isEnabled = true
        appModel.voiceWake.isListening = true
        appModel.voiceWake.statusText = "Listening"
        defer { appModel.voiceWake.stop() }

        let startResponse = await appModel.handleInvoke(talkRequest(id: "background-start", command: .pttStart))
        let start = try decodeTalkPayload(OpenClawTalkPTTStartPayload.self, from: startResponse)
        #expect(appModel._test_pttVoiceWakeLeaseCaptureIds() == [start.captureId])

        appModel.setScenePhase(.background)

        #expect(talkMode._test_activePushToTalkCaptureId() == nil)
        #expect(appModel._test_pttVoiceWakeLeaseCaptureIds().isEmpty)
        #expect(appModel.voiceWake._test_isSuppressedForBackground())
        #expect(!appModel.voiceWake._test_isSuppressedByPushToTalk())
        #expect(!appModel.voiceWake.isListening)

        appModel.setScenePhase(.active)
        #expect(!appModel.voiceWake._test_isSuppressedForBackground())
    }

    @Test @MainActor func `background listening preference never preserves active PTT`() async throws {
        let defaults = UserDefaults.standard
        let previous = defaults.object(forKey: "talk.background.enabled")
        defaults.set(true, forKey: "talk.background.enabled")
        defer {
            if let previous {
                defaults.set(previous, forKey: "talk.background.enabled")
            } else {
                defaults.removeObject(forKey: "talk.background.enabled")
            }
        }

        let (talkMode, appModel) = makeTalkModel()
        talkMode.updateGatewayConnected(true)
        defer {
            appModel.setScenePhase(.active)
            talkMode.stop()
        }

        let response = await appModel.handleInvoke(talkRequest(id: "background-pref-start", command: .pttStart))
        let start = try decodeTalkPayload(OpenClawTalkPTTStartPayload.self, from: response)
        #expect(talkMode._test_activePushToTalkCaptureId() == start.captureId)

        appModel.setScenePhase(.background)

        #expect(talkMode._test_activePushToTalkCaptureId() == nil)
        #expect(talkMode._test_pushToTalkCaptureIsIdle())
        #expect(appModel._test_pttVoiceWakeLeaseCaptureIds().isEmpty)
    }

    @Test @MainActor func `background listening preference does not strand an initially gated Talk start`() async {
        let defaults = UserDefaults.standard
        let previous = defaults.object(forKey: "talk.background.enabled")
        defaults.set(true, forKey: "talk.background.enabled")
        defer {
            if let previous {
                defaults.set(previous, forKey: "talk.background.enabled")
            } else {
                defaults.removeObject(forKey: "talk.background.enabled")
            }
        }

        let talkMode = TalkModeManager(allowSimulatorCapture: true)
        let appModel = NodeAppModel(
            talkMode: talkMode,
            audioAdmissionInitiallyAllowed: false)
        talkMode.updateGatewayConnected(true)
        talkMode.setEnabled(true)
        defer {
            appModel.setScenePhase(.active)
            talkMode.stop()
        }
        await waitForTalkCondition { talkMode.statusText == "Paused" }
        #expect(!talkMode.canKeepContinuousTalkActiveInBackground)

        appModel.setScenePhase(.background)
        appModel.setScenePhase(.active)

        await waitForTalkCondition { talkMode.isListening }
        #expect(talkMode.isEnabled)
        #expect(talkMode.isListening)
    }

    @Test @MainActor func `background listening keeps an active continuous transcript turn`() {
        let talkMode = TalkModeManager(allowSimulatorCapture: true)
        talkMode.isEnabled = true
        talkMode._test_setContinuousTranscriptProcessingActive(true)
        defer {
            talkMode._test_setContinuousTranscriptProcessingActive(false)
            talkMode.stop()
        }

        #expect(talkMode.canKeepContinuousTalkActiveInBackground)
        talkMode.suspendForBackground(keepActive: true)
        #expect(talkMode.canKeepContinuousTalkActiveInBackground)

        talkMode.resumeAfterBackground(wasKeptActive: true)
        #expect(talkMode.canKeepContinuousTalkActiveInBackground)
    }

    @Test @MainActor func `background expiry preserves continuous Talk until it stops`() async {
        let defaults = UserDefaults.standard
        let previous = defaults.object(forKey: "talk.background.enabled")
        defaults.set(true, forKey: "talk.background.enabled")
        let (talkMode, appModel) = makeTalkModel()
        talkMode.updateGatewayConnected(true)
        talkMode.isEnabled = true
        talkMode._test_setContinuousTranscriptProcessingActive(true)
        appModel.apply(.connected(GatewaySessionInfo()), to: .node, route: nil)
        defer {
            talkMode.stop()
            appModel.setScenePhase(.active)
            if let previous {
                defaults.set(previous, forKey: "talk.background.enabled")
            } else {
                defaults.removeObject(forKey: "talk.background.enabled")
            }
        }

        appModel.setScenePhase(.background)
        appModel.suppressBackgroundReconnect(reason: "background_grace_timer")

        #expect(!appModel.backgroundReconnectSuppressed)
        #expect(appModel.gatewayConnected)
        #expect(talkMode.isGatewayConnected)
        #expect(talkMode.canKeepContinuousTalkActiveInBackground)

        talkMode.stop()
        appModel.suppressBackgroundReconnect(reason: "node_loop:lease_expired")
        #expect(appModel.backgroundReconnectSuppressed)
        await waitForTalkCondition { !talkMode.isGatewayConnected }
        #expect(!appModel.gatewayConnected)
        #expect(appModel.connection.node == .idle)
    }

    @Test @MainActor func `late finalizer release cannot restart Voice Wake in background`() async throws {
        let (talkMode, appModel) = makeTalkModel()
        let barrier = TalkPreparationBarrier()
        talkMode.updateGatewayConnected(true)
        talkMode._test_setPTTFinalizerHandler { await barrier.suspendFirstPreparation() }
        appModel.voiceWake.isEnabled = true
        appModel.voiceWake.isListening = true
        appModel.voiceWake.statusText = "Listening"
        defer {
            barrier.release()
            talkMode._test_setPTTFinalizerHandler(nil)
            appModel.setScenePhase(.active)
            appModel.voiceWake.stop()
        }

        let startResponse = await appModel.handleInvoke(
            talkRequest(id: "background-finalizer-start", command: .pttStart))
        let start = try decodeTalkPayload(OpenClawTalkPTTStartPayload.self, from: startResponse)
        await talkMode._test_handlePushToTalkTranscript(
            "finish in background",
            isFinal: false,
            captureId: start.captureId)
        let stopResponse = await appModel.handleInvoke(
            talkRequest(id: "background-finalizer-stop", command: .pttStop))
        #expect(try decodeTalkPayload(OpenClawTalkPTTStopPayload.self, from: stopResponse).status == "queued")
        await barrier.waitUntilEntered()

        appModel.setScenePhase(.background)
        #expect(appModel._test_pttVoiceWakeLeaseCaptureIds() == [start.captureId])

        barrier.release()
        await waitForTalkCondition { talkMode._test_finishingPushToTalkCaptureId() == nil }

        #expect(appModel._test_pttVoiceWakeLeaseCaptureIds().isEmpty)
        #expect(!appModel.voiceWake.isListening)
        #expect(appModel.voiceWake.statusText == "Paused")
        #expect(talkMode.statusText == "Paused")
    }

    @Test @MainActor func `idle background blocks a later Talk enable`() async {
        let (talkMode, appModel) = makeTalkModel()
        talkMode.updateGatewayConnected(true)
        defer {
            appModel.setScenePhase(.active)
            talkMode.stop()
        }

        appModel.setScenePhase(.background)
        talkMode.setEnabled(true)
        await waitForTalkCondition { talkMode.statusText == "Paused" }

        #expect(!talkMode.isListening)
        #expect(talkMode.statusText == "Paused")

        appModel.setScenePhase(.active)
        await waitForTalkCondition { talkMode.isListening }
        #expect(talkMode.isEnabled)
        #expect(talkMode.isListening)
    }

    @Test @MainActor func `background to inactive keeps PTT admission closed`() async {
        let (talkMode, appModel) = makeTalkModel()
        talkMode.updateGatewayConnected(true)
        defer {
            appModel.setScenePhase(.active)
            talkMode.stop()
        }

        appModel.setScenePhase(.background)
        appModel.setScenePhase(.inactive)
        let response = await appModel.handleInvoke(
            talkRequest(id: "inactive-ptt-start", command: .pttStart))

        #expect(!response.ok)
        #expect(talkMode._test_activePushToTalkCaptureId() == nil)
        #expect(appModel._test_pttVoiceWakeLeaseCaptureIds().isEmpty)
    }

    @Test @MainActor func `cancelled background timer cannot suppress a replacement background lease`() async {
        let appModel = NodeAppModel(talkMode: TalkModeManager(allowSimulatorCapture: true))
        defer { appModel.setScenePhase(.active) }

        appModel.setScenePhase(.background)
        appModel.setScenePhase(.active)
        appModel.setScenePhase(.background)

        for _ in 0..<8 {
            await Task.yield()
        }

        #expect(appModel.isBackgrounded)
        #expect(!appModel.backgroundReconnectSuppressed)
    }

    @Test @MainActor func `retired foreground health probe cannot reconnect after rebackgrounding`() async throws {
        let firstURL = try #require(URL(string: "ws://127.0.0.1:1"))
        let secondURL = try #require(URL(string: "ws://127.0.0.1:2"))
        let (config, _) = try makeGatewayPair(firstURL: firstURL, secondURL: secondURL)
        let appModel = NodeAppModel(talkMode: TalkModeManager(allowSimulatorCapture: true))
        defer {
            appModel.disconnectGateway()
            appModel.setScenePhase(.active)
        }
        appModel.activeGatewayConnectConfig = config
        appModel.apply(.connected(GatewaySessionInfo()), to: .node, route: nil)
        appModel.apply(.connected(GatewaySessionInfo()), to: .operator, route: nil)

        appModel.setScenePhase(.background)
        try await Task.sleep(for: .milliseconds(3100))
        appModel.setScenePhase(.active)
        appModel.setScenePhase(.background)

        for _ in 0..<80 {
            await Task.yield()
        }

        #expect(appModel.isBackgrounded)
        #expect(appModel.gatewayConnected)
        #expect(appModel.isOperatorGatewayConnected)
        #expect(!appModel._test_hasGatewayLoopTasks().node)
        #expect(!appModel._test_hasGatewayLoopTasks().operator)
    }

    @Test @MainActor func `stale foreground resume cannot reopen Talk after rebackgrounding`() async {
        let (talkMode, appModel) = makeTalkModel()
        let barrier = TalkPreparationBarrier()
        var startResumed = false
        talkMode.updateGatewayConnected(true)
        talkMode._test_setStartEntryHandler {
            await barrier.suspendFirstPreparation()
            startResumed = true
        }
        defer {
            barrier.release()
            talkMode._test_setStartEntryHandler(nil)
            appModel.setScenePhase(.active)
            talkMode.stop()
        }

        appModel.setScenePhase(.background)
        talkMode.setEnabled(true)
        appModel.setScenePhase(.active)
        await barrier.waitUntilEntered()
        appModel.setScenePhase(.background)
        barrier.release()
        await waitForTalkCondition { startResumed }

        #expect(!talkMode.isListening)
        #expect(talkMode.statusText != "Listening")
    }

    @Test @MainActor func `gateway disconnect invalidates a suspended Talk start`() async {
        let talkMode = TalkModeManager(allowSimulatorCapture: true)
        let barrier = TalkPreparationBarrier()
        var startResumed = false
        talkMode.updateGatewayConnected(true)
        talkMode._test_setStartEntryHandler {
            await barrier.suspendFirstPreparation()
            startResumed = true
        }
        defer {
            barrier.release()
            talkMode._test_setStartEntryHandler(nil)
            talkMode.stop()
        }

        talkMode.setEnabled(true)
        await barrier.waitUntilEntered()
        talkMode.updateGatewayConnected(false)
        barrier.release()
        await waitForTalkCondition { startResumed }

        #expect(!talkMode.isListening)
        #expect(talkMode.statusText == "Offline")
    }

    @Test @MainActor func `gateway disconnect cancels manual PTT and releases its lease`() async throws {
        let (talkMode, appModel) = makeTalkModel()
        talkMode.updateGatewayConnected(true)

        let response = await appModel.handleInvoke(
            talkRequest(id: "disconnect-ptt-start", command: .pttStart))
        let start = try decodeTalkPayload(OpenClawTalkPTTStartPayload.self, from: response)
        #expect(appModel._test_pttVoiceWakeLeaseCaptureIds() == [start.captureId])

        talkMode.updateGatewayConnected(false)

        #expect(talkMode._test_activePushToTalkCaptureId() == nil)
        #expect(!talkMode.isPushToTalkActive)
        #expect(appModel._test_pttVoiceWakeLeaseCaptureIds().isEmpty)
    }

    @Test @MainActor func `background invalidates active and queued PTT preparation`() async {
        let (talkMode, appModel) = makeTalkModel()
        let barrier = TalkPreparationBarrier()
        talkMode.updateGatewayConnected(true)
        appModel.testTalkCapturePreparationHandler = { await barrier.suspendFirstPreparation() }
        defer {
            appModel.testTalkCapturePreparationHandler = nil
            appModel.setScenePhase(.active)
            appModel.voiceWake.stop()
        }

        let active = Task { @MainActor in
            await appModel.handleInvoke(talkRequest(id: "background-active", command: .pttStart))
        }
        await barrier.waitUntilEntered()
        let queued = Task { @MainActor in
            await appModel.handleInvoke(talkRequest(id: "background-queued", command: .pttStart))
        }
        await waitForTalkCondition { appModel.talkPreparationWaiters.count == 1 }

        appModel.setScenePhase(.background)
        barrier.release()

        #expect(await active.value.ok == false)
        #expect(await queued.value.ok == false)
        #expect(appModel.talkPreparationWaiters.count == 0)
        #expect(talkMode._test_activePushToTalkCaptureId() == nil)
        #expect(appModel._test_pttVoiceWakeLeaseCaptureIds().isEmpty)
    }

    @Test @MainActor func `stale PTT release cannot clear the active voice wake lease`() {
        let appModel = NodeAppModel(talkMode: TalkModeManager(allowSimulatorCapture: true))
        appModel.voiceWake.isEnabled = true
        appModel.voiceWake.isListening = true
        appModel.voiceWake.statusText = "Listening"

        appModel.acquirePttVoiceWakeLease(for: "capture-a")
        #expect(appModel.isTalkCaptureActive == true)
        appModel.acquirePttVoiceWakeLease(for: "capture-a")
        #expect(appModel.voiceWake._test_isSuppressedByPushToTalk())
        #expect(appModel._test_pttVoiceWakeLeaseCaptureIds() == ["capture-a"])

        appModel.releasePttVoiceWakeLease(for: "stale-capture")
        #expect(appModel.voiceWake._test_isSuppressedByPushToTalk())

        appModel.releasePttVoiceWakeLease(for: "capture-a")
        #expect(!appModel.voiceWake._test_isSuppressedByPushToTalk())
        #expect(appModel.isTalkCaptureActive == false)
        appModel.voiceWake.stop()
    }

    @Test @MainActor func `enabling Voice Wake during standalone PTT remains suppressed`() async {
        let previousEnabled = UserDefaults.standard.object(forKey: VoiceWakePreferences.enabledKey)
        defer {
            if let previousEnabled {
                UserDefaults.standard.set(previousEnabled, forKey: VoiceWakePreferences.enabledKey)
            } else {
                UserDefaults.standard.removeObject(forKey: VoiceWakePreferences.enabledKey)
            }
        }
        let appModel = NodeAppModel(talkMode: TalkModeManager(allowSimulatorCapture: true))
        appModel.acquirePttVoiceWakeLease(for: "standalone-ptt")

        appModel.setVoiceWakeEnabled(true)
        await appModel.voiceWake._test_waitForScheduledStart()

        #expect(appModel.voiceWake.statusText == "Paused")
        #expect(!appModel.voiceWake.isListening)
        #expect(UserDefaults.standard.bool(forKey: VoiceWakePreferences.enabledKey))

        appModel.releasePttVoiceWakeLease(for: "standalone-ptt")
        await appModel.voiceWake._test_waitForScheduledStart()
        #expect(appModel.voiceWake.statusText == "Voice Wake isn’t supported on Simulator")
        appModel.voiceWake.stop()
    }

    @Test @MainActor func `Talk toggle preserves Voice Wake preference and enabled owner state`() async {
        let keys = [VoiceWakePreferences.enabledKey]
        let previousValues = keys.map { ($0, UserDefaults.standard.object(forKey: $0)) }
        for key in keys {
            UserDefaults.standard.set(false, forKey: key)
        }
        let appModel = NodeAppModel(talkMode: TalkModeManager())
        defer {
            appModel.setVoiceWakeEnabled(false)
            appModel.setTalkEnabled(false)
            for (key, previous) in previousValues {
                if let previous {
                    UserDefaults.standard.set(previous, forKey: key)
                } else {
                    UserDefaults.standard.removeObject(forKey: key)
                }
            }
        }

        appModel.setVoiceWakeEnabled(true)
        appModel.setTalkEnabled(true)
        #expect(appModel.talkMode.isEnabled)
        #expect(appModel.voiceWake.isEnabled)
        #expect(appModel.voiceWake.statusText == "Paused")
        #expect(UserDefaults.standard.bool(forKey: VoiceWakePreferences.enabledKey))

        appModel.setTalkEnabled(false)
        await appModel.voiceWake._test_waitForScheduledStart()
        #expect(!appModel.talkMode.isEnabled)
        #expect(appModel.voiceWake.isEnabled)
        #expect(UserDefaults.standard.bool(forKey: VoiceWakePreferences.enabledKey))
        // Talk's on/off belongs to the running app; nothing is stored for the next launch.
        #expect(UserDefaults.standard.object(forKey: "talk.enabled") == nil)
    }

    @Test @MainActor func `voice note start cannot race an acquired PTT lease`() async {
        let capture = MockVoiceNoteAudioCapture()
        let recorder = OpenClawVoiceNoteRecorder(capture: capture)
        let appModel = NodeAppModel(
            talkMode: TalkModeManager(allowSimulatorCapture: true),
            voiceNoteRecorder: recorder)
        appModel.acquirePttVoiceWakeLease(for: "voice-note-race")

        #expect(await recorder.start() == false)
        #expect(recorder.isRecording == false)
        #expect(capture.permissionRequestCount == 0)

        appModel.releasePttVoiceWakeLease(for: "voice-note-race")
    }

    @Test @MainActor func `voice note cannot start after the app backgrounds`() async {
        let capture = MockVoiceNoteAudioCapture()
        let recorder = OpenClawVoiceNoteRecorder(capture: capture)
        let appModel = NodeAppModel(voiceNoteRecorder: recorder)
        defer { appModel.setScenePhase(.active) }

        appModel.setScenePhase(.background)

        #expect(await recorder.start() == false)
        #expect(!recorder.isRecording)
        #expect(capture.permissionRequestCount == 0)
        #expect(recorder.errorMessage == "Another feature is using the microphone.")
    }

    @Test @MainActor func `voice note cannot start during PTT preparation`() async {
        let capture = MockVoiceNoteAudioCapture()
        let recorder = OpenClawVoiceNoteRecorder(capture: capture)
        let talkMode = TalkModeManager(allowSimulatorCapture: true)
        let appModel = NodeAppModel(talkMode: talkMode, voiceNoteRecorder: recorder)
        let barrier = TalkPreparationBarrier()
        talkMode.updateGatewayConnected(true)
        appModel.testTalkCapturePreparationHandler = { await barrier.suspendFirstPreparation() }
        defer {
            barrier.release()
            appModel.testTalkCapturePreparationHandler = nil
            _ = talkMode.cancelPushToTalk(expectedTranscriptionOnly: false)
        }

        let start = Task { @MainActor in
            await appModel.handleInvoke(talkRequest(id: "voice-note-preparation", command: .pttStart))
        }
        await barrier.waitUntilEntered()

        #expect(await recorder.start() == false)
        #expect(!recorder.isRecording)
        #expect(capture.permissionRequestCount == 0)

        barrier.release()
        _ = await start.value
    }

    @Test @MainActor func `audio camera clip cannot overlap PTT ownership`() async throws {
        let camera = RecordingCameraService()
        let appModel = NodeAppModel(
            camera: camera,
            talkMode: TalkModeManager(allowSimulatorCapture: true))
        appModel.acquirePttVoiceWakeLease(for: "camera-audio-ptt")
        defer { appModel.releasePttVoiceWakeLease(for: "camera-audio-ptt") }
        let params = try JSONEncoder().encode(OpenClawCameraClipParams(includeAudio: true))
        let request = try BridgeInvokeRequest(
            id: "camera-audio-during-ptt",
            command: OpenClawCameraCommand.clip.rawValue,
            paramsJSON: #require(String(data: params, encoding: .utf8)))

        let response = await appModel.handleInvoke(request)

        #expect(!response.ok)
        #expect(response.error?.message.contains("Finish the active audio capture") == true)
        #expect(await camera.clipCallCount() == 0)
    }

    @Test @MainActor func `camera audio ownership blocks PTT and continuous Talk`() async throws {
        let barrier = TalkPreparationBarrier()
        let talkMode = TalkModeManager(allowSimulatorCapture: true)
        let voiceNoteCapture = MockVoiceNoteAudioCapture()
        let voiceNoteRecorder = OpenClawVoiceNoteRecorder(capture: voiceNoteCapture)
        let appModel = NodeAppModel(
            camera: BlockingAudioCameraService(barrier: barrier),
            talkMode: talkMode,
            voiceNoteRecorder: voiceNoteRecorder)
        talkMode.updateGatewayConnected(true)
        defer {
            barrier.release()
            talkMode.stop()
        }
        let params = try JSONEncoder().encode(OpenClawCameraClipParams(includeAudio: true))
        let clipRequest = try BridgeInvokeRequest(
            id: "blocking-camera-audio",
            command: OpenClawCameraCommand.clip.rawValue,
            paramsJSON: #require(String(data: params, encoding: .utf8)))
        let clip = Task { @MainActor in await appModel.handleInvoke(clipRequest) }
        await barrier.waitUntilEntered()

        let ptt = await appModel.handleInvoke(
            talkRequest(id: "ptt-during-camera-audio", command: .pttStart))
        appModel.setTalkEnabled(true)
        let voiceNoteStarted = await voiceNoteRecorder.start()

        #expect(!ptt.ok)
        #expect(ptt.error?.message.contains("active audio capture") == true)
        #expect(!talkMode.isEnabled)
        #expect(talkMode.statusText == "Finish the active audio capture first")
        #expect(!voiceNoteStarted)
        #expect(voiceNoteCapture.permissionRequestCount == 0)
        #expect(voiceNoteRecorder.errorMessage == "Another feature is using the microphone.")

        barrier.release()
        #expect(await clip.value.ok)
    }

    @Test @MainActor func `screen audio ownership blocks PTT`() async throws {
        let barrier = TalkPreparationBarrier()
        let talkMode = TalkModeManager(allowSimulatorCapture: true)
        let appModel = NodeAppModel(
            screenRecorder: BlockingAudioScreenRecorder(barrier: barrier),
            talkMode: talkMode)
        talkMode.updateGatewayConnected(true)
        defer {
            barrier.release()
            talkMode.stop()
        }
        let params = try JSONEncoder().encode(OpenClawScreenRecordParams(includeAudio: true))
        let recordRequest = try BridgeInvokeRequest(
            id: "blocking-screen-audio",
            command: OpenClawScreenCommand.record.rawValue,
            paramsJSON: #require(String(data: params, encoding: .utf8)))
        let recording = Task { @MainActor in await appModel.handleInvoke(recordRequest) }
        await barrier.waitUntilEntered()

        let ptt = await appModel.handleInvoke(
            talkRequest(id: "ptt-during-screen-audio", command: .pttStart))

        #expect(!ptt.ok)
        #expect(ptt.error?.message.contains("active audio capture") == true)

        barrier.release()
        #expect(await recording.value.ok)
    }

    @Test @MainActor func `screen recording stays single flight across audio modes`() async throws {
        for (firstIncludesAudio, secondIncludesAudio) in [(false, true), (true, false)] {
            let barrier = TalkPreparationBarrier()
            let recorder = BlockingAudioScreenRecorder(barrier: barrier)
            let appModel = NodeAppModel(screenRecorder: recorder)
            let firstParams = try JSONEncoder().encode(
                OpenClawScreenRecordParams(includeAudio: firstIncludesAudio))
            let secondParams = try JSONEncoder().encode(
                OpenClawScreenRecordParams(includeAudio: secondIncludesAudio))
            let firstRequest = try BridgeInvokeRequest(
                id: "screen-first-\(firstIncludesAudio)",
                command: OpenClawScreenCommand.record.rawValue,
                paramsJSON: #require(String(data: firstParams, encoding: .utf8)))
            let secondRequest = try BridgeInvokeRequest(
                id: "screen-second-\(secondIncludesAudio)",
                command: OpenClawScreenCommand.record.rawValue,
                paramsJSON: #require(String(data: secondParams, encoding: .utf8)))

            let first = Task { @MainActor in await appModel.handleInvoke(firstRequest) }
            await barrier.waitUntilEntered()
            #expect(appModel.screenRecordActive)

            let second = await appModel.handleInvoke(secondRequest)

            #expect(!second.ok)
            #expect(second.error?.message.contains("screen recording already active") == true)
            #expect(await recorder.recordCallCount() == 1)
            #expect(appModel.screenRecordActive)

            barrier.release()
            #expect(await first.value.ok)
            #expect(!appModel.screenRecordActive)
        }
    }

    @Test @MainActor func `background cancels camera audio capture and retains suppression until exit`() async throws {
        let barrier = TalkPreparationBarrier()
        let appModel = NodeAppModel(camera: BlockingAudioCameraService(barrier: barrier))
        defer {
            barrier.release()
            appModel.setScenePhase(.active)
        }
        appModel.voiceWake.isEnabled = true
        appModel.voiceWake.statusText = "Listening"
        let params = try JSONEncoder().encode(OpenClawCameraClipParams(includeAudio: true))
        let request = try BridgeInvokeRequest(
            id: "background-camera-audio",
            command: OpenClawCameraCommand.clip.rawValue,
            paramsJSON: #require(String(data: params, encoding: .utf8)))
        let capture = Task { @MainActor in await appModel.handleInvoke(request) }
        await barrier.waitUntilEntered()

        appModel.setScenePhase(.background)
        #expect(appModel.voiceWake._test_isSuppressedForAuxiliaryAudio())
        barrier.release()

        #expect(await capture.value.ok == false)
        #expect(!appModel.voiceWake._test_isSuppressedForAuxiliaryAudio())
        #expect(appModel.voiceWake._test_isSuppressedForBackground())
    }

    @Test @MainActor func `background cancels audio free screen capture`() async throws {
        let barrier = TalkPreparationBarrier()
        let appModel = NodeAppModel(screenRecorder: BlockingAudioScreenRecorder(barrier: barrier))
        defer {
            barrier.release()
            appModel.setScenePhase(.active)
        }
        let params = try JSONEncoder().encode(OpenClawScreenRecordParams(includeAudio: false))
        let request = try BridgeInvokeRequest(
            id: "background-screen-no-audio",
            command: OpenClawScreenCommand.record.rawValue,
            paramsJSON: #require(String(data: params, encoding: .utf8)))
        let capture = Task { @MainActor in await appModel.handleInvoke(request) }
        await barrier.waitUntilEntered()

        appModel.setScenePhase(.background)
        barrier.release()

        #expect(await capture.value.ok == false)
        #expect(!appModel.screenRecordActive)
    }

    @Test @MainActor func `cancelled screen capture deletes a late output file`() async throws {
        let barrier = TalkPreparationBarrier()
        let outputURL = FileManager.default.temporaryDirectory
            .appendingPathComponent("late-cancelled-screen-\(UUID().uuidString).mp4")
        defer { try? FileManager.default.removeItem(at: outputURL) }
        let appModel = NodeAppModel(
            screenRecorder: CancellationIgnoringScreenRecorder(
                barrier: barrier,
                outputURL: outputURL))
        defer {
            barrier.release()
            appModel.setScenePhase(.active)
        }
        let params = try JSONEncoder().encode(OpenClawScreenRecordParams(includeAudio: false))
        let request = try BridgeInvokeRequest(
            id: "late-cancelled-screen",
            command: OpenClawScreenCommand.record.rawValue,
            paramsJSON: #require(String(data: params, encoding: .utf8)))
        let capture = Task { @MainActor in await appModel.handleInvoke(request) }
        await barrier.waitUntilEntered()

        appModel.setScenePhase(.background)
        barrier.release()

        #expect(await capture.value.ok == false)
        #expect(!FileManager.default.fileExists(atPath: outputURL.path))
        #expect(!appModel.screenRecordActive)
    }

    @Test @MainActor func `late watch snapshot is repaired after gateway switch`() async throws {
        NodeAppModel._test_resetPersistedWatchExecApprovalBridgeState()
        defer { NodeAppModel._test_resetPersistedWatchExecApprovalBridgeState() }
        let watchService = MockWatchMessagingService()
        let gate = WatchSnapshotSendGate()
        var shouldBlockNextSnapshot = true
        watchService.syncExecApprovalSnapshotHandler = { _ in
            if shouldBlockNextSnapshot {
                shouldBlockNextSnapshot = false
                await gate.wait()
            }
            return watchService.nextSendResult
        }
        let appModel = NodeAppModel(watchMessagingService: watchService)
        defer { appModel.disconnectGateway() }
        let (gatewayA, gatewayB) = try makeGatewayPair(
            firstURL: #require(URL(string: "wss://127.0.0.1:1")),
            firstStableID: "watch-route-a",
            secondURL: #require(URL(string: "wss://127.0.0.1:2")),
            secondStableID: "watch-route-b")

        appModel.applyGatewayConnectConfig(gatewayA)
        try appModel._test_presentExecApprovalPrompt(#require(
            NodeAppModel._test_makeExecApprovalPrompt(
                id: "approval-route-a",
                gatewayStableID: gatewayA.effectiveStableID,
                commandText: "route A",
                allowedDecisions: ["deny"],
                host: nil,
                agentId: nil,
                expiresAtMs: nil)))
        while await !(gate.hasStarted()) {
            await Task.yield()
        }

        appModel.applyGatewayConnectConfig(gatewayB)
        try appModel._test_presentExecApprovalPrompt(#require(
            NodeAppModel._test_makeExecApprovalPrompt(
                id: "approval-route-b",
                gatewayStableID: gatewayB.effectiveStableID,
                commandText: "route B",
                allowedDecisions: ["deny"],
                host: nil,
                agentId: nil,
                expiresAtMs: nil)))
        await gate.resume()

        for _ in 0..<1000
            where watchService.sentExecApprovalSnapshots.count < 3
            || watchService.lastSentExecApprovalSnapshot?.approvals.first?.gatewayStableID
            != gatewayB.effectiveStableID
        {
            await Task.yield()
        }
        #expect(watchService.sentExecApprovalSnapshots.count >= 3)
        #expect(watchService.lastSentExecApprovalSnapshot?.approvals.map(\.gatewayStableID) == [
            gatewayB.effectiveStableID,
        ])
    }

    @Test @MainActor func `dismiss pending exec approval prompt by id leaves different prompt visible`() throws {
        let appModel = NodeAppModel()
        configureMockApprovalRoute(appModel)
        try appModel._test_presentExecApprovalPrompt(
            #require(
                NodeAppModel._test_makeExecApprovalPrompt(
                    id: "approval-active",
                    commandText: "echo keep",
                    agentId: nil,
                    expiresAtMs: 1)))

        appModel.dismissPendingExecApprovalPrompt(approvalId: "approval-stale")

        let prompt = try #require(appModel.pendingExecApprovalPrompt)
        #expect(prompt.id == "approval-active")
    }

    @Test @MainActor func `watch routes login review to the phone and drops stale allows`() async throws {
        let (watchService, appModel) = makeWatchModel()
        configureMockApprovalRoute(appModel)
        let prompt = try #require(NodeAppModel._test_makeExecApprovalPrompt(
            id: "login-watch",
            commandText: "/bin/sh -lc 'echo ok'",
            warningText: ExecLoginReview.warning,
            expiresAtMs: 4_000_000_000_000))
        appModel._test_presentExecApprovalPrompt(prompt)
        let published = await waitForMainActorWork {
            watchService.lastSentExecApprovalPrompt?.approval.id == prompt.id
        }
        try #require(published)
        let item = try #require(watchService.lastSentExecApprovalPrompt?.approval)
        #expect(item.allowedDecisions == [.deny])
        #expect(item.warningText?.contains("iPhone") == true)
        appModel._test_setExecApprovalResolutionFailureHandler { _, _, _ in
            Issue.record("sent an unreviewed Watch decision")
            return "unexpected"
        }
        let consumed = await appModel.handleWatchExecApprovalResolve(WatchExecApprovalResolveEvent(
            replyId: "old-login-watch",
            approvalId: prompt.id,
            gatewayStableID: prompt.gatewayStableID,
            decision: .allowOnce,
            sentAtMs: 123,
            transport: "test"))
        #expect(consumed)
        #expect(appModel.pendingExecApprovalPrompt?.id == prompt.id)
    }

    @Test @MainActor func `presenting exec approval prompt syncs watch prompt`() async throws {
        let (watchService, appModel) = makeWatchModel()
        configureMockApprovalRoute(appModel)
        let prompt = try #require(
            NodeAppModel._test_makeExecApprovalPrompt(
                id: "approval-watch-sync",
                commandText: "npm publish",
                warningText: "Publishes a package",
                nodeId: "node-1",
                expiresAtMs: 1234))

        appModel._test_presentExecApprovalPrompt(prompt)
        let promptPublished = await waitForMainActorWork {
            watchService.lastSentExecApprovalPrompt?.approval.id == "approval-watch-sync"
        }
        try #require(promptPublished)

        let sent = try #require(watchService.lastSentExecApprovalPrompt)
        #expect(sent.approval.id == "approval-watch-sync")
        #expect(sent.approval.allowedDecisions == [.allowOnce, .deny])
        #expect(sent.approval.warningText == "Publishes a package")
        #expect(sent.approval.host == "gateway")
        #expect(sent.approval.risk == nil)
        #expect(sent.resetResolutionAttemptId == nil)
    }

    @Test @MainActor func `watch exec approval snapshot request publishes cached approvals in background`() async throws {
        NodeAppModel._test_resetPersistedWatchExecApprovalBridgeState()
        defer { NodeAppModel._test_resetPersistedWatchExecApprovalBridgeState() }
        let (watchService, appModel) = makeWatchModel(
            notificationCenter: MockBootstrapNotificationCenter())
        configureMockApprovalRoute(appModel)
        let (snapshotEvents, snapshotEventContinuation) = AsyncStream.makeStream(
            of: OpenClawWatchExecApprovalSnapshotMessage.self)
        defer { snapshotEventContinuation.finish() }
        watchService.syncExecApprovalSnapshotHandler = { message in
            snapshotEventContinuation.yield(message)
            return watchService.nextSendResult
        }
        var snapshots = snapshotEvents.makeAsyncIterator()
        let futureExpiryMs = Int64(Date().timeIntervalSince1970 * 1000) + 60000
        try appModel._test_presentExecApprovalPrompt(
            #require(
                NodeAppModel._test_makeExecApprovalPrompt(
                    id: "approval-watch-snapshot",
                    commandText: "echo from watch",
                    agentId: nil,
                    expiresAtMs: futureExpiryMs)))
        appModel._test_setUnifiedExecApprovalGetResponse(makePendingExecApprovalJSON(
            "approval-watch-snapshot",
            commandText: "echo from watch",
            agentID: nil))
        let initialSnapshot = try #require(await snapshots.next())
        #expect(initialSnapshot.requestId == nil)
        #expect(initialSnapshot.approvals.map(\.id) == ["approval-watch-snapshot"])

        appModel.setScenePhase(.background)
        watchService.emitExecApprovalSnapshotRequest(
            makeWatchApprovalSnapshotRequest("snapshot-1", sentAt: 111))
        let snapshot = try #require(await snapshots.next())
        #expect(snapshot.approvals.map(\.id) == ["approval-watch-snapshot"])
        #expect(snapshot.requestId == "snapshot-1")
        #expect(snapshot.requestGatewayStableID == "test-gateway")
    }

    @Test @MainActor func `foreground watch snapshot acknowledgment requires canonical readback`() async throws {
        NodeAppModel._test_resetPersistedWatchExecApprovalBridgeState()
        defer { NodeAppModel._test_resetPersistedWatchExecApprovalBridgeState() }
        let (watchService, appModel) = makeWatchModel(
            notificationCenter: MockBootstrapNotificationCenter())
        configureMockApprovalRoute(appModel)
        let futureExpiryMs = Int64(Date().timeIntervalSince1970 * 1000) + 60000
        try appModel._test_presentExecApprovalPrompt(
            #require(
                NodeAppModel._test_makeExecApprovalPrompt(
                    id: "approval-watch-foreground",
                    commandText: "echo foreground",
                    agentId: nil,
                    expiresAtMs: futureExpiryMs)))
        let canonicalResponse = makePendingExecApprovalJSON(
            "approval-watch-foreground",
            commandText: "echo foreground",
            agentID: nil)
        let initialSnapshotPublished = await waitForMainActorWork {
            watchService.sentExecApprovalSnapshots.contains { snapshot in
                snapshot.requestId == nil &&
                    snapshot.approvals.map(\.id) == ["approval-watch-foreground"]
            }
        }
        try #require(initialSnapshotPublished)
        watchService.lastSentExecApprovalSnapshot = nil
        let snapshotCountBeforeMatchingRequest = watchService.sentExecApprovalSnapshots.count

        appModel._test_setExecApprovalPromptFetchFailure("gateway unavailable")
        await appModel._test_refreshWatchExecApprovalSnapshotOnDemand(
            makeWatchApprovalSnapshotRequest("snapshot-foreground-failed", sentAt: 221))
        #expect(watchService.sentExecApprovalSnapshots.count == snapshotCountBeforeMatchingRequest)

        appModel._test_setUnifiedExecApprovalGetResponse(canonicalResponse)
        await appModel._test_refreshWatchExecApprovalSnapshotOnDemand(
            makeWatchApprovalSnapshotRequest("snapshot-foreground", sentAt: 222))
        let matchingSnapshotPublished = await waitForMainActorWork {
            watchService.sentExecApprovalSnapshots.dropFirst(snapshotCountBeforeMatchingRequest).contains { snapshot in
                snapshot.requestId == "snapshot-foreground" &&
                    snapshot.requestGatewayStableID == "test-gateway"
            }
        }
        try #require(matchingSnapshotPublished)
        let matchingSnapshot = try #require(watchService.sentExecApprovalSnapshots
            .dropFirst(snapshotCountBeforeMatchingRequest)
            .first { $0.requestId == "snapshot-foreground" })

        #expect(matchingSnapshot.approvals.map(\.id) == [
            "approval-watch-foreground",
        ])
        #expect(matchingSnapshot.requestId == "snapshot-foreground")
        #expect(matchingSnapshot.requestGatewayStableID == "test-gateway")

        watchService.lastSentExecApprovalSnapshot = nil
        let snapshotCountBeforeWrongOwnerRequest = watchService.sentExecApprovalSnapshots.count
        watchService.emitExecApprovalSnapshotRequest(
            makeWatchApprovalSnapshotRequest(
                "snapshot-wrong-owner",
                gateway: "other-gateway",
                sentAt: 223))
        let uncorrelatedSnapshotPublished = await waitForMainActorWork {
            watchService.sentExecApprovalSnapshots.dropFirst(snapshotCountBeforeWrongOwnerRequest)
                .contains { snapshot in
                    snapshot.requestId == nil && snapshot.requestGatewayStableID == nil
                }
        }
        try #require(uncorrelatedSnapshotPublished)
        let uncorrelatedSnapshot = try #require(watchService.sentExecApprovalSnapshots
            .dropFirst(snapshotCountBeforeWrongOwnerRequest)
            .first { $0.requestId == nil && $0.requestGatewayStableID == nil })
        #expect(uncorrelatedSnapshot.requestId == nil)
        #expect(uncorrelatedSnapshot.requestGatewayStableID == nil)
    }

    @Test @MainActor func `unknown held attempt stays frozen after pending readback`() async throws {
        NodeAppModel._test_resetPersistedWatchExecApprovalBridgeState()
        defer { NodeAppModel._test_resetPersistedWatchExecApprovalBridgeState() }
        let (watchService, appModel) = makeWatchModel(
            notificationCenter: MockBootstrapNotificationCenter())
        configureMockApprovalRoute(appModel)
        let approvalID = "approval-held-pending"
        let resolutionAttemptID = "attempt-e\u{0301}-\u{0085}"
        appModel._test_setUnifiedExecApprovalGetResponse(makePendingExecApprovalJSON(approvalID))

        await appModel._test_refreshWatchExecApprovalSnapshotOnDemand(
            makeWatchApprovalSnapshotRequest(
                "snapshot-held-pending",
                held: [WatchExecApprovalSnapshotRequestItem(
                    approvalId: approvalID,
                    activeResolutionAttemptId: resolutionAttemptID)],
                sentAt: 225))

        let snapshot = try #require(watchService.lastSentExecApprovalSnapshot)
        #expect(snapshot.requestId == "snapshot-held-pending")
        #expect(snapshot.approvals.map(\.id) == [approvalID])
        #expect(!watchService.sentExecApprovalPrompts.contains {
            $0.approval.id == approvalID && $0.resetResolutionAttemptId != nil
        })
    }

    @Test @MainActor func `failed held approval readback sends no request snapshot`() async {
        NodeAppModel._test_resetPersistedWatchExecApprovalBridgeState()
        defer { NodeAppModel._test_resetPersistedWatchExecApprovalBridgeState() }
        let (watchService, appModel) = makeWatchModel(
            notificationCenter: MockBootstrapNotificationCenter())
        configureMockApprovalRoute(appModel)
        appModel._test_setUnifiedExecApprovalGetResponse(#"{"invalid":true}"#)
        let snapshotCount = watchService.sentExecApprovalSnapshots.count

        await appModel._test_refreshWatchExecApprovalSnapshotOnDemand(
            makeWatchApprovalSnapshotRequest(
                "snapshot-readback-failed",
                held: [WatchExecApprovalSnapshotRequestItem(
                    approvalId: "approval-watch-readback-failure",
                    activeResolutionAttemptId: nil)],
                sentAt: 225))

        #expect(watchService.sentExecApprovalSnapshots.count == snapshotCount)
    }

    @Test @MainActor func `watch refresh classifies every held approval before acknowledging`() async throws {
        NodeAppModel._test_resetPersistedWatchExecApprovalBridgeState()
        defer { NodeAppModel._test_resetPersistedWatchExecApprovalBridgeState() }
        let (watchService, appModel) = makeWatchModel(
            notificationCenter: MockBootstrapNotificationCenter())
        configureMockApprovalRoute(appModel)
        let approvalIDs = ["approval-held-b", "approval-held-a"]
        appModel._test_setUnifiedExecApprovalGetResponses(approvalIDs.map {
            (approvalID: $0, json: makePendingExecApprovalJSON($0))
        })

        await appModel._test_refreshWatchExecApprovalSnapshotOnDemand(
            makeWatchApprovalSnapshotRequest(
                "snapshot-held-all",
                held: approvalIDs.map {
                    WatchExecApprovalSnapshotRequestItem(
                        approvalId: $0,
                        activeResolutionAttemptId: nil)
                },
                sentAt: 226))

        let snapshot = try #require(watchService.lastSentExecApprovalSnapshot)
        #expect(snapshot.requestId == "snapshot-held-all")
        #expect(snapshot.approvals.map(\.id) == approvalIDs.sorted())
    }

    @Test @MainActor func `watch readback classifies cached persisted and held approvals once in owner order`()
        async throws
    {
        NodeAppModel._test_resetPersistedWatchExecApprovalBridgeState()
        defer { NodeAppModel._test_resetPersistedWatchExecApprovalBridgeState() }
        NodeAppModel._test_setPersistedWatchExecApprovalBridgeStateJSON(#"""
        {
          "approvals": [],
          "pendingApprovalReadbacks": [{
            "approvalId": "approval-persisted-owner",
            "gatewayStableID": "test-gateway"
          }]
        }
        """#)
        let (watchService, appModel) = makeWatchModel(
            notificationCenter: MockBootstrapNotificationCenter())
        configureMockApprovalRoute(appModel)
        try appModel._test_presentExecApprovalPrompt(#require(
            NodeAppModel._test_makeExecApprovalPrompt(
                id: "approval-cached-owner",
                commandText: "echo cached",
                expiresAtMs: 4_000_000_000_000)))

        let expectedApprovalIDs = [
            "approval-cached-owner",
            "approval-persisted-owner",
            "approval-held-owner",
        ]
        let probe = WatchApprovalReadbackProbe()
        appModel._test_setUnifiedExecApprovalGetResponses(
            expectedApprovalIDs.map {
                (approvalID: $0, json: makePendingExecApprovalJSON($0))
            },
            beforeResponse: { approvalID in
                await probe.record(approvalID)
            })

        await appModel._test_refreshWatchExecApprovalSnapshotOnDemand(
            makeWatchApprovalSnapshotRequest(
                "snapshot-canonical-owner-order",
                held: [WatchExecApprovalSnapshotRequestItem(
                    approvalId: "approval-held-owner",
                    activeResolutionAttemptId: nil)],
                sentAt: 226))

        #expect(await probe.snapshot() == expectedApprovalIDs)
        let snapshot = try #require(watchService.sentExecApprovalSnapshots.first {
            $0.requestId == "snapshot-canonical-owner-order"
        })
        #expect(snapshot.requestId == "snapshot-canonical-owner-order")
        #expect(snapshot.requestGatewayStableID == "test-gateway")
        #expect(snapshot.approvals.map(\.id) == expectedApprovalIDs.sorted())
        #expect(appModel._test_pendingPersistedExecApprovalReadbacks().isEmpty)
    }

    @Test @MainActor func `canonical watch refresh does not acknowledge byte distinct owner`() async throws {
        NodeAppModel._test_resetPersistedWatchExecApprovalBridgeState()
        defer { NodeAppModel._test_resetPersistedWatchExecApprovalBridgeState() }
        let composedGatewayID = "gateway-\u{00E9}"
        let decomposedGatewayID = "gateway-e\u{0301}"
        #expect(composedGatewayID == decomposedGatewayID)
        #expect(GatewayStableIdentifier.key(composedGatewayID) !=
            GatewayStableIdentifier.key(decomposedGatewayID))
        let (watchService, appModel) = makeWatchModel(
            notificationCenter: MockBootstrapNotificationCenter())
        configureMockApprovalRoute(appModel, stableID: composedGatewayID)
        try appModel._test_presentExecApprovalPrompt(#require(
            NodeAppModel._test_makeExecApprovalPrompt(
                id: "approval-watch-exact-owner",
                gatewayStableID: composedGatewayID,
                commandText: "echo exact owner",
                expiresAtMs: 4_000_000_000_000)))
        appModel._test_setUnifiedExecApprovalGetResponse(makePendingExecApprovalJSON(
            "approval-watch-exact-owner",
            commandText: "echo exact owner"))
        try await TestWait.observed("initial Watch approval snapshot") {
            watchService.lastSentExecApprovalSnapshot != nil
        }
        let snapshotCount = watchService.sentExecApprovalSnapshots.count

        watchService.emitExecApprovalSnapshotRequest(
            makeWatchApprovalSnapshotRequest(
                "snapshot-byte-distinct-owner",
                gateway: decomposedGatewayID,
                sentAt: 227))
        try await TestWait.observed("Watch snapshot for byte-distinct owner") {
            watchService.sentExecApprovalSnapshots.count > snapshotCount
        }

        let snapshot = try #require(watchService.sentExecApprovalSnapshots.last)
        #expect(snapshot.approvals.map(\.id) == ["approval-watch-exact-owner"])
        #expect(snapshot.requestId == nil)
        #expect(snapshot.requestGatewayStableID == nil)
        #expect(try Array(#require(snapshot.gatewayStableID).utf8) == Array(composedGatewayID.utf8))
    }

    @Test @MainActor func `not found canonical watch refresh acknowledges request`() async throws {
        NodeAppModel._test_resetPersistedWatchExecApprovalBridgeState()
        defer { NodeAppModel._test_resetPersistedWatchExecApprovalBridgeState() }
        let (watchService, appModel) = makeWatchModel(
            notificationCenter: MockBootstrapNotificationCenter())
        configureMockApprovalRoute(appModel)
        try appModel._test_presentExecApprovalPrompt(#require(
            NodeAppModel._test_makeExecApprovalPrompt(
                id: "approval-watch-not-found",
                commandText: "echo cached",
                expiresAtMs: 4_000_000_000_000)))
        appModel._test_setExecApprovalPromptFetchStale()
        try await TestWait.observed("initial Watch approval snapshot") {
            watchService.lastSentExecApprovalSnapshot != nil
        }

        watchService.emitExecApprovalSnapshotRequest(
            makeWatchApprovalSnapshotRequest("snapshot-not-found", sentAt: 226))
        try await TestWait.observed("Watch acknowledgment after not-found readback") {
            watchService.lastSentExecApprovalSnapshot?.requestId == "snapshot-not-found"
        }

        #expect(watchService.lastSentExecApprovalSnapshot?.approvals.isEmpty == true)
        #expect(watchService.lastSentExecApprovalExpired?.approvalId == "approval-watch-not-found")
        #expect(watchService.lastSentExecApprovalExpired?.reason == .notFound)
    }

    @Test @MainActor func `foreground watch snapshot acknowledgment follows canonical readback`() async throws {
        NodeAppModel._test_resetPersistedWatchExecApprovalBridgeState()
        defer { NodeAppModel._test_resetPersistedWatchExecApprovalBridgeState() }
        let (watchService, appModel) = makeWatchModel(
            notificationCenter: MockBootstrapNotificationCenter())
        configureMockApprovalRoute(appModel)
        try appModel._test_presentExecApprovalPrompt(#require(
            NodeAppModel._test_makeExecApprovalPrompt(
                id: "approval-watch-stale-cache",
                commandText: "echo stale",
                expiresAtMs: 4_000_000_000_000)))
        appModel._test_setUnifiedExecApprovalGetResponse(makeDeniedExecApprovalJSON(
            "approval-watch-stale-cache",
            commandText: "echo stale",
            expiresAtMs: 4_000_000_000_000))
        watchService.lastSentExecApprovalSnapshot = nil

        watchService.emitExecApprovalSnapshotRequest(
            makeWatchApprovalSnapshotRequest("snapshot-canonical", sentAt: 224))
        try await TestWait.observed("Watch acknowledgment after canonical readback") {
            watchService.lastSentExecApprovalSnapshot?.requestId == "snapshot-canonical" &&
                watchService.lastSentExecApprovalSnapshot?.approvals.isEmpty == true &&
                watchService.lastSentExecApprovalResolved?.approvalId == "approval-watch-stale-cache"
        }

        #expect(watchService.lastSentExecApprovalSnapshot?.approvals.isEmpty == true)
        #expect(watchService.lastSentExecApprovalResolved?.approvalId == "approval-watch-stale-cache")
        #expect(watchService.lastSentExecApprovalResolved?.decision == .deny)
    }

    @Test @MainActor func `watch approval cache miss reports canonical terminal readback`() async {
        NodeAppModel._test_resetPersistedWatchExecApprovalBridgeState()
        defer { NodeAppModel._test_resetPersistedWatchExecApprovalBridgeState() }
        let (watchService, appModel) = makeWatchModel(
            notificationCenter: MockBootstrapNotificationCenter())
        configureMockApprovalRoute(appModel)
        appModel._test_setUnifiedExecApprovalGetResponse(makeDeniedExecApprovalJSON(
            "approval-watch-terminal-readback",
            commandText: "echo guarded"))

        let handled = await appModel.handleWatchExecApprovalResolve(
            WatchExecApprovalResolveEvent(
                replyId: "watch-terminal-readback",
                approvalId: "approval-watch-terminal-readback",
                gatewayStableID: "test-gateway",
                decision: .allowOnce,
                sentAtMs: 123,
                transport: "test"))

        #expect(handled)
        #expect(watchService.lastSentExecApprovalResolved?.approvalId ==
            "approval-watch-terminal-readback")
        #expect(watchService.lastSentExecApprovalResolved?.decision == .deny)
        #expect(watchService.lastSentExecApprovalResolved?.source == "another-reviewer")
        #expect(watchService.lastSentExecApprovalExpired == nil)
    }

    @Test @MainActor func `watch approval cache miss reports canonical pending readback`() async throws {
        NodeAppModel._test_resetPersistedWatchExecApprovalBridgeState()
        defer { NodeAppModel._test_resetPersistedWatchExecApprovalBridgeState() }
        let (watchService, appModel) = makeWatchModel(
            notificationCenter: MockBootstrapNotificationCenter())
        configureMockApprovalRoute(appModel)
        appModel._test_setUnifiedExecApprovalGetResponse(makePendingExecApprovalJSON(
            "approval-watch-pending-readback",
            commandText: "echo guarded",
            warningText: "Review this command",
            allowedDecisions: [.deny]))

        let handled = await appModel.handleWatchExecApprovalResolve(
            WatchExecApprovalResolveEvent(
                replyId: "watch-pending-readback",
                approvalId: "approval-watch-pending-readback",
                gatewayStableID: "test-gateway",
                decision: .allowOnce,
                sentAtMs: 123,
                transport: "test"))

        #expect(handled)
        let prompt = try #require(watchService.lastSentExecApprovalPrompt)
        #expect(prompt.approval.id == "approval-watch-pending-readback")
        #expect(prompt.approval.allowedDecisions == [.deny])
        #expect(prompt.resetResolutionAttemptId == "watch-pending-readback")
        #expect(watchService.lastSentExecApprovalExpired == nil)
    }

    @Test @MainActor func `delayed terminal fetch does not mutate another visible approval`() async throws {
        NodeAppModel._test_resetPersistedWatchExecApprovalBridgeState()
        defer { NodeAppModel._test_resetPersistedWatchExecApprovalBridgeState() }
        let fetchGate = WatchSnapshotSendGate()
        let appModel = makeNodeModelWithMockServices()
        configureMockApprovalRoute(appModel)
        try appModel._test_presentExecApprovalPrompt(#require(
            NodeAppModel._test_makeExecApprovalPrompt(
                id: "approval-visible-b",
                commandText: "echo visible-b",
                expiresAtMs: 4_000_000_000_000)))
        appModel._test_setUnifiedExecApprovalGetResponse(
            makeDeniedExecApprovalJSON("approval-terminal-a", commandText: "echo terminal-a"),
            beforeResponse: { await fetchGate.wait() })

        let fetching = Task { @MainActor in
            await appModel.presentExecApprovalGatewayEventPrompt(approvalId: "approval-terminal-a")
        }
        let deadline = ContinuousClock().now.advanced(by: .seconds(2))
        while await !(fetchGate.hasStarted()), ContinuousClock().now < deadline {
            await Task.yield()
        }

        #expect(appModel.pendingExecApprovalPrompt?.id == "approval-visible-b")
        #expect(appModel._test_pendingExecApprovalState().resolving == false)
        await fetchGate.resume()
        await fetching.value
        #expect(appModel.pendingExecApprovalPrompt?.id == "approval-visible-b")
        #expect(appModel._test_pendingExecApprovalState().resolving == false)
        #expect(appModel._test_pendingExecApprovalState().resolved == nil)
    }

    @Test @MainActor func `delayed pending fetch cannot replace a newer visible approval`() async throws {
        NodeAppModel._test_resetPersistedWatchExecApprovalBridgeState()
        defer { NodeAppModel._test_resetPersistedWatchExecApprovalBridgeState() }
        let fetchGate = WatchSnapshotSendGate()
        let appModel = NodeAppModel(watchMessagingService: MockWatchMessagingService())
        configureMockApprovalRoute(appModel)
        appModel._test_setUnifiedExecApprovalGetResponse(
            makePendingExecApprovalJSON("approval-delayed-a", commandText: "echo delayed-a"),
            beforeResponse: { await fetchGate.wait() })
        let fetching = Task { @MainActor in
            await appModel.presentExecApprovalGatewayEventPrompt(approvalId: "approval-delayed-a")
        }
        let deadline = ContinuousClock().now.advanced(by: .seconds(2))
        while await !(fetchGate.hasStarted()), ContinuousClock().now < deadline {
            await Task.yield()
        }
        try appModel._test_presentExecApprovalPrompt(#require(
            NodeAppModel._test_makeExecApprovalPrompt(
                id: "approval-newer-b",
                commandText: "echo newer-b",
                expiresAtMs: 4_000_000_000_000)))

        await fetchGate.resume()
        await fetching.value
        #expect(appModel.pendingExecApprovalPrompt?.id == "approval-newer-b")
        #expect(appModel._test_pendingExecApprovalState().resolving == false)
    }

    @Test @MainActor func `terminal event tombstone blocks delayed pending reconciliation resurrection`() async throws {
        NodeAppModel._test_resetPersistedWatchExecApprovalBridgeState()
        defer { NodeAppModel._test_resetPersistedWatchExecApprovalBridgeState() }
        let fetchGate = WatchSnapshotSendGate()
        let (watchService, appModel) = makeWatchModel(
            notificationCenter: MockBootstrapNotificationCenter())
        configureMockApprovalRoute(appModel)
        let approvalID = "approval-terminal-interleave"
        try appModel._test_presentExecApprovalPrompt(#require(
            NodeAppModel._test_makeExecApprovalPrompt(
                id: approvalID,
                commandText: "echo guarded",
                expiresAtMs: 4_000_000_000_000)))
        try await TestWait.observed("initial Watch approval prompt") {
            watchService.lastSentExecApprovalPrompt != nil
        }
        watchService.lastSentExecApprovalPrompt = nil
        watchService.sentExecApprovalPrompts.removeAll()
        appModel._test_setUnifiedExecApprovalGetResponse(makePendingExecApprovalJSON(approvalID), beforeResponse: {
            await fetchGate.wait()
        })

        let reconciling = Task { @MainActor in
            await appModel.reconcileWatchExecApprovalCache(reason: "watch_request")
        }
        let deadline = ContinuousClock().now.advanced(by: .seconds(2))
        while await !fetchGate.hasStarted(), ContinuousClock().now < deadline {
            await Task.yield()
        }

        let terminalJSON = makeAllowedExecApprovalJSON(
            "approval-terminal-interleave",
            commandText: "echo guarded",
            decision: .allowOnce,
            applied: true)
        #expect(try await appModel._test_applyUnifiedExecApprovalResolveResult(
            terminalJSON,
            approvalID: approvalID,
            attemptedDecision: .allowOnce))
        await fetchGate.resume()
        _ = await reconciling.value

        #expect(appModel._test_pendingExecApprovalInboxItems().isEmpty)
        #expect(appModel.pendingExecApprovalPrompt?.id == approvalID)
        #expect(appModel._test_pendingExecApprovalState().resolved == "Approval allowed once.")
        #expect(watchService.sentExecApprovalPrompts.isEmpty)
        #expect(watchService.lastSentExecApprovalResolved?.approvalId == approvalID)
    }

    @Test @MainActor func `operator reconnect preserves dismissed approval in reopenable inbox`() async throws {
        NodeAppModel._test_resetPersistedWatchExecApprovalBridgeState()
        defer { NodeAppModel._test_resetPersistedWatchExecApprovalBridgeState() }
        let (watchService, appModel) = makeWatchModel()
        configureMockApprovalRoute(appModel)
        let prompt = try #require(NodeAppModel._test_makeExecApprovalPrompt(
            id: "approval-reconnect-restore",
            commandText: "echo restore",
            warningText: "Review after reconnect",
            expiresAtMs: 4_000_000_000_000))
        appModel._test_presentExecApprovalPrompt(prompt)
        appModel.dismissPendingExecApprovalPrompt()
        #expect(appModel.pendingExecApprovalPrompt == nil)
        appModel._test_setUnifiedExecApprovalGetResponse(makePendingExecApprovalJSON(
            "approval-reconnect-restore",
            commandText: "echo restore",
            warningText: "Review after reconnect"))

        await appModel.reconcileWatchExecApprovalCache(reason: "operator_reconnected")

        #expect(appModel.pendingExecApprovalPrompt == nil)
        #expect(appModel._test_pendingExecApprovalInboxItems().map(\.id) == ["approval-reconnect-restore"])
        try await TestWait.observed("Watch approval prompt after reconnect") {
            watchService.lastSentExecApprovalPrompt != nil
        }
        #expect(watchService.lastSentExecApprovalPrompt?.approval.id == "approval-reconnect-restore")
        #expect(watchService.lastSentExecApprovalPrompt?.resetResolutionAttemptId == nil)
        appModel._test_presentPendingExecApprovalFromInbox(
            approvalID: "approval-reconnect-restore",
            gatewayStableID: "test-gateway")
        #expect(appModel.pendingExecApprovalPrompt?.id == "approval-reconnect-restore")
    }

    @Test @MainActor func `watch reconciliation does not reopen dismissed phone presentation`() async throws {
        NodeAppModel._test_resetPersistedWatchExecApprovalBridgeState()
        defer { NodeAppModel._test_resetPersistedWatchExecApprovalBridgeState() }
        let (watchService, appModel) = makeWatchModel(
            notificationCenter: MockBootstrapNotificationCenter())
        configureMockApprovalRoute(appModel)
        try appModel._test_presentExecApprovalPrompt(#require(
            NodeAppModel._test_makeExecApprovalPrompt(
                id: "approval-watch-reconcile",
                commandText: "echo reconcile",
                expiresAtMs: 4_000_000_000_000)))
        try await TestWait.observed("initial Watch approval prompt") {
            watchService.lastSentExecApprovalPrompt != nil
        }
        appModel.dismissPendingExecApprovalPrompt()
        watchService.lastSentExecApprovalPrompt = nil
        appModel._test_setUnifiedExecApprovalGetResponse(makePendingExecApprovalJSON(
            "approval-watch-reconcile",
            commandText: "echo reconcile"))

        await appModel.reconcileWatchExecApprovalCache(reason: "operator_reconnected")

        try await TestWait.observed("Watch approval prompt after reconciliation") {
            watchService.lastSentExecApprovalPrompt != nil
        }
        #expect(watchService.lastSentExecApprovalPrompt?.approval.id == "approval-watch-reconcile")
        #expect(watchService.lastSentExecApprovalPrompt?.resetResolutionAttemptId == nil)
        #expect(appModel.pendingExecApprovalPrompt == nil)
        #expect(appModel._test_pendingExecApprovalInboxItems().map(\.id) == ["approval-watch-reconcile"])
    }

    @Test @MainActor func `pending reconciliation cannot unlock or duplicate an active phone approval write`() async throws {
        NodeAppModel._test_resetPersistedWatchExecApprovalBridgeState()
        defer { NodeAppModel._test_resetPersistedWatchExecApprovalBridgeState() }
        let appModel = NodeAppModel(watchMessagingService: MockWatchMessagingService())
        configureMockApprovalRoute(appModel)
        let approvalID = "approval-phone-write-race"
        try appModel._test_presentExecApprovalPrompt(#require(
            NodeAppModel._test_makeExecApprovalPrompt(
                id: approvalID,
                commandText: "echo race",
                expiresAtMs: 4_000_000_000_000)))
        appModel._test_setUnifiedExecApprovalGetResponse(makePendingExecApprovalJSON(
            "approval-phone-write-race",
            commandText: "echo race"))
        let writeGate = ExecApprovalResolutionGate()
        appModel._test_setExecApprovalResolutionFailureHandler { _, _, _ in
            await writeGate.waitForFirstCall()
        }

        let firstWrite = Task { @MainActor in
            await appModel.resolvePendingExecApprovalPrompt(decision: "allow-once")
        }
        let deadline = ContinuousClock().now.advanced(by: .seconds(2))
        while await !writeGate.hasStarted(), ContinuousClock().now < deadline {
            await Task.yield()
        }
        let initialWriteCount = await writeGate.callCount()
        #expect(initialWriteCount == 1)
        #expect(appModel._test_pendingExecApprovalState().resolving)

        await appModel.reconcileWatchExecApprovalCache(reason: "watch_request")
        #expect(appModel._test_pendingExecApprovalState().resolving)
        #expect(appModel._test_pendingExecApprovalState().error == nil)

        await appModel.resolvePendingExecApprovalPrompt(decision: "deny")
        let conflictingWriteCount = await writeGate.callCount()
        #expect(conflictingWriteCount == 1)
        #expect(appModel._test_pendingExecApprovalState().resolving)

        await writeGate.resume()
        await firstWrite.value
        #expect(!appModel._test_pendingExecApprovalState().resolving)
        #expect(appModel.pendingExecApprovalFailureText == "simulated approval write failure")
    }

    @Test @MainActor func `phone and watch decisions share one exact owner write lease`() async throws {
        NodeAppModel._test_resetPersistedWatchExecApprovalBridgeState()
        defer { NodeAppModel._test_resetPersistedWatchExecApprovalBridgeState() }
        let (watchService, appModel) = makeWatchModel(
            notificationCenter: MockBootstrapNotificationCenter())
        configureMockApprovalRoute(appModel)
        let approvalID = "approval-phone-watch-lease"
        try appModel._test_presentExecApprovalPrompt(#require(
            NodeAppModel._test_makeExecApprovalPrompt(
                id: approvalID,
                commandText: "echo serialized",
                expiresAtMs: 4_000_000_000_000)))
        try await TestWait.observed("initial Watch approval prompt") {
            watchService.lastSentExecApprovalPrompt != nil
        }
        watchService.lastSentExecApprovalPrompt = nil
        let probe = ExecApprovalConcurrentWriteProbe()
        appModel._test_setExecApprovalResolutionFailureHandler { _, decision, _ in
            await probe.resolve(decision: decision)
        }

        let phoneWrite = Task { @MainActor in
            await appModel.resolvePendingExecApprovalPrompt(decision: "allow-once")
        }
        let deadline = ContinuousClock().now.advanced(by: .seconds(2))
        while await probe.snapshot().calls.count < 1, ContinuousClock().now < deadline {
            await Task.yield()
        }
        let queuedWatchDecision = await appModel.handleWatchExecApprovalResolve(
            WatchExecApprovalResolveEvent(
                replyId: "watch-lease-attempt",
                approvalId: approvalID,
                gatewayStableID: "test-gateway",
                decision: .deny,
                sentAtMs: 123,
                transport: "test"))
        #expect(!queuedWatchDecision)
        let queuedSnapshot = await probe.snapshot()
        #expect(queuedSnapshot.calls == ["allow-once"])

        await probe.releaseFirst()
        await phoneWrite.value
        let secondDeadline = ContinuousClock().now.advanced(by: .seconds(2))
        while await probe.snapshot().calls.count < 2, ContinuousClock().now < secondDeadline {
            await Task.yield()
        }
        let snapshot = await probe.snapshot()
        #expect(snapshot.calls == ["allow-once", "deny"])
        #expect(snapshot.maximumActiveWrites == 1)
        try await TestWait.observed("Watch resolution retry prompt") {
            watchService.lastSentExecApprovalPrompt?.resetResolutionAttemptId == "watch-lease-attempt"
        }
        #expect(watchService.lastSentExecApprovalPrompt?.resetResolutionAttemptId == "watch-lease-attempt")
    }

    @Test @MainActor func `watch reconciliation retains visible approval and otherwise chooses first exact I d`() async throws {
        NodeAppModel._test_resetPersistedWatchExecApprovalBridgeState()
        defer { NodeAppModel._test_resetPersistedWatchExecApprovalBridgeState() }
        let appModel = NodeAppModel(watchMessagingService: MockWatchMessagingService())
        configureMockApprovalRoute(appModel)
        for approvalID in ["approval-b", "approval-a"] {
            try appModel._test_presentExecApprovalPrompt(#require(
                NodeAppModel._test_makeExecApprovalPrompt(
                    id: approvalID,
                    commandText: "echo cached \(approvalID)",
                    expiresAtMs: 4_000_000_000_000)))
        }
        let responses: [(approvalID: String, json: String)] = [
            (
                "approval-a",
                makePendingExecApprovalJSON("approval-a", commandText: "canonical approval-a")),
            (
                "approval-b",
                makePendingExecApprovalJSON("approval-b", commandText: "canonical approval-b")),
        ]
        appModel._test_setUnifiedExecApprovalGetResponses(responses)

        #expect(appModel.pendingExecApprovalPrompt?.id == "approval-a")
        await appModel.reconcileWatchExecApprovalCache(reason: "watch_request")
        #expect(appModel.pendingExecApprovalPrompt?.id == "approval-a")
        #expect(appModel.pendingExecApprovalPrompt?.commandText == "canonical approval-a")

        let fetchGate = WatchSnapshotSendGate()
        appModel._test_setUnifiedExecApprovalGetResponses(responses, beforeResponse: { approvalID in
            if approvalID == "approval-a" {
                await fetchGate.wait()
            }
        })
        let reconciling = Task { @MainActor in
            await appModel.reconcileWatchExecApprovalCache(reason: "watch_request")
        }
        let deadline = ContinuousClock().now.advanced(by: .seconds(2))
        while await !(fetchGate.hasStarted()), ContinuousClock().now < deadline {
            await Task.yield()
        }
        try appModel._test_presentExecApprovalPrompt(#require(
            NodeAppModel._test_makeExecApprovalPrompt(
                id: "approval-b",
                commandText: "newer visible b",
                expiresAtMs: 4_000_000_000_000)))
        await fetchGate.resume()
        _ = await reconciling.value
        #expect(appModel.pendingExecApprovalPrompt?.id == "approval-b")
        #expect(appModel.pendingExecApprovalPrompt?.commandText == "newer visible b")

        appModel.dismissPendingExecApprovalPrompt()
        appModel._test_setUnifiedExecApprovalGetResponses(responses)
        await appModel.reconcileWatchExecApprovalCache(reason: "operator_reconnected")
        #expect(appModel.pendingExecApprovalPrompt?.id == "approval-a")
    }

    @Test @MainActor
    func `Reconnect prepares a preview only for an installed Watch companion`() async throws {
        let (watchService, appModel) = makeWatchModel()
        appModel.enterAppleReviewDemoMode()
        watchService.currentStatus.reachable = false
        watchService.currentStatus.paired = false
        watchService.currentStatus.appInstalled = false
        await appModel.onNodeGatewayConnected()
        #expect(watchService.lastSentAppSnapshot == nil)

        watchService.currentStatus.paired = true
        await appModel.onNodeGatewayConnected()
        #expect(watchService.lastSentAppSnapshot == nil)

        watchService.currentStatus.appInstalled = true
        await appModel.onNodeGatewayConnected()
        let preview = try #require(watchService.lastSentAppSnapshot?.chatItems)
        #expect(!preview.isEmpty)
    }

    @Test @MainActor func `watch app snapshot request publishes current dashboard state`() async throws {
        NodeAppModel._test_resetPersistedWatchExecApprovalBridgeState()
        defer { NodeAppModel._test_resetPersistedWatchExecApprovalBridgeState() }
        let (watchService, appModel) = makeWatchModel()
        let gatewayStableID = " gateway-watch-snapshot "
        appModel.apply(.connected(GatewaySessionInfo()), to: .node, route: nil)
        appModel.apply(.connected(GatewaySessionInfo()), to: .operator, route: nil)
        configureMockApprovalRoute(appModel, stableID: gatewayStableID)
        appModel.talkMode.setEnabled(true)
        appModel.talkMode.statusText = "Listening"

        watchService.emitAppSnapshotRequest(
            WatchAppSnapshotRequestEvent(
                requestId: "app-snapshot-1",
                sentAtMs: 123,
                transport: "sendMessage"))
        for _ in 0..<20 {
            if watchService.lastSentAppSnapshot != nil {
                break
            }
            try? await Task.sleep(nanoseconds: 50_000_000)
        }

        let snapshot = try #require(watchService.lastSentAppSnapshot)
        #expect(snapshot.gatewayConnected == true)
        #expect(snapshot.gatewayStatus.code == .gatewayConnected)
        #expect(snapshot.gatewayStatus.verbatim == nil)
        #expect(snapshot.agentName == "Main")
        #expect(snapshot.sessionKey == "main")
        #expect(try Array(#require(snapshot.gatewayStableID).utf8) == Array(gatewayStableID.utf8))
        #expect(snapshot.talkStatus.code != .legacy)
        #expect(snapshot.talkStatus.verbatim == nil)
        #expect(snapshot.talkEnabled == true)
        #expect(snapshot.pendingApprovalCount == 0)
    }

    @Test @MainActor func `watch chat refresh without a Gateway leaves synced messages in place`() async throws {
        let (watchService, appModel) = makeWatchModel()

        watchService.emitAppSnapshotRequest(
            WatchAppSnapshotRequestEvent(
                requestId: "app-snapshot-offline-chat",
                sentAtMs: 123,
                transport: "sendMessage"))
        for _ in 0..<20 {
            if watchService.lastSentAppSnapshot != nil {
                break
            }
            try? await Task.sleep(nanoseconds: 50_000_000)
        }

        let snapshot = try #require(watchService.lastSentAppSnapshot)
        #expect(snapshot.chatItems == nil)
        #expect(snapshot.chatStatus?.code == .chatConnectIPhone)
    }

    @Test @MainActor func `watch gateway problem keeps localization semantics`() async throws {
        let (watchService, appModel) = makeWatchModel()
        appModel.applyOperatorGatewayConnectionProblem(
            GatewayConnectionProblem(
                kind: .pairingRequired,
                owner: .gateway,
                title: "Pairing approval required",
                message: "Approve this device.",
                titlePresentation: .localized("Pairing approval required"),
                requestId: "request-42",
                retryable: false,
                pauseReconnect: true),
            route: nil)

        watchService.emitAppSnapshotRequest(
            WatchAppSnapshotRequestEvent(
                requestId: "localized-gateway-problem",
                sentAtMs: 123,
                transport: "sendMessage"))
        for _ in 0..<20 {
            if watchService.lastSentAppSnapshot != nil {
                break
            }
            try? await Task.sleep(nanoseconds: 50_000_000)
        }

        let status = try #require(watchService.lastSentAppSnapshot?.gatewayStatus)
        #expect(status.code == .gatewayProblemWithRequestID)
        #expect(status.localizationKey == "Pairing approval required")
        #expect(status.arguments == ["request-42"])
        #expect(status.verbatim == nil)
    }

    @Test @MainActor func `watch app snapshot publishes offline when operator disconnects`() async {
        let (watchService, appModel) = makeWatchModel()
        appModel.apply(.connected(GatewaySessionInfo()), to: .node, route: nil)
        appModel.apply(.connected(GatewaySessionInfo()), to: .operator, route: nil)

        watchService.emitAppSnapshotRequest(
            WatchAppSnapshotRequestEvent(
                requestId: "app-snapshot-before-disconnect",
                sentAtMs: 123,
                transport: "sendMessage"))
        for _ in 0..<20 {
            if watchService.lastSentAppSnapshot?.gatewayConnected == true {
                break
            }
            try? await Task.sleep(nanoseconds: 50_000_000)
        }
        #expect(watchService.lastSentAppSnapshot?.gatewayConnected == true)

        appModel.disconnectGateway()
        for _ in 0..<20 {
            if watchService.lastSentAppSnapshot?.gatewayConnected == false {
                break
            }
            try? await Task.sleep(nanoseconds: 50_000_000)
        }

        #expect(watchService.lastSentAppSnapshot?.gatewayConnected == false)
        #expect(watchService.lastSentAppSnapshot?.gatewayStatus.code == .gatewayOffline)
    }

    @Test @MainActor func `watch app snapshot preserves gateway connection progress`() async throws {
        let (watchService, appModel) = makeWatchModel()
        appModel.setGatewayConnectionProgress(.connecting)

        watchService.emitAppSnapshotRequest(
            WatchAppSnapshotRequestEvent(
                requestId: "app-snapshot-connecting",
                sentAtMs: 123,
                transport: "sendMessage"))
        for _ in 0..<20 {
            if watchService.lastSentAppSnapshot != nil {
                break
            }
            try? await Task.sleep(nanoseconds: 50_000_000)
        }

        let status = try #require(watchService.lastSentAppSnapshot?.gatewayStatus)
        #expect(status.code == .gatewayConnecting)
        #expect(status.verbatim == nil)
        #expect(watchService.lastSentAppSnapshot?.gatewayStatusText == "Connecting…")
    }

    @Test @MainActor func `watch app snapshot preserves talk failures`() async throws {
        let (watchService, appModel) = makeWatchModel()
        appModel.talkMode._test_markSpeechErrorStatusPendingRestart("Speech error: denied")

        watchService.emitAppSnapshotRequest(
            WatchAppSnapshotRequestEvent(
                requestId: "app-snapshot-talk-failure",
                sentAtMs: 123,
                transport: "sendMessage"))
        for _ in 0..<20 {
            if watchService.lastSentAppSnapshot != nil {
                break
            }
            try? await Task.sleep(nanoseconds: 50_000_000)
        }

        let status = try #require(watchService.lastSentAppSnapshot?.talkStatus)
        #expect(status.code == .talkFailure)
        #expect(status.verbatim == "Speech error: denied")
        #expect(watchService.lastSentAppSnapshot?.talkStatusText == "Speech error: denied")
    }

    @Test @MainActor func `watch app snapshot preserves one shot push to talk phase`() async {
        let (watchService, appModel) = makeWatchModel()
        appModel.talkMode.isEnabled = false
        appModel.talkMode.isPushToTalkActive = true
        appModel.talkMode._test_handleRealtimeRelayStatus("Thinking")

        watchService.emitAppSnapshotRequest(
            WatchAppSnapshotRequestEvent(
                requestId: "app-snapshot-push-to-talk",
                sentAtMs: 123,
                transport: "sendMessage"))
        for _ in 0..<20 {
            if watchService.lastSentAppSnapshot != nil {
                break
            }
            try? await Task.sleep(nanoseconds: 50_000_000)
        }

        #expect(watchService.lastSentAppSnapshot?.talkStatus.code == .talkThinking)
    }

    @Test @MainActor func `watch app snapshot preserves terminal push to talk failure`() async {
        let (watchService, appModel) = makeWatchModel()
        appModel.talkMode._test_handleRealtimeRelayStatus("Backend rejected realtime request")

        watchService.emitAppSnapshotRequest(
            WatchAppSnapshotRequestEvent(
                requestId: "app-snapshot-push-to-talk-failure",
                sentAtMs: 123,
                transport: "sendMessage"))
        for _ in 0..<20 {
            if watchService.lastSentAppSnapshot != nil {
                break
            }
            try? await Task.sleep(nanoseconds: 50_000_000)
        }

        #expect(watchService.lastSentAppSnapshot?.talkStatus.code == .talkFailure)
        #expect(
            watchService.lastSentAppSnapshot?.talkStatus.verbatim
                == "Backend rejected realtime request")
    }

    @Test @MainActor func `watch app snapshot publishes online when operator reconnects`() async {
        let (watchService, appModel) = makeWatchModel()
        appModel.apply(.connected(GatewaySessionInfo()), to: .node, route: nil)
        appModel.apply(.attemptStarted, to: .operator, route: nil)

        watchService.emitAppSnapshotRequest(
            WatchAppSnapshotRequestEvent(
                requestId: "app-snapshot-before-reconnect",
                sentAtMs: 124,
                transport: "sendMessage"))
        for _ in 0..<20 {
            if watchService.lastSentAppSnapshot?.gatewayConnected == false {
                break
            }
            try? await Task.sleep(nanoseconds: 50_000_000)
        }
        #expect(watchService.lastSentAppSnapshot?.gatewayConnected == false)
        // The node is up, so the attempting operator is what the Watch waits on.
        #expect(watchService.lastSentAppSnapshot?.gatewayStatus.code == .gatewayConnecting)

        appModel.apply(.connected(GatewaySessionInfo()), to: .operator, route: nil)
        for _ in 0..<20 {
            if watchService.lastSentAppSnapshot?.gatewayConnected == true {
                break
            }
            try? await Task.sleep(nanoseconds: 50_000_000)
        }

        #expect(watchService.lastSentAppSnapshot?.gatewayConnected == true)
        #expect(watchService.lastSentAppSnapshot?.gatewayStatus.code == .gatewayConnected)
    }

    @Test @MainActor func `watch app snapshot uses configured agent avatar`() async throws {
        let (watchService, appModel) = makeWatchModel()
        let previousSnapshotID = watchService.lastSentAppSnapshot?.snapshotId
        appModel.gatewayDefaultAgentId = "main"
        appModel.gatewayAgents = [
            AgentSummary(
                id: "main",
                name: "Main",
                identity: [
                    "avatarUrl": AnyCodable("https://example.com/openclaw.png"),
                    "emoji": AnyCodable("OC"),
                ],
                workspace: nil,
                workspacegit: nil,
                model: nil,
                agentruntime: nil),
        ]

        watchService.emitAppSnapshotRequest(
            WatchAppSnapshotRequestEvent(
                requestId: "app-snapshot-avatar",
                sentAtMs: 124,
                transport: "sendMessage"))
        try #require(await waitForMainActorWork {
            guard let snapshot = watchService.lastSentAppSnapshot else { return false }
            return snapshot.snapshotId != previousSnapshotID
        })

        let snapshot = try #require(watchService.lastSentAppSnapshot)
        #expect(snapshot.agentAvatarURL == "https://example.com/openclaw.png")
        #expect(snapshot.agentAvatarText == "OC")
    }

    @Test @MainActor func `watch app snapshot includes pending approval count`() async throws {
        NodeAppModel._test_resetPersistedWatchExecApprovalBridgeState()
        defer { NodeAppModel._test_resetPersistedWatchExecApprovalBridgeState() }
        let (watchService, appModel) = makeWatchModel()
        configureMockApprovalRoute(appModel)
        let previousSnapshotID = watchService.lastSentAppSnapshot?.snapshotId

        try appModel._test_presentExecApprovalPrompt(
            #require(
                NodeAppModel._test_makeExecApprovalPrompt(
                    id: "approval-watch-app-count",
                    commandText: "rm -rf build",
                    host: "Mac",
                    nodeId: "node-1",
                    agentId: "agent-1",
                    expiresAtMs: nil)))
        try #require(await waitForMainActorWork {
            guard let snapshot = watchService.lastSentAppSnapshot else { return false }
            return snapshot.snapshotId != previousSnapshotID
        })

        let snapshot = try #require(watchService.lastSentAppSnapshot)
        #expect(snapshot.pendingApprovalCount == 1)
    }

    @Test @MainActor func `watch app command controls talk through phone model`() async {
        let watchService = MockWatchMessagingService()
        let talkMode = TalkModeManager(allowSimulatorCapture: true)
        let appModel = NodeAppModel(watchMessagingService: watchService, talkMode: talkMode)

        watchService.emitAppCommand(
            makeWatchAppCommand("watch-start-talk", .startTalk, sentAt: 123))
        await Task.yield()

        #expect(appModel.talkMode.isEnabled == true)
        #expect(watchService.lastSentAppSnapshot?.talkEnabled == true)

        watchService.emitAppCommand(
            makeWatchAppCommand("watch-stop-talk", .stopTalk, sentAt: 124))
        await Task.yield()

        #expect(appModel.talkMode.isEnabled == false)
        #expect(watchService.lastSentAppSnapshot?.talkEnabled == false)
    }

    @Test @MainActor func `watch app command opens chat session on phone model`() async {
        let (watchService, appModel) = makeWatchModel()

        watchService.emitAppCommand(
            makeWatchAppCommand(
                "watch-open-chat",
                .openChat,
                session: "incident-42",
                sentAt: 125))
        await Task.yield()

        #expect(appModel.chatSessionKey == "incident-42")
        #expect(watchService.lastSentAppSnapshot?.sessionKey == "incident-42")
    }

    @Test(arguments: [OpenClawWatchAppCommand.openChat, .startTalk]) @MainActor
    func `restored startup rejects tagged watch actions until a route is configured`(
        command: OpenClawWatchAppCommand) async throws
    {
        let isolation = await GatewayRegistryTestIsolation()
        defer { isolation.restore() }
        let state = try TemporaryOpenClawState(instanceID: "startup-watch-action-\(UUID().uuidString)")
        defer { state.restore() }
        let stableID = "startup-watch-action-\(UUID().uuidString)"
        let savedChat = "agent:main:dashboard:startup-watch-action"
        defer {
            GatewaySettingsStore.saveGatewayFocusedChatSessionKey(stableID: stableID, sessionKey: nil)
            GatewaySettingsStore.saveGatewaySelectedAgentId(stableID: stableID, agentId: nil)
        }
        try #require(GatewaySettingsStore.upsertGatewayRegistryEntry(.init(
            stableID: stableID, kind: .manual, name: "Startup Watch action test",
            host: "watch-fixture.example.test", port: 443, useTLS: true,
            contextPath: nil, lastConnectedAtMs: nil), activate: true))
        GatewaySettingsStore.saveGatewaySelectedAgentId(stableID: stableID, agentId: "main")
        GatewaySettingsStore.saveGatewayFocusedChatSessionKey(stableID: stableID, sessionKey: savedChat)

        let messaging = MockWatchMessagingService()
        let model = NodeAppModel(
            notificationCenter: MockBootstrapNotificationCenter(),
            watchMessagingService: messaging,
            audioAdmissionInitiallyAllowed: false, restoringSavedGatewayRoute: true)
        defer { model.voiceWake.stop() }
        #expect(model.connectedGatewayID == stableID)
        #expect(model.chatSessionKey == model.mainSessionKey)
        #expect(model.activeGatewayConnectConfig == nil)
        #expect(await model.operatorSession.currentRoute() == nil)
        model.setTalkEnabled(false)
        let opened = model.openChatRequestID

        messaging.emitAppCommand(makeWatchAppCommand(
            "startup-tagged-action", command, session: "watch-requested-session",
            gateway: stableID, sentAt: 125, transport: "transferUserInfo"))
        try #require(await waitForMainActorWork { messaging.lastSentAppSnapshot != nil })
        #expect(model.openChatRequestID == opened)
        #expect(model.chatSessionKey == model.mainSessionKey)
        #expect(!model.talkMode.isEnabled)
        #expect(messaging.lastSentAppSnapshot?.gatewayStableID == nil)

        // The same tagged target is valid once an actual connection config owns it.
        configureMockApprovalRoute(model, stableID: stableID)
        messaging.emitAppCommand(makeWatchAppCommand(
            "configured-tagged-action", command, session: "watch-requested-session",
            gateway: stableID, sentAt: 126, transport: "transferUserInfo"))
        try #require(await waitForMainActorWork {
            command == .openChat ? model.openChatRequestID == opened + 1 : model.talkMode.isEnabled
        })
        if command == .openChat {
            #expect(model.chatSessionKey == "watch-requested-session")
        }
        model.setTalkEnabled(false)
    }

    @Test @MainActor func `watch app commands reject stale gateway targets`() async {
        let watchService = MockWatchMessagingService()
        let talkMode = TalkModeManager(allowSimulatorCapture: true)
        let appModel = NodeAppModel(watchMessagingService: watchService, talkMode: talkMode)
        configureMockApprovalRoute(appModel, stableID: "gateway-current")
        appModel.setTalkEnabled(false)

        for command in [OpenClawWatchAppCommand.openChat, .startTalk] {
            watchService.emitAppCommand(
                makeWatchAppCommand(
                    "watch-stale-\(command.rawValue)",
                    command,
                    session: "stale-session",
                    gateway: "gateway-stale",
                    sentAt: 125,
                    transport: "transferUserInfo"))
            await Task.yield()
        }

        #expect(appModel.chatSessionKey != "stale-session")
        #expect(appModel.talkMode.isEnabled == false)

        appModel.setTalkEnabled(true)
        watchService.emitAppCommand(
            makeWatchAppCommand(
                "watch-stale-stop-talk",
                .stopTalk,
                session: "stale-session",
                gateway: "gateway-stale",
                sentAt: 126,
                transport: "transferUserInfo"))
        await Task.yield()

        #expect(appModel.talkMode.isEnabled == true)
    }

    @Test @MainActor func `legacy watch chat is visibly rejected instead of entering demo or live dispatch`() async {
        let (watchService, appModel) = makeWatchModel()
        appModel.enterAppleReviewDemoMode()
        let opened = appModel.openChatRequestID
        watchService.emitAppCommand(makeWatchAppCommand(
            "old-watch-chat",
            .sendChat,
            gateway: AppleReviewDemoMode.gatewayID,
            text: "Do not retarget legacy work",
            sentAt: 126))
        let rejected = await waitForMainActorWork { appModel.watchChatDeliveryWarning != nil }
        #expect(rejected)
        #expect(appModel.openChatRequestID == opened)
        #expect(watchService.sentChatReceipts.isEmpty)
    }

    @Test func `watch chat preview keeps older readable messages after internal events`() throws {
        var rawMessages = try [
            makeWatchChatRawMessage(
                role: "assistant",
                text: "Still worth reading",
                timestamp: 1000),
        ]
        for index in 0..<30 {
            try rawMessages.append(
                makeWatchChatRawMessage(
                    role: "assistant",
                    text: nil,
                    type: "toolCall",
                    timestamp: 2000 + Double(index)))
        }

        let items = OpenClawChatHistoryPresentation.makeWatchItems(from: rawMessages)

        #expect(items.map(\.text) == ["Still worth reading"])
    }

    @Test func `canonical watch chat owner keeps the last five readable projected rows`() throws {
        let rawMessages = try (0..<7).map { index in
            try makeWatchChatRawMessage(
                role: "assistant",
                text: "Readable message \(index)",
                timestamp: Double(index + 1))
        }

        let items = OpenClawChatHistoryPresentation.makeWatchItems(from: rawMessages)

        #expect(items.map(\.text) == (2..<7).map { "Readable message \($0)" })
    }

    @Test func `canonical watch chat owner anchors terminal tool mirrors to the submitted turn`() throws {
        let rawMessages = try [
            makeWatchChatRawMessage(
                role: "user",
                text: "Send the update",
                timestamp: 3000,
                idempotencyKey: "watch-run:user"),
            makeProjectedWatchChatRawMessage(
                role: "assistant",
                text: "Update sent",
                timestamp: 4000,
                serverId: "tool-result-1",
                isMessageToolMirror: true),
        ]

        let reply = OpenClawChatHistoryPresentation.replyText(
            from: rawMessages,
            runID: "watch-run",
            submittedText: "Send the update",
            submittedAtMs: 2500)

        #expect(reply == "Update sent")
    }

    @Test func `watch chat uses shared responses text projection`() throws {
        for type in ["input_text", "output_text"] {
            let runID = "watch-\(type)"
            let rawMessages = try [
                makeWatchChatRawMessage(
                    role: "assistant",
                    text: "Responses \(type)",
                    type: type,
                    timestamp: 1000,
                    idempotencyKey: runID),
            ]

            let items = OpenClawChatHistoryPresentation.makeWatchItems(from: rawMessages)
            let reply = OpenClawChatHistoryPresentation.replyText(
                from: rawMessages,
                runID: runID,
                submittedText: "Question",
                submittedAtMs: 500)

            #expect(items.map(\.text) == ["Responses \(type)"])
            #expect(reply == "Responses \(type)")
        }
    }

    @Test func `watch voice reply matches direct run instead of newest assistant`() throws {
        let rawMessages = try [
            makeWatchChatRawMessage(
                role: "assistant",
                text: "Matching reply",
                timestamp: 2000,
                idempotencyKey: "watch-run"),
            makeWatchChatRawMessage(
                role: "assistant",
                text: "Unrelated newer reply",
                timestamp: 3000,
                idempotencyKey: "other-run"),
        ]

        let reply = OpenClawChatHistoryPresentation.replyText(
            from: rawMessages,
            runID: "watch-run",
            submittedText: "Question",
            submittedAtMs: 1000)

        #expect(reply == "Matching reply")
    }

    @Test func `watch voice reply prefers canonical run metadata over idempotency keys`() throws {
        let rawMessages = try [
            makeProjectedWatchChatRawMessage(
                role: "assistant",
                text: "Matching reply",
                timestamp: 2000,
                serverId: "matching-assistant",
                runID: "watch-run",
                idempotencyKey: "cli-assistant:watch-run",
                stopReason: "stop"),
            makeProjectedWatchChatRawMessage(
                role: "assistant",
                text: "Unrelated reply",
                timestamp: 3000,
                serverId: "unrelated-assistant",
                runID: "other-run",
                idempotencyKey: "watch-run",
                stopReason: "stop"),
        ]

        let reply = OpenClawChatHistoryPresentation.replyText(
            from: rawMessages,
            runID: "watch-run",
            submittedText: "Question",
            submittedAtMs: 1000)

        #expect(reply == "Matching reply")
    }

    @Test func `watch voice reply rejects a different canonical run after its user turn`() throws {
        let rawMessages = try [
            makeWatchChatRawMessage(
                role: "user",
                text: "Watch question",
                timestamp: 3000,
                idempotencyKey: "watch-run:user"),
            makeProjectedWatchChatRawMessage(
                role: "assistant",
                text: "Unrelated reply",
                timestamp: 4000,
                serverId: "unrelated-assistant",
                runID: "other-run",
                stopReason: "stop"),
        ]

        let reply = OpenClawChatHistoryPresentation.replyText(
            from: rawMessages,
            runID: "watch-run",
            submittedText: "Watch question",
            submittedAtMs: 2500)

        #expect(reply == nil)
    }

    @Test func `watch voice reply anchors queued run after persisted user turn`() throws {
        let rawMessages = try [
            makeWatchChatRawMessage(role: "assistant", text: "Active reply", timestamp: 2000),
            makeWatchChatRawMessage(
                role: "user",
                text: "Watch question",
                timestamp: 3000,
                idempotencyKey: "watch-run:user"),
            makeWatchChatRawMessage(
                role: "assistant",
                text: "Still working",
                timestamp: 3500,
                stopReason: "toolUse"),
            makeWatchChatRawMessage(role: "assistant", text: "Queued reply", timestamp: 4000),
        ]

        let reply = OpenClawChatHistoryPresentation.replyText(
            from: rawMessages,
            runID: "watch-run",
            submittedText: "Watch question",
            submittedAtMs: 2500)

        #expect(reply == "Queued reply")
    }

    @Test(arguments: ["Another question", nil] as [String?], [false, true])
    func `watch voice reply does not cross a later user turn`(
        laterUserText: String?,
        hasReceipt: Bool) throws
    {
        let rawMessages = try [
            makeProjectedWatchChatRawMessage(
                role: "user",
                text: "Watch question",
                timestamp: 3000,
                serverId: "watch-user",
                idempotencyKey: "watch-run:user"),
            makeWatchChatRawMessage(
                role: "user",
                text: laterUserText,
                type: laterUserText == nil ? "image" : "text",
                timestamp: 3500,
                idempotencyKey: "other-run:user"),
            makeWatchChatRawMessage(
                role: "assistant",
                text: "Unrelated later reply",
                timestamp: 4000),
        ]

        let reply = OpenClawChatHistoryPresentation.replyText(
            from: rawMessages,
            runID: "watch-run",
            submittedText: "Watch question",
            submittedAtMs: 2500,
            inputConsumptions: hasReceipt
                ? [.init(runId: "watch-run", consumedByEventId: "watch-user")]
                : nil)

        #expect(reply == nil)
    }

    @Test(arguments: [false, true])
    func `watch voice reply only guesses a legacy collected turn without receipt support`(
        supportsReceipts: Bool) throws
    {
        let rawMessages = try [
            makeWatchChatRawMessage(role: "assistant", text: "Active reply", timestamp: 2000),
            makeWatchChatRawMessage(
                role: "user",
                text: "[Queued messages]\nWatch question\nAnother request",
                timestamp: 3100,
                idempotencyKey: "followup-collect:session:hash"),
            makeWatchChatRawMessage(role: "assistant", text: "Collected reply", timestamp: 4000),
        ]

        let reply = OpenClawChatHistoryPresentation.replyText(
            from: rawMessages,
            runID: "watch-run",
            submittedText: "Watch question",
            submittedAtMs: 2500,
            inputConsumptions: supportsReceipts ? [] : nil)

        #expect(reply == (supportsReceipts ? nil : "Collected reply"))
    }

    @Test(arguments: ["collected-user", "outside-history-window", nil] as [String?])
    func `watch voice reply follows the consumed user event instead of queued prompt wording`(
        consumedEventID: String?) throws
    {
        let rawMessages = try [
            makeProjectedWatchChatRawMessage(
                role: "user",
                text: "Combined and rewritten queued input",
                timestamp: 3000,
                serverId: "collected-user",
                idempotencyKey: "followup-collect:session:hash"),
            makeProjectedWatchChatRawMessage(
                role: "assistant",
                text: "Collected reply",
                timestamp: 4000,
                serverId: "collected-assistant",
                runID: "new-followup-run",
                stopReason: "stop"),
            makeWatchChatRawMessage(role: "user", text: "Another question", timestamp: 5000),
            makeWatchChatRawMessage(role: "assistant", text: "Unrelated reply", timestamp: 6000),
        ]
        var receipts: [OpenClawChatHistoryPayload.InputConsumption] = [
            .init(runId: "other-source", consumedByEventId: "collected-user"),
        ]
        if let consumedEventID {
            receipts.append(.init(runId: "watch-run", consumedByEventId: consumedEventID))
        }

        let reply = OpenClawChatHistoryPresentation.replyText(
            from: rawMessages,
            runID: "watch-run",
            submittedText: "Original Watch question",
            submittedAtMs: 2500,
            inputConsumptions: receipts)

        #expect(reply == (consumedEventID == "collected-user" ? "Collected reply" : nil))
    }

    @Test func `watch voice reply does not guess between matching legacy user turns`() throws {
        let rawMessages = try [
            makeWatchChatRawMessage(role: "user", text: "Watch question", timestamp: 3000),
            makeWatchChatRawMessage(role: "user", text: "Watch question", timestamp: 4000),
            makeWatchChatRawMessage(role: "assistant", text: "Unrelated reply", timestamp: 5000),
        ]

        let reply = OpenClawChatHistoryPresentation.replyText(
            from: rawMessages,
            runID: "watch-run",
            submittedText: "Watch question",
            submittedAtMs: 2500)

        #expect(reply == nil)
    }

    @Test func `watch chat preview disambiguates identical fallback messages`() throws {
        let rawMessages = try [
            makeWatchChatRawMessage(role: "assistant", text: "Same", timestamp: 1000),
            makeWatchChatRawMessage(role: "assistant", text: "Same", timestamp: 1000),
        ]

        let items = OpenClawChatHistoryPresentation.makeWatchItems(from: rawMessages)

        #expect(items.count == 2)
        #expect(items[0].id != items[1].id)
    }

    @Test func `watch chat preview skips tool results and keeps the assistant mirror`() throws {
        let rawMessages = try [
            makeWatchChatRawMessage(role: "assistant", text: "Ready", timestamp: 100),
            makeWatchChatRawMessage(role: "user", text: "Send the update", timestamp: 200),
            makeWatchChatRawMessage(role: "tool", text: "Draft created", timestamp: 300),
            makeWatchChatRawMessage(role: "tool_result", text: "Draft saved", timestamp: 400),
            makeProjectedWatchChatRawMessage(
                role: "toolResult",
                text: #"{"sent":true}"#,
                timestamp: 1000,
                serverId: "shared-result"),
            makeProjectedWatchChatRawMessage(
                role: "assistant",
                text: "Update sent",
                timestamp: 1000,
                serverId: "shared-result",
                isMessageToolMirror: true),
        ]

        let items = OpenClawChatHistoryPresentation.makeWatchItems(from: rawMessages)

        #expect(items.map(\.text) == ["Ready", "Send the update", "Update sent"])
    }

    @Test func `watch chat preview keeps message I ds stable when window rolls`() throws {
        var rawMessages: [AnyCodable] = []
        for index in 0..<5 {
            try rawMessages.append(
                makeWatchChatRawMessage(
                    role: "assistant",
                    text: "Reply \(index)",
                    timestamp: Double(1000 + index)))
        }

        let before = OpenClawChatHistoryPresentation.makeWatchItems(from: rawMessages)
        try rawMessages.append(
            makeWatchChatRawMessage(
                role: "user",
                text: "Next question",
                timestamp: 2000))
        let after = OpenClawChatHistoryPresentation.makeWatchItems(from: rawMessages)

        #expect(before.last?.id == after.dropLast().last?.id)
        #expect(after.last?.role == "user")
    }

    @Test func `watch messages only override thinking for quick replies`() {
        #expect(NodeAppModel.watchThinkingOverride(for: .chat) == nil)
        #expect(NodeAppModel.watchThinkingOverride(for: .quickReply) == "low")
    }

    @Test(arguments: ["none", "queue", "metadata", "both"])
    @MainActor func `legacy Watch defaults migrate as review text without inventing a delivery target`(
        removedAfterCommit: String) async throws
    {
        let suite = "watch-legacy-migration-\(UUID().uuidString)"
        let defaults = try #require(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        defaults.set(
            Data(
                #"""
                [{"gatewayStableID":" gateway-e\u0301 ","event":{
                  "commandId":"legacy-command","command":"send-chat","sessionKey":"main",
                  "text":"Keep this unsent text","sentAtMs":134,"transport":"transferUserInfo"
                }}]
                """#
                    .utf8),
            forKey: "watch.chat.command.queue.v1")
        defaults.set(
            Data(
                #"""
                {"recentMessageIDs":["old-delivered"],"promptRoutes":[{
                  "promptID":"old-prompt","gatewayStableID":"wrong-current-target"
                }]}
                """#
                    .utf8),
            forKey: "watch.message.outbox.metadata.v1")
        let snapshot = try WatchMessageLegacyDefaults.prepare(defaults)
        try await withWatchDeliveryFixture(legacy: snapshot.legacyImport) { fixture in
            let entries = try await fixture.journal.entries()
            let entry = try #require(entries.first { $0.commandId == "legacy-command" })
            #expect(entry.displayText == "Keep this unsent text")
            #expect(entry.phase == .needsReview)
            #expect(entry.command == nil)
            #expect(entry.expiresAtMs == nil)
            #expect(entry.owner?.gatewayStableID.utf8.elementsEqual(" gateway-e\u{301} ".utf8) == true)
            #expect(entry.owner?.routeGeneration == nil)
            if removedAfterCommit != "none" {
                if removedAfterCommit != "metadata" {
                    defaults.removeObject(forKey: "watch.chat.command.queue.v1")
                }
                if removedAfterCommit != "queue" {
                    defaults.removeObject(forKey: "watch.message.outbox.metadata.v1")
                }
                let remainingQueue = defaults.data(forKey: "watch.chat.command.queue.v1")
                let remainingMetadata = defaults.data(forKey: "watch.message.outbox.metadata.v1")
                #expect(try WatchMessageLegacyDefaults.finish(snapshot, defaults: defaults) == false)
                #expect(defaults.data(forKey: "watch.chat.command.queue.v1") == remainingQueue)
                #expect(defaults.data(forKey: "watch.message.outbox.metadata.v1") == remainingMetadata)
                let recovered = try WatchMessageLegacyDefaults.prepare(defaults)
                try await fixture.journal.importLegacy(
                    recovered.legacyImport,
                    nowMs: WatchMessagingPayloadCodec.nowMs())
                #expect(try WatchMessageLegacyDefaults.finish(recovered, defaults: defaults))
                #expect(try await fixture.journal.entries().filter { $0.id == entry.id }.count == 1)
            } else {
                #expect(try WatchMessageLegacyDefaults.finish(snapshot, defaults: defaults))
            }
            #expect(defaults.object(forKey: "watch.chat.command.queue.v1") == nil)
            let remainder = try WatchMessageLegacyDefaults.prepare(defaults)
            let metadataSurvived = removedAfterCommit == "none" || removedAfterCommit == "queue"
            #expect(remainder.legacyImport.recentMessageIDs == (metadataSurvived ? ["old-delivered"] : []))
            // The committed import receipt must survive stale defaults after cleanup or discard.
            _ = try await fixture.journal.discard(id: entry.commandId, exactOwner: entry.owner)
            try await fixture.journal.importLegacy(snapshot.legacyImport, nowMs: WatchMessagingPayloadCodec.nowMs())
            #expect(try await fixture.journal.entries().contains { $0.id == entry.id } == false)
        }
    }

    @Test(arguments: ["queue-bytes", "metadata-bytes", "queue-appears", "metadata-appears"])
    @MainActor func `legacy Watch cleanup preserves both blobs when captured source changes`(
        scenario: String) throws
    {
        let suite = "watch-legacy-changed-\(UUID().uuidString)"
        let defaults = try #require(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        let queueKey = "watch.chat.command.queue.v1"
        let metadataKey = "watch.message.outbox.metadata.v1"
        let queue = try makeLegacyWatchQueue("captured", gateway: "legacy-gateway", text: "Unsent text")
        let metadata = Data(#"{"recentMessageIDs":["old-delivered"]}"#.utf8)
        if scenario != "queue-appears" { defaults.set(queue, forKey: queueKey) }
        if scenario != "metadata-appears" { defaults.set(metadata, forKey: metadataKey) }
        let snapshot = try WatchMessageLegacyDefaults.prepare(defaults)
        let queueChanged = scenario.hasPrefix("queue")
        let changedKey = queueChanged ? queueKey : metadataKey
        var changed = queueChanged ? queue : metadata
        changed.append(0x20)
        defaults.set(changed, forKey: changedKey)

        #expect(try WatchMessageLegacyDefaults.finish(snapshot, defaults: defaults) == false)
        #expect(defaults.data(forKey: queueKey) == (queueChanged ? changed : queue))
        #expect(defaults.data(forKey: metadataKey) == (queueChanged ? metadata : changed))
        let fresh = try WatchMessageLegacyDefaults.prepare(defaults)
        #expect(fresh.legacyImport.messages.first?.id == "captured")
        #expect(fresh.legacyImport.recentMessageIDs == ["old-delivered"])
    }

    @Test(arguments: [
        "prepare-queue", "prepare-metadata", "finish-queue", "finish-metadata", "finish-metadata-after-queue-change",
    ])
    @MainActor func `legacy Watch capture and cleanup reject wrong typed source without removing either blob`(
        scenario: String) throws
    {
        let suite = "watch-legacy-type-\(UUID().uuidString)"
        let defaults = try #require(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        let queueKey = "watch.chat.command.queue.v1"
        let metadataKey = "watch.message.outbox.metadata.v1"
        var queue = Data("[]".utf8)
        let metadata = Data(#"{"recentMessageIDs":[]}"#.utf8)
        defaults.set(queue, forKey: queueKey)
        defaults.set(metadata, forKey: metadataKey)
        let snapshot = try WatchMessageLegacyDefaults.prepare(defaults)
        if scenario == "finish-metadata-after-queue-change" {
            queue.append(0x20)
            defaults.set(queue, forKey: queueKey)
        }
        let badQueue = scenario == "prepare-queue" || scenario == "finish-queue"
        defaults.set("not Data", forKey: badQueue ? queueKey : metadataKey)

        #expect(throws: WatchMessagingError.self) {
            if scenario.hasPrefix("prepare") {
                _ = try WatchMessageLegacyDefaults.prepare(defaults)
            } else {
                _ = try WatchMessageLegacyDefaults.finish(snapshot, defaults: defaults)
            }
        }
        #expect(defaults.string(forKey: badQueue ? queueKey : metadataKey) == "not Data")
        #expect(defaults.data(forKey: badQueue ? metadataKey : queueKey) == (badQueue ? metadata : queue))
    }

    @Test(arguments: [false, true])
    @MainActor func `Watch journal recovery clears only its transient storage warning`(
        priorAdmissionWarning: Bool) async throws
    {
        let defaults = UserDefaults.standard
        let queueKey = "watch.chat.command.queue.v1"
        let metadataKey = "watch.message.outbox.metadata.v1"
        let autoConnectKey = "gateway.autoconnect"
        let previousQueue = defaults.object(forKey: queueKey)
        let previousMetadata = defaults.object(forKey: metadataKey)
        let previousAutoConnect = defaults.object(forKey: autoConnectKey)
        defer {
            defaults.set(previousQueue, forKey: queueKey)
            defaults.set(previousMetadata, forKey: metadataKey)
            defaults.set(previousAutoConnect, forKey: autoConnectKey)
        }
        let malformedQueue = Data("{".utf8)
        defaults.set(malformedQueue, forKey: queueKey)
        defaults.set(Data(#"{"recentMessageIDs":[]}"#.utf8), forKey: metadataKey)
        let (messaging, model) = makeWatchModel(notificationCenter: MockBootstrapNotificationCenter())
        @MainActor func stopModel() async {
            model.voiceWake.stop()
            model.disconnectGateway()
            await model.waitForGatewaySessionResetIfNeeded()
        }
        do {
            try #require(model.watchChatDeliveryWarning == nil)
            var admissionWarning: String?
            if priorAdmissionWarning {
                messaging.emitLegacyChat()
                try #require(await waitForMainActorWork { model.watchChatDeliveryWarning != nil })
                admissionWarning = try #require(model.watchChatDeliveryWarning)
            }
            let previousSnapshotID = messaging.lastSentAppSnapshot?.snapshotId
            messaging.emitAppCommand(makeWatchAppCommand(
                UUID().uuidString, .refresh, sentAt: WatchMessagingPayloadCodec.nowMs()))
            try #require(await waitForMainActorWork {
                guard let snapshot = messaging.lastSentAppSnapshot else { return false }
                return snapshot.snapshotId != previousSnapshotID
            })
            #expect(model.watchChatDeliveryWarning != nil)
            #expect(defaults.data(forKey: queueKey) == malformedQueue)

            defaults.set(Data("[]".utf8), forKey: queueKey)
            let journal = try await model.watchMessageJournal()
            _ = try await journal.entries()
            #expect(defaults.object(forKey: queueKey) == nil)
            #expect(defaults.object(forKey: metadataKey) == nil)
            #expect(model.watchChatDeliveryWarning == admissionWarning)
        } catch {
            await stopModel()
            throw error
        }
        await stopModel()
    }

    @Test @MainActor
    func `fresh phone model imports a new legacy writer after earlier cleanup`() async throws {
        let defaults = UserDefaults.standard
        let queueKey = "watch.chat.command.queue.v1"
        let metadataKey = "watch.message.outbox.metadata.v1"
        let previousQueue = defaults.object(forKey: queueKey)
        let previousMetadata = defaults.object(forKey: metadataKey)
        let gatewayID = "watch-legacy-repeat-\(UUID().uuidString)"
        let firstID = UUID().uuidString
        let secondID = UUID().uuidString
        let (_, firstModel) = makeWatchModel(notificationCenter: MockBootstrapNotificationCenter())
        let databases = try OpenClawClientDatabases(directoryURL: #require(NodeAppModel.chatDatabaseDirectoryURL()))
        defer {
            defaults.set(previousQueue, forKey: queueKey)
            defaults.set(previousMetadata, forKey: metadataKey)
            try? databases.removeGatewayData(gatewayID: gatewayID)
            try? databases.close()
            firstModel.disconnectGateway()
        }
        defaults.removeObject(forKey: metadataKey)
        try defaults.set(makeLegacyWatchQueue(firstID, gateway: gatewayID, text: "First unsent text"), forKey: queueKey)
        let firstJournal = try await firstModel.watchMessageJournal()
        #expect(try await firstJournal.entries().contains { $0.commandId == firstID })
        #expect(defaults.object(forKey: queueKey) == nil)

        try defaults.set(
            makeLegacyWatchQueue(secondID, gateway: gatewayID, text: "Later unsent text"),
            forKey: queueKey)
        let (_, restoredModel) = makeWatchModel(notificationCenter: MockBootstrapNotificationCenter())
        defer { restoredModel.disconnectGateway() }
        let restoredJournal = try await restoredModel.watchMessageJournal()
        let entries = try await restoredJournal.entries().filter { $0.commandId == firstID || $0.commandId == secondID }
        #expect(entries.count == 2)
        let later = try #require(entries.first { $0.commandId == secondID })
        #expect(later.displayText == "Later unsent text")
        #expect(later.phase == .needsReview)
        #expect(later.command == nil)
        #expect(defaults.object(forKey: queueKey) == nil)
    }

    @Test(arguments: [false, true]) @MainActor
    func `committed removal retires Watch transfers before cache cleanup can fail`(recovering: Bool) async throws {
        let (messaging, model) = makeWatchModel(notificationCenter: MockBootstrapNotificationCenter())
        let gatewayID = "watch-erasure-\(UUID())"
        let databases = try #require(await model.prepareClientDatabases())
        let gate = WatchMessageSendGate()
        defer {
            gate.release()
            messaging.sendChatDeliveryReceiptHandler = nil
            try? databases.cacheQueue.write { try $0.execute(sql: "DROP TRIGGER IF EXISTS reject_watch_cleanup") }
            try? databases.removeGatewayData(gatewayID: gatewayID)
            model.disconnectGateway()
        }
        let identity = try #require(OpenClawChatSessionRoutingIdentity(contract: "per-sender|main|main"))
        await databases.store(gatewayID: gatewayID).storeSessionRoutingIdentity(identity)
        let journal = try await model.watchMessageJournal()
        let route = try #require(try await journal.route(gatewayStableID: gatewayID))
        let context = try OpenClawWatchChatDeliveryContext(
            gatewayStableID: gatewayID,
            routeGeneration: #require(route.owner.routeGeneration),
            agentId: "main",
            sessionKey: "main",
            deliverySessionKey: "agent:main:main",
            sessionRoutingContract: identity.contract)
        let command = OpenClawWatchChatDeliveryCommand(
            context: context,
            commandId: UUID().uuidString,
            submittedAtMs: WatchMessagingPayloadCodec.nowMs(),
            body: .chat(text: "Pending Watch message"))
        let retirement = Mutex((cancelled: false, atCacheDelete: Bool?.none))
        let result = messaging.nextSendResult
        messaging.sendChatDeliveryReceiptHandler = { receipt in
            await withTaskCancellationHandler {
                _ = await gate.holdFirstSend(commandID: receipt.commandId)
                return result
            } onCancel: {
                retirement.withLock { $0.cancelled = true }
            }
        }
        try await model.admitWatchChatDelivery(command)
        try #require(try await gate.waitForFirstSend() == command.commandId)
        try await databases.cacheQueue.write { db in
            try db.execute(
                sql: """
                INSERT INTO cached_sessions(gateway_id, session_key, position, updated_at, payload_json)
                VALUES (?, 'watch-cleanup-test', 0, 0, '{}')
                """,
                arguments: [gatewayID])
            db.add(function: DatabaseFunction("fail_watch_cleanup", argumentCount: 0) { _ in
                retirement.withLock { $0.atCacheDelete = $0.cancelled }
                throw DatabaseError(message: "cache cleanup failed")
            })
            try db.execute(sql: """
            CREATE TEMP TRIGGER reject_watch_cleanup BEFORE DELETE ON cached_sessions
            WHEN OLD.session_key = 'watch-cleanup-test'
            BEGIN SELECT fail_watch_cleanup(); END
            """)
        }
        if recovering {
            try databases.stageGatewayRemoval(gatewayID: gatewayID)
            model.setScenePhase(.active)
        } else {
            try #require(await model.stageChatOfflineDataRemoval(gatewayID: gatewayID, replacingPairing: true))
            try await messaging.emitChatDelivery(command)
            let incoming = OpenClawWatchChatDeliveryCommand(
                context: context,
                commandId: UUID().uuidString,
                submittedAtMs: WatchMessagingPayloadCodec.nowMs(),
                body: .chat(text: "Arrived during pairing"))
            let paused = await #expect(throws: OpenClawWatchChatDeliveryError.self) {
                try await messaging.emitChatDelivery(incoming)
            }
            #expect(paused?.code == "gateway_removal_pending")
            model.cancelChatOfflineDataRemoval(gatewayID: gatewayID)
            try await messaging.emitChatDelivery(incoming)
            #expect(try await journal.entries(owner: route.owner).contains { $0.command == incoming })
            try #require(await model.stageChatOfflineDataRemoval(gatewayID: gatewayID, replacingPairing: true))
            #expect(model.commitChatOfflineDataRemoval(gatewayID: gatewayID, replacingPairing: true) == false)
        }
        #expect(databases.hasPendingGatewayRemoval(gatewayID: gatewayID))
        #expect(try await journal.entries(owner: route.owner).isEmpty)
        #expect(retirement.withLock { $0.atCacheDelete } == true)
    }

    @Test(arguments: [true, false])
    @MainActor func `interrupted bootstrap preserves offline work`(registered: Bool) async throws {
        let registry = await GatewayRegistryTestIsolation()
        defer { registry.restore() }
        let gatewayID = "staged-bootstrap-\(UUID())"
        if registered {
            try #require(GatewaySettingsStore.upsertGatewayRegistryEntry(.init(
                stableID: gatewayID,
                kind: .manual,
                name: "Bootstrap",
                host: "localhost",
                port: 443,
                useTLS: true,
                lastConnectedAtMs: nil)))
        }
        let model = NodeAppModel()
        let databases = try #require(await model.prepareClientDatabases())
        defer {
            try? databases.removeGatewayData(gatewayID: gatewayID)
            model.disconnectGateway()
        }
        let journal = try await model.watchMessageJournal()
        let legacyID = UUID().uuidString
        let changed = "Changed \(legacyID)"
        let notes = ["Original", changed].map {
            OpenClawWatchMessageLegacyImport.Message(
                id: legacyID, gatewayStableID: gatewayID, text: $0, submittedAtMs: 1)
        }
        let copies = try await journal.importLegacy(.init(messages: notes, recentMessageIDs: []), nowMs: 2)
        let held = try #require(copies.first { $0.displayText == changed })
        let target = OpenClawChatSessionTarget(sessionKey: "main", agentID: nil)
        let store = databases.store(gatewayID: gatewayID)
        store.saveQuickChatDraft("Offline draft", for: target) { _ in }
        try #require(await store.quickChatDraft(for: target) == "Offline draft")

        try #require(await model.stageChatOfflineDataRemoval(gatewayID: gatewayID, replacingPairing: true))
        #expect(await store.quickChatDraft(for: target) == "Offline draft")
        let relaunched = NodeAppModel()
        defer { relaunched.disconnectGateway() }
        let reopened = try #require(await relaunched.prepareClientDatabases())
        #expect(!reopened.hasPendingGatewayRemoval(gatewayID: gatewayID))
        #expect(await reopened.store(gatewayID: gatewayID).quickChatDraft(for: target) == "Offline draft")
        #expect(try await reopened.watchMessages.entries()
            .contains { $0.displayText == "Original" && $0.owner?.gatewayStableID == gatewayID })
        _ = try await journal.discard(id: held.commandId, exactOwner: held.owner)
    }

    @Test @MainActor func `a disputed Watch copy only blocks Forget for its connection`() async throws {
        let isolation = await GatewayRegistryTestIsolation()
        defer { isolation.restore() }
        let state = try TemporaryOpenClawState(instanceID: "watch-forget-\(UUID())")
        defer { state.restore() }
        let defaults = UserDefaults.standard
        let queue = "watch.chat.command.queue.v1"
        let metadata = "watch.message.outbox.metadata.v1"
        let oldQueue = defaults.object(forKey: queue)
        let oldMetadata = defaults.object(forKey: metadata)
        let owner = "watch-owner-\(UUID())"
        let other = " \(owner) "
        let id = UUID().uuidString
        let (_, model) = makeWatchModel(notificationCenter: MockBootstrapNotificationCenter())
        let fixture = try IngressTestHarness()
        var profile = fixture.profileRows[0]
        profile.stableID = owner
        try #require(GatewaySettingsStore.upsertGatewayRegistryEntry(profile))
        fixture.persisted = try String(data: JSONEncoder().encode(fixture.nextSession), encoding: .utf8)
        let db = try OpenClawClientDatabases(directoryURL: #require(NodeAppModel.chatDatabaseDirectoryURL()))
        var rejectAccessCleanup = true
        var stagedAtAccessCleanup = false
        let ingress = fixture.controller(useSavedProfiles: true, persistence: .init(
            load: { _ in fixture.persisted },
            save: { _, value in fixture.persisted = value
                return true
            },
            delete: { _ in
                stagedAtAccessCleanup = db.hasPendingGatewayRemoval(gatewayID: owner)
                guard !rejectAccessCleanup else { return false }
                fixture.persisted = nil
                return true
            }))
        let access = try await ingress.prepare(
            route: .init(url: fixture.route.url, stableID: owner, tls: nil),
            userInitiated: false,
            admissionCheckpoint: ingress.admissionCheckpoint())
        let session = try #require(access)
        let saved = try #require(fixture.persisted)
        let controller = GatewayConnectionController(appModel: model, startDiscovery: false, ingress: ingress)
        defer {
            defaults.set(oldQueue, forKey: queue)
            defaults.set(oldMetadata, forKey: metadata)
            try? db.removeGatewayData(gatewayID: owner)
            try? db.close()
            model.disconnectGateway()
        }
        defaults.removeObject(forKey: metadata)
        try defaults.set(makeLegacyWatchQueue(id, gateway: owner, text: "Saved"), forKey: queue)
        let journal = try await model.refreshWatchMessageJournal()
        try defaults.set(makeLegacyWatchQueue(id, gateway: owner, text: "Different"), forKey: queue)
        try defaults.set(JSONSerialization.data(withJSONObject: [
            "recentMessageIDs": ["retired"],
            "promptRoutes": [
                ["promptID": "first", "gatewayStableID": other],
                ["promptID": "second", "gatewayStableID": owner],
            ],
        ]), forKey: metadata)
        #expect(await controller.forgetGateway(stableID: owner) == false)
        #expect(GatewaySettingsStore.loadGatewayRegistry().entries.contains { $0.id == profile.id })
        let sessionWasPreserved = fixture.persisted == saved
        #expect(sessionWasPreserved)
        #expect(session.isCurrent())
        let held = try #require(model.heldWatchMessages.first { $0.needsRecovery(beforeForgetting: owner) })
        #expect(held.displayText == "Different")
        #expect(defaults.object(forKey: queue) == nil)
        let cleaned = try #require(defaults.data(forKey: metadata))
        let object = try #require(try JSONSerialization.jsonObject(with: cleaned) as? [String: Any])
        #expect(object["promptRoutes"] as? [[String: String]] == [])
        #expect(!model.hasHeldWatchMessages(for: other))
        let savedEntries = try await journal.entries()
        let original = try #require(savedEntries.first {
            $0.displayText == "Saved" && $0.owner?.gatewayStableID == owner
        })
        let reservation = try #require(savedEntries.first { $0.commandId == id })
        let paired = await GatewayOnboardingReset.prepareForBootstrapPairing(
            appModel: model,
            instanceId: GatewaySettingsStore.currentInstanceID(),
            gatewayStableID: owner,
            disconnectGateway: false)
        #expect(paired)
        let recovered = try await journal.entries()
        #expect(recovered.contains(original) && recovered.contains(reservation) && recovered.contains(held))
        #expect(try await model.discardWatchMessage(held, in: journal) == .applied)
        #expect(try WatchMessageLegacyDefaults.prepare(defaults).legacyImport.recentMessageIDs == ["retired"])
        #expect(await controller.forgetGateway(stableID: owner) == false)
        #expect(stagedAtAccessCleanup)
        #expect(!db.hasPendingGatewayRemoval(gatewayID: owner))
        rejectAccessCleanup = false
        #expect(await controller.forgetGateway(stableID: owner))
        #expect(try await !(journal.entries()).contains { $0.id == original.id })
    }

    @Test(arguments: ["before-stage", "restart-before-commit", "replay-before-commit"])
    @MainActor func `gateway Forget accounts for legacy writes before irreversible cleanup`(
        writeAt: String) async throws
    {
        let defaults = UserDefaults.standard
        let queueKey = "watch.chat.command.queue.v1"
        let metadataKey = "watch.message.outbox.metadata.v1"
        let previousQueue = defaults.object(forKey: queueKey)
        let previousMetadata = defaults.object(forKey: metadataKey)
        let gatewayID = "watch-legacy-forget-\(UUID().uuidString)"
        let firstID = UUID().uuidString
        let laterID = writeAt == "before-stage" ? UUID().uuidString : firstID
        let (_, model) = makeWatchModel(notificationCenter: MockBootstrapNotificationCenter())
        let databases = try OpenClawClientDatabases(directoryURL: #require(NodeAppModel.chatDatabaseDirectoryURL()))
        defer {
            model.cancelChatOfflineDataRemoval(gatewayID: gatewayID)
            defaults.set(previousQueue, forKey: queueKey)
            defaults.set(previousMetadata, forKey: metadataKey)
            try? databases.removeGatewayData(gatewayID: gatewayID)
            try? databases.close()
            model.disconnectGateway()
        }
        defaults.removeObject(forKey: metadataKey)
        try defaults.set(makeLegacyWatchQueue(firstID, gateway: gatewayID, text: "Already imported"), forKey: queueKey)
        let journal = try await model.watchMessageJournal()
        let replay = writeAt == "replay-before-commit"
        let text = replay ? "Already imported" : "Written before Forget"
        let later = try makeLegacyWatchQueue(laterID, gateway: gatewayID, text: text)
        if writeAt == "before-stage" { defaults.set(later, forKey: queueKey) }
        try #require(await model.stageChatOfflineDataRemoval(gatewayID: gatewayID))
        if writeAt == "before-stage" {
            #expect(defaults.object(forKey: queueKey) == nil)
            #expect(try await journal.entries().contains { $0.commandId == laterID })
        } else {
            defaults.set(later, forKey: queueKey)
            if replay {
                #expect(model.commitChatOfflineDataRemoval(gatewayID: gatewayID) == false)
                try #require(await waitForMainActorWork { !databases.hasPendingGatewayRemoval(gatewayID: gatewayID) })
                #expect(model.makeChatOfflineStore(for: gatewayID) != nil)
                #expect(defaults.object(forKey: queueKey) == nil)
                return
            }
            #expect(databases.hasPendingGatewayRemoval(gatewayID: gatewayID))
            let (_, relaunched) = makeWatchModel(notificationCenter: MockBootstrapNotificationCenter())
            defer { relaunched.disconnectGateway() }
            let reopened = try #require(await relaunched.prepareClientDatabases())
            try #require(await waitForMainActorWork { !reopened.hasPendingGatewayRemoval(gatewayID: gatewayID) })
            #expect(defaults.object(forKey: queueKey) == nil)
            let restored = try await relaunched.watchMessageJournal()
            let held = try #require(relaunched.heldWatchMessages
                .first { $0.needsRecovery(beforeForgetting: gatewayID) })
            #expect(held.displayText == "Written before Forget")
            #expect(try await restored.entries().contains(held))
        }
    }

    @Test @MainActor
    func `Gateway settings import Watch messages only for live saved profiles`() async throws {
        let defaults = UserDefaults.standard
        let queue = "watch.chat.command.queue.v1"
        let metadata = "watch.message.outbox.metadata.v1"
        let keys = [queue, metadata, "talk.background.enabled"]
        let saved = keys.map { defaults.object(forKey: $0) }
        let (_, demo) = makeWatchModel(notificationCenter: MockBootstrapNotificationCenter())
        let (_, model) = makeWatchModel(notificationCenter: MockBootstrapNotificationCenter())
        let owner = "gateway-settings-\(UUID().uuidString)"
        let commandID = UUID().uuidString
        let databases = try OpenClawClientDatabases(directoryURL: #require(NodeAppModel.chatDatabaseDirectoryURL()))
        defer {
            for (key, value) in zip(keys, saved) {
                defaults.set(value, forKey: key)
            }
            try? databases.removeGatewayData(gatewayID: owner)
            try? databases.close()
            model.disconnectGateway()
        }
        demo.enterAppleReviewDemoMode()
        let data = try makeLegacyWatchQueue(commandID, gateway: owner, text: "Held")
        defaults.set(data, forKey: queue)
        defaults.removeObject(forKey: metadata)
        await SettingsProTab.prepareGatewayWatchJournal(appModel: demo, hasSavedGateways: true)
        #expect(defaults.data(forKey: queue) == data)
        await SettingsProTab.prepareGatewayWatchJournal(appModel: model, hasSavedGateways: false)
        #expect(defaults.data(forKey: queue) == data)
        await SettingsProTab.prepareGatewayWatchJournal(appModel: model, hasSavedGateways: true)
        try #require(defaults.data(forKey: queue) == nil)
        let imported = try await model.watchMessageJournal().entries().filter { $0.commandId == commandID }
        #expect(imported.count == 1)
        #expect(imported.first?.displayText == "Held")
        #expect(imported.first?.phase == .needsReview)
    }

    @Test @MainActor
    func `simultaneous first Watch journal callers both receive completed preparation`() async throws {
        let defaults = UserDefaults.standard
        let queueKey = "watch.chat.command.queue.v1"
        let metadataKey = "watch.message.outbox.metadata.v1"
        let previousQueue = defaults.object(forKey: queueKey)
        let previousMetadata = defaults.object(forKey: metadataKey)
        let gatewayID = "watch-legacy-concurrent-\(UUID().uuidString)"
        let commandID = UUID().uuidString
        let (_, model) = makeWatchModel(notificationCenter: MockBootstrapNotificationCenter())
        let databases = try OpenClawClientDatabases(directoryURL: #require(NodeAppModel.chatDatabaseDirectoryURL()))
        defer {
            defaults.set(previousQueue, forKey: queueKey)
            defaults.set(previousMetadata, forKey: metadataKey)
            try? databases.removeGatewayData(gatewayID: gatewayID)
            try? databases.close()
            model.disconnectGateway()
        }
        try defaults.set(
            makeLegacyWatchQueue(commandID, gateway: gatewayID, text: "Concurrent preparation"),
            forKey: queueKey)
        defaults.set(Data(#"{"recentMessageIDs":[]}"#.utf8), forKey: metadataKey)

        async let first = model.watchMessageJournal()
        async let second = model.watchMessageJournal()
        let (firstJournal, secondJournal) = try await (first, second)

        #expect(firstJournal === secondJournal)
        let imported = try await firstJournal.entries().filter { $0.commandId == commandID }
        #expect(imported.count == 1)
        #expect(imported.first?.displayText == "Concurrent preparation")
        #expect(imported.first?.phase == .needsReview)
        #expect(imported.first?.command == nil)
        #expect(defaults.object(forKey: queueKey) == nil)
        #expect(defaults.object(forKey: metadataKey) == nil)
    }

    @Test(arguments: ["reply", "accepted-failure", "not-dispatched"])
    @MainActor func `watch completion survives failed transfer and retires only after its exact typed receipt ACK`(
        scenario: String) async throws
    {
        try await withWatchDeliveryFixture { fixture in
            fixture.messaging.sendError = URLError(.networkConnectionLost)
            let command = fixture.command()
            let admitted = try await fixture.coordinator.admit(command)
            let owner = OpenClawWatchMessageOwner(context: command.context)
            if scenario == "not-dispatched" {
                let cache = fixture.databases.store(gatewayID: owner.gatewayStableID)
                try await cache.storeSessionRoutingIdentity(#require(
                    OpenClawChatSessionRoutingIdentity(contract: "global|main|other")))
                await cache.retire()
                // The canonical claim owner settles this routing change before any Gateway dispatch.
                #expect(try await fixture.journal.claim(
                    command, nowMs: WatchMessagingPayloadCodec.nowMs()) == nil)
            } else {
                let claim = try #require(try await fixture.journal.claim(
                    command, nowMs: WatchMessagingPayloadCodec.nowMs()))
                #expect(try await fixture.journal.recordAccepted(claim, runID: command.commandId) == .applied)
                let accepted = try #require(try await fixture.journal.accepted(owner: owner).first)
                let outcome: OpenClawWatchChatDeliveryOutcome = scenario == "reply"
                    ? .reply(text: "Committed reply")
                    : .failed(code: "gateway_run_failed", message: "The accepted Gateway run failed.")
                #expect(try await fixture.journal.recordTerminal(
                    accepted, outcome: outcome, nowMs: WatchMessagingPayloadCodec.nowMs()) == .applied)
            }
            let retained = try #require(try await fixture.journal.pendingReceipts().first)
            let receipt = try #require(retained.receipt)
            let terminal = try #require(receipt.terminal)
            let expectedRunID: String? = scenario == "not-dispatched" ? nil : command.commandId
            #expect(retained.acceptedRunID == expectedRunID)
            #expect(terminal.runId == expectedRunID)
            let expectedTitle = switch scenario {
            case "reply": String(localized: "Reply saved")
            case "accepted-failure": String(localized: "Run failed")
            default: String(localized: "Not sent")
            }
            #expect(WatchMessageJournalView.statusTitle(retained) == expectedTitle)
            await fixture.coordinator.resume(gatewayStableID: nil)
            try #require(await waitForMainActorWork { fixture.messaging.sentChatReceipts.contains(receipt) })
            #expect(try await fixture.journal.entries().first?.phase == .receiptReady)
            fixture.messaging.sendError = nil
            let replay = try await fixture.coordinator.admit(command)
            #expect(replay.receipt == receipt)
            #expect(replay.admittedAtMs == admitted.admittedAtMs)
            #expect(replay.acceptedRunID == expectedRunID)
            let acknowledgment = OpenClawWatchChatDeliveryReceiptAck(
                context: command.context, commandId: command.commandId, receiptId: terminal.receiptId)
            try await fixture.coordinator.acknowledge(acknowledgment)
            try await fixture.coordinator.acknowledge(acknowledgment)
            #expect(try await fixture.journal.entries().first?.phase == .received)
            #expect(try await fixture.journal.pendingReceipts().isEmpty)
        }
    }

    @Test(arguments: ["activation", "retired-interactive"])
    @MainActor func `Watch receipt recovery survives a resume before the old transfer exits`(
        suspension: String) async throws
    {
        try await withWatchDeliveryFixture { fixture in
            let command = fixture.command()
            let owner = OpenClawWatchMessageOwner(context: command.context)
            _ = try await fixture.journal.admit(command, nowMs: WatchMessagingPayloadCodec.nowMs())
            let claim = try #require(try await fixture.journal.claim(
                command, nowMs: WatchMessagingPayloadCodec.nowMs()))
            try #require(try await fixture.journal.recordAccepted(claim, runID: command.commandId) == .applied)
            let accepted = try #require(try await fixture.journal.accepted(owner: owner).first)
            try #require(try await fixture.journal.recordTerminal(
                accepted,
                outcome: .reply(text: "Retained reply"),
                nowMs: WatchMessagingPayloadCodec.nowMs()) == .applied)
            let receipt = try #require(try await fixture.journal.pendingReceipts().first?.receipt)
            let activation = WatchSessionActivationGate()
            try #require(activation.beginActivation())
            activation.complete(activated: suspension != "activation", errorDescription: "previous activation failed")
            let oldTransfer = WatchMessageSendGate()
            let successfulTransfers = WatchMessageSendGate()
            successfulTransfers.release()
            defer { oldTransfer.release() }
            fixture.messaging.sendChatDeliveryReceiptHandler = { receipt in
                try await WatchConnectivityTransport.deliverPayload(
                    prepareSession: { @Sendable in
                        do {
                            try await activation.waitUntilActivated()
                        } catch {
                            // Hold the previous activation error while the recovered session requests replay.
                            _ = await oldTransfer.holdFirstSend(commandID: receipt.commandId)
                            throw error
                        }
                    },
                    sendImmediately: { @Sendable _ in
                        if suspension == "retired-interactive",
                           await oldTransfer.holdFirstSend(commandID: receipt.commandId) == 1
                        {
                            throw URLError(.networkConnectionLost)
                        }
                        _ = await successfulTransfers.holdFirstSend(commandID: receipt.commandId)
                        return true
                    },
                    enqueue: { @Sendable _ in
                        Issue.record("Failed activation or retired delivery must not enqueue a background transfer")
                        return "transferUserInfo"
                    })
            }
            await fixture.coordinator.resume(gatewayStableID: nil)
            // Await transport entry without repeatedly rescheduling the main actor.
            try #require(try await oldTransfer.waitForFirstSend() == command.commandId)
            try #require(oldTransfer.commandIDs == [command.commandId])
            if suspension == "activation" {
                try #require(activation.beginActivation())
                activation.complete(activated: true, errorDescription: nil)
            } else {
                try fixture.databases.stageGatewayRemoval(gatewayID: owner.gatewayStableID)
                fixture.coordinator.retire(gatewayStableID: owner.gatewayStableID)
                try fixture.databases.cancelGatewayRemoval(gatewayID: owner.gatewayStableID)
            }
            // The new wake must survive the occupied task; no further event rescues it after release.
            await fixture.coordinator.resume(gatewayStableID: nil)
            oldTransfer.release()
            try #require(try await successfulTransfers.waitForFirstSend() == command.commandId)
            try #require(successfulTransfers.commandIDs == [command.commandId])
            #expect(fixture.messaging.sentChatReceipts == [receipt, receipt])
            #expect(try await fixture.journal.pendingReceipts().first?.receipt == receipt)
            let terminal = try #require(receipt.terminal)
            try await fixture.coordinator.acknowledge(.init(
                context: command.context, commandId: command.commandId, receiptId: terminal.receiptId))
            #expect(try await fixture.journal.pendingReceipts().isEmpty)
            #expect(try await fixture.journal.entries().first?.phase == .received)
        }
    }

    @Test(arguments: ["ambiguous-response", "acceptance-write"])
    @MainActor func `watch journal holds each send independently and never replays accepted or ambiguous work`(
        failure: String) async throws
    {
        try await withWatchDeliveryFixture { fixture in
            let gate = WatchMessageSendGate()
            var storageWarnings: [String] = []
            let warningEvents = AsyncStream<String>.makeStream(bufferingPolicy: .bufferingNewest(1))
            let terminalReceipts = AsyncStream<String>.makeStream(bufferingPolicy: .bufferingNewest(2))
            defer {
                warningEvents.continuation.finish()
                terminalReceipts.continuation.finish()
            }
            let sendResult = fixture.messaging.nextSendResult
            fixture.messaging.sendChatDeliveryReceiptHandler = { receipt in
                if receipt.terminal != nil { terminalReceipts.continuation.yield(receipt.commandId) }
                return sendResult
            }
            func waitForTerminalReceipt(_ commandID: String) async throws -> Bool {
                try await AsyncTimeout.withTimeout(seconds: 2, onTimeout: { URLError(.timedOut) }) {
                    for await receivedID in terminalReceipts.stream where receivedID == commandID {
                        return true
                    }
                    return false
                }
            }
            let coordinator = WatchReplyCoordinator(
                journal: fixture.journal,
                gateway: fixture.gateway,
                messaging: fixture.messaging,
                reportStorageWarning: { message in
                    if let message {
                        storageWarnings.append(message)
                        warningEvents.continuation.yield(message)
                    }
                },
                chatChanged: { _ in })
            @MainActor func stopCoordinator() async {
                gate.release()
                await coordinator.stopAndWait()
            }
            do {
                if failure == "acceptance-write" {
                    try await fixture.databases.stateQueue.write { db in
                        try db.execute(sql: """
                        CREATE TRIGGER reject_watch_acceptance BEFORE UPDATE OF phase ON watch_message_journal
                        WHEN OLD.command_id = 'second-watch-send' AND OLD.phase = 'sending' AND NEW.phase = 'accepted'
                        BEGIN SELECT RAISE(ABORT, 'fixture acceptance write failure'); END;
                        """)
                    }
                }
                let socket = GatewayTestWebSocketTask(sendHook: { socket, message, _ in
                    let data: Data = switch message {
                    case let .data(value): value
                    case let .string(value): Data(value.utf8)
                    @unknown default: Data()
                    }
                    let frame = try #require(JSONSerialization.jsonObject(with: data) as? [String: Any])
                    let requestID = try #require(frame["id"] as? String)
                    let response: [String: Any]
                    switch frame["method"] as? String {
                    case "agents.list":
                        response = [
                            "type": "res",
                            "id": requestID,
                            "ok": true,
                            "payload": [
                                "scope": "per-sender",
                                "mainKey": "main",
                                "defaultId": "main",
                                "agents": [],
                            ],
                        ]
                    case "chat.send":
                        let params = try #require(frame["params"] as? [String: Any])
                        let commandID = try #require(params["idempotencyKey"] as? String)
                        #expect(params["agentId"] as? String == "researcher")
                        #expect(params["sessionKey"] as? String == "agent:researcher:main")
                        #expect(params["thinking"] as? String == "low")
                        _ = await gate.holdFirstSend(commandID: commandID)
                        if failure == "ambiguous-response", commandID == "second-watch-send" {
                            response = [
                                "type": "res",
                                "id": requestID,
                                "ok": false,
                                "error": ["code": "UNAVAILABLE", "message": "Response lost after admission"],
                            ]
                        } else {
                            response = [
                                "type": "res",
                                "id": requestID,
                                "ok": true,
                                "payload": ["runId": commandID, "status": "started"],
                            ]
                        }
                    default:
                        return
                    }
                    try socket.emitReceiveSuccess(.data(JSONSerialization.data(withJSONObject: response)))
                }, receiveHook: { socket, index in
                    if index == 0 { return .data(GatewayWebSocketTestSupport.connectChallengeData()) }
                    return .data(GatewayWebSocketTestSupport.connectOkData(
                        id: socket.snapshotConnectRequestID() ?? "connect",
                        capabilities: [GatewayServerCapability.chatSendRoutingContract.rawValue]))
                })
                var options = GatewayWebSocketTestSupport.identityFreeOperatorConnectOptions
                options.deviceAuthGatewayID = fixture.context.gatewayStableID
                options.allowStoredDeviceAuth = false
                try await fixture.gateway.connect(
                    url: #require(URL(string: "ws://watch-journal-test.invalid")),
                    credentials: .init(),
                    connectOptions: options,
                    sessionBox: WebSocketSessionBox(session: GatewayTestWebSocketSession(taskFactory: { socket })),
                    onConnected: {},
                    onDisconnected: { _ in },
                    onInvoke: { BridgeInvokeResponse(id: $0.id, ok: true) })
                let body = OpenClawWatchChatDeliveryBody.quickReply(
                    promptId: "issued-prompt", actionId: "done", actionLabel: nil, note: nil)
                let first = fixture.command(id: "first-watch-send", body: body)
                let second = fixture.command(id: "second-watch-send", body: body)
                try await coordinator.admit(first)
                // Admission starts transport work asynchronously; observe entry before inspecting its held claim.
                try #require(try await gate.waitForFirstSend() == first.commandId)
                #expect(gate.commandIDs == [first.commandId])
                let firstClaim = try #require(try await fixture.journal.entries().first {
                    $0.commandId == first.commandId
                })
                try await coordinator.admit(second)
                if failure == "acceptance-write" {
                    // Wait on the owner callback so this test does not compete for its MainActor turn.
                    let reportedStorageFailure = try await AsyncTimeout.withTimeout(
                        seconds: 2,
                        onTimeout: { URLError(.timedOut) })
                    {
                        var iterator = warningEvents.stream.makeAsyncIterator()
                        return await iterator.next()
                    }
                    try #require(reportedStorageFailure != nil)
                    #expect(!storageWarnings.isEmpty)
                    let failed = try #require(try await fixture.journal.entries().first {
                        $0.commandId == second.commandId
                    })
                    #expect(failed.phase == .sending)
                    #expect(failed.acceptedRunID == nil)
                    try await fixture.databases.stateQueue.write { db in
                        try db.execute(sql: "DROP TRIGGER reject_watch_acceptance")
                    }
                    // Retry only local settlement on the same owners, while the sibling's real send is still held.
                    await coordinator.resume(gatewayStableID: fixture.context.gatewayStableID)
                    #expect(try await waitForTerminalReceipt(second.commandId))
                    let completed = try #require(try await fixture.journal.entries().first {
                        $0.commandId == second.commandId
                    })
                    #expect(completed.phase == .receiptReady)
                    #expect(completed.attemptVersion == failed.attemptVersion)
                    #expect(completed.acceptedRunID == second.commandId)
                    #expect(completed.receipt?.terminal?.outcome == .forwarded)
                    #expect(completed.receipt?.terminal?.runId == second.commandId)
                } else {
                    try await coordinator.admit(first)
                    try #require(try await waitForTerminalReceipt(second.commandId))
                    let secondRow = try #require(try await fixture.journal.entries().first {
                        $0.commandId == second.commandId
                    })
                    switch secondRow.receipt?.terminal?.outcome {
                    case .uncertain?: break
                    default: Issue.record("a non-pre-dispatch error must remain explicitly uncertain")
                    }
                    #expect(storageWarnings.isEmpty)
                }
                try await coordinator.admit(second)
                await coordinator.resume(gatewayStableID: fixture.context.gatewayStableID)
                #expect(gate.commandIDs == [first.commandId, second.commandId])
                let held = try #require(try await fixture.journal.entries().first {
                    $0.commandId == first.commandId
                })
                #expect(held.phase == .sending)
                #expect(held.attemptVersion == firstClaim.attemptVersion)
                #expect(held.acceptedRunID == nil)
                #expect(held.receipt?.terminal == nil)
                gate.release()
                try #require(try await waitForTerminalReceipt(first.commandId))
                let firstRow = try #require(try await fixture.journal.entries().first {
                    $0.commandId == first.commandId
                })
                #expect(firstRow.acceptedRunID == first.commandId)
                #expect(firstRow.receipt?.terminal?.outcome == .forwarded)
                #expect(gate.commandIDs == [first.commandId, second.commandId])
            } catch {
                await stopCoordinator()
                throw error
            }
            await stopCoordinator()
        }
    }

    @Test @MainActor
    func `Watch route lease cannot send an expired command as its replacement`() async throws {
        try await withWatchDeliveryFixture { fixture in
            let leaseGate = WatchMessageSendGate()
            let receipts = AsyncStream<OpenClawWatchChatDeliveryReceipt>
                .makeStream(bufferingPolicy: .bufferingNewest(8))
            let sendResult = fixture.messaging.nextSendResult
            fixture.messaging.sendChatDeliveryReceiptHandler = { receipt in
                receipts.continuation.yield(receipt)
                return sendResult
            }
            defer {
                fixture.messaging.sendChatDeliveryReceiptHandler = nil
                receipts.continuation.finish()
            }
            var sentCommandIDs: [String] = []
            var sentTexts: [String] = []
            let recordSend: @MainActor @Sendable (String, String) -> Void = { commandID, text in
                sentCommandIDs.append(commandID)
                sentTexts.append(text)
            }
            @MainActor func stopCoordinator() async {
                leaseGate.release()
                await fixture.coordinator.stopAndWait()
            }
            do {
                let socket = GatewayTestWebSocketTask(sendHook: { socket, message, _ in
                    let data: Data = switch message {
                    case let .data(value): value
                    case let .string(value): Data(value.utf8)
                    @unknown default: Data()
                    }
                    let frame = try #require(JSONSerialization.jsonObject(with: data) as? [String: Any])
                    let requestID = try #require(frame["id"] as? String)
                    let payload: [String: Any]
                    switch frame["method"] as? String {
                    case "agents.list":
                        _ = await leaseGate.holdFirstSend(commandID: requestID)
                        payload = ["scope": "per-sender", "mainKey": "main", "defaultId": "main", "agents": []]
                    case "chat.send":
                        let params = try #require(frame["params"] as? [String: Any])
                        let commandID = try #require(params["idempotencyKey"] as? String)
                        let text = try #require(params["message"] as? String)
                        #expect(params["agentId"] as? String == "researcher")
                        #expect(params["sessionKey"] as? String == "agent:researcher:main")
                        await recordSend(commandID, text)
                        payload = ["runId": commandID, "status": "started"]
                    default:
                        return
                    }
                    try socket.emitReceiveSuccess(.data(JSONSerialization.data(withJSONObject: [
                        "type": "res", "id": requestID, "ok": true, "payload": payload,
                    ])))
                }, receiveHook: { socket, index in
                    if index == 0 { return .data(GatewayWebSocketTestSupport.connectChallengeData()) }
                    return .data(GatewayWebSocketTestSupport.connectOkData(
                        id: socket.snapshotConnectRequestID() ?? "connect",
                        capabilities: [GatewayServerCapability.chatSendRoutingContract.rawValue]))
                })
                var options = GatewayWebSocketTestSupport.identityFreeOperatorConnectOptions
                options.deviceAuthGatewayID = fixture.context.gatewayStableID
                options.allowStoredDeviceAuth = false
                try await fixture.gateway.connect(
                    url: #require(URL(string: "ws://watch-journal-test.invalid")),
                    credentials: .init(),
                    connectOptions: options,
                    sessionBox: WebSocketSessionBox(session: GatewayTestWebSocketSession(taskFactory: { socket })),
                    onConnected: {},
                    onDisconnected: { _ in },
                    onInvoke: { BridgeInvokeResponse(id: $0.id, ok: true) })
                let now = WatchMessagingPayloadCodec.nowMs()
                let original = OpenClawWatchChatDeliveryCommand(
                    context: fixture.context,
                    commandId: "reused-watch-command",
                    submittedAtMs: now - OpenClawWatchChatDeliveryCodec.lifetimeMs + 60000,
                    body: .quickReply(promptId: "old-prompt", actionId: "old-action", actionLabel: nil, note: nil))
                let replacement = OpenClawWatchChatDeliveryCommand(
                    context: original.context,
                    commandId: original.commandId,
                    submittedAtMs: now,
                    body: .quickReply(promptId: "new-prompt", actionId: "new-action", actionLabel: nil, note: nil))
                try await fixture.coordinator.admit(original)
                _ = try #require(try await leaseGate.waitForFirstSend())
                #expect(leaseGate.commandIDs.count == 1)
                // Advance the journal's existing maintenance clock, not the Gateway or a test-only scheduler.
                #expect(try await fixture.journal.pruneExpired(nowMs: original.expiresAtMs) == 1)
                let admitted = try await fixture.coordinator.admit(replacement)
                #expect(admitted.command == replacement)
                #expect(admitted.phase == .queued)
                #expect(admitted.acceptedRunID == nil)
                #expect(sentTexts.isEmpty)
                leaseGate.release()
                let completed = try await AsyncTimeout.withTimeout(
                    seconds: 2,
                    onTimeout: { URLError(.timedOut) })
                {
                    for await receipt in receipts.stream
                        where receipt.commandId == replacement.commandId && receipt.terminal?.outcome == .forwarded
                    {
                        return true
                    }
                    return false
                }
                #expect(completed)
                await stopCoordinator()
                let stored = try #require(try await fixture.journal.entries().first)
                #expect(stored.command == replacement)
                #expect(stored.phase == .receiptReady)
                #expect(stored.acceptedRunID == replacement.commandId)
                #expect(stored.receipt?.terminal?.outcome == .forwarded)
                #expect(sentCommandIDs == [replacement.commandId])
                #expect(sentTexts == [replacement.text])
            } catch {
                await stopCoordinator()
                throw error
            }
        }
    }

    @Test(arguments: ["history", "legacy", "budget", "removal", "side", "side-error"])
    @MainActor func `Watch reconnect resumes accepted readback after the old observer exits`(
        scenario: String) async throws
    {
        try await withWatchDeliveryFixture { fixture in
            let receipts = AsyncStream<OpenClawWatchChatDeliveryReceipt>
                .makeStream(bufferingPolicy: .bufferingNewest(8))
            let sendResult = fixture.messaging.nextSendResult
            fixture.messaging.sendChatDeliveryReceiptHandler = { receipt in
                receipts.continuation.yield(receipt)
                return sendResult
            }
            defer {
                fixture.messaging.sendChatDeliveryReceiptHandler = nil
                receipts.continuation.finish()
            }
            let side = scenario.hasPrefix("side")
            let command = side ? fixture.command(body: .chat(text: "/btw question")) : fixture.command()
            let expected: OpenClawWatchChatDeliveryOutcome = switch scenario {
            case "side": .reply(text: "Side answer")
            case "side-error": .failed(code: "gateway_run_failed", message: "Side failure")
            default: .reply(text: "Recovered after reconnect")
            }
            let owner = OpenClawWatchMessageOwner(context: command.context)
            _ = try await fixture.journal.admit(command, nowMs: WatchMessagingPayloadCodec.nowMs())
            let claim = try #require(try await fixture.journal.claim(
                command, nowMs: WatchMessagingPayloadCodec.nowMs()))
            try #require(try await fixture.journal.recordAccepted(claim, runID: command.commandId) == .applied)
            let historyGate = WatchMessageSendGate()
            let requests = WatchMessageSendGate()
            requests.release()
            defer { historyGate.release() }

            func socket(holdingHistory: Bool) -> GatewayTestWebSocketTask {
                GatewayTestWebSocketTask(sendHook: { socket, message, _ in
                    let data: Data = switch message {
                    case let .data(value): value
                    case let .string(value): Data(value.utf8)
                    @unknown default: Data()
                    }
                    let frame = try #require(JSONSerialization.jsonObject(with: data) as? [String: Any])
                    let method = try #require(frame["method"] as? String)
                    if method == "connect" { return }
                    let attempt = await requests.holdFirstSend(commandID: method)
                    let payload: [String: Any]
                    switch method {
                    case "agent.wait" where ["side", "legacy"].contains(scenario) && attempt == 2:
                        payload = ["status": "timeout", "runId": command.commandId]
                    case "agent.wait":
                        var reply: [String: Any] = ["text": "Ordinary output"]
                        if side {
                            reply["btw"] = ["question": "question"]
                            reply["text"] = scenario == "side" ? "Side answer" : "Side failure"
                            reply["isError"] = scenario == "side-error"
                        }
                        payload = [
                            "status": "ok", "runId": holdingHistory ? "another-run" : command.commandId,
                            "payloads": [reply],
                        ]
                    case "chat.history":
                        if holdingHistory {
                            _ = await historyGate.holdFirstSend(commandID: command.commandId)
                        } else if scenario == "legacy",
                                  (frame["params"] as? [String: Any])?["inputRunIds"] != nil
                        {
                            let message = "invalid chat.history params: at root: unexpected property 'inputRunIds'"
                            try socket.emitReceiveSuccess(.data(GatewayWebSocketTestSupport.errorResponseData(
                                id: #require(frame["id"] as? String),
                                code: "INVALID_REQUEST",
                                message: message,
                                details: [:])))
                            return
                        }
                        if holdingHistory || side {
                            payload = ["sessionKey": command.context.deliverySessionKey, "messages": []]
                        } else {
                            var messages: [[String: Any]] = [[
                                "role": "assistant",
                                "content": [["type": "text", "text": "Recovered after reconnect"]],
                                "stopReason": "stop",
                                "__openclaw": ["runId": command.commandId],
                            ]]
                            if scenario == "budget" {
                                // The accepted reply fits the server's 512 KiB recovery window, but not a UI page.
                                let newer: [[String: Any]] = (0..<40).map { index in
                                    ["role": "user", "content": [[
                                        "type": "text",
                                        "text": "Newer \(index): " + String(repeating: "x", count: 8192),
                                    ]]]
                                }
                                let maxBytes = (frame["params"] as? [String: Any])?["maxBytes"] as? Int ??
                                    512 * 1024
                                messages += newer
                                while try JSONSerialization.data(withJSONObject: messages).count > maxBytes {
                                    messages.removeFirst()
                                }
                            }
                            payload = ["sessionKey": command.context.deliverySessionKey, "messages": messages]
                        }
                    default:
                        Issue.record("Accepted recovery unexpectedly requested \(method)")
                        return
                    }
                    try socket.emitReceiveSuccess(.data(JSONSerialization.data(withJSONObject: [
                        "type": "res", "id": #require(frame["id"] as? String), "ok": true, "payload": payload,
                    ])))
                }, receiveHook: { socket, index in
                    if index == 0 { return .data(GatewayWebSocketTestSupport.connectChallengeData()) }
                    return .data(GatewayWebSocketTestSupport.connectOkData(
                        id: socket.snapshotConnectRequestID() ?? "connect",
                        capabilities: [GatewayServerCapability.chatSendRoutingContract.rawValue]))
                })
            }

            func connect(_ socket: GatewayTestWebSocketTask) async throws {
                var options = GatewayWebSocketTestSupport.identityFreeOperatorConnectOptions
                options.deviceAuthGatewayID = fixture.context.gatewayStableID
                options.allowStoredDeviceAuth = false
                try await fixture.gateway.connect(
                    url: #require(URL(string: "ws://watch-journal-test.invalid")),
                    credentials: .init(),
                    connectOptions: options,
                    sessionBox: WebSocketSessionBox(session: GatewayTestWebSocketSession(taskFactory: { socket })),
                    onConnected: {},
                    onDisconnected: { _ in },
                    onInvoke: { BridgeInvokeResponse(id: $0.id, ok: true) })
            }

            try await connect(socket(holdingHistory: true))
            let previousRoute = try #require(await fixture.gateway.currentRoute())
            await fixture.coordinator.resume(gatewayStableID: owner.gatewayStableID)
            try #require(try await historyGate.waitForFirstSend() == command.commandId)
            #expect(historyGate.commandIDs == [command.commandId])
            await fixture.gateway.disconnect()
            if scenario == "removal" {
                try fixture.databases.stageGatewayRemoval(gatewayID: owner.gatewayStableID)
                fixture.coordinator.retire(gatewayStableID: owner.gatewayStableID)
                try fixture.databases.cancelGatewayRemoval(gatewayID: owner.gatewayStableID)
            }
            try await connect(socket(holdingHistory: false))
            #expect(await fixture.gateway.currentRoute() != previousRoute)
            // Reconnect requests recovery while the previous socket callback is still held.
            await fixture.coordinator.resume(gatewayStableID: owner.gatewayStableID)
            historyGate.release()
            let recovered = try await AsyncTimeout.withTimeout(
                seconds: 2,
                onTimeout: { URLError(.timedOut) })
            {
                for await receipt in receipts.stream
                    where receipt.commandId == command.commandId && receipt.isFinal
                {
                    return receipt.outcome == expected
                }
                return false
            }
            #expect(recovered)
            if scenario == "legacy" {
                #expect(Array(requests.commandIDs.suffix(2)) == ["chat.history", "chat.history"])
            }
            #expect(!requests.commandIDs.contains("chat.send"))
            let stored = try #require(try await fixture.journal.entries(owner: owner).first)
            #expect(stored.receipt?.terminal?.outcome == expected)
            #expect(stored.receipt?.terminal?.isSideAnswer == (scenario == "side"))
            #expect(fixture.chatChanges == [fixture.context])
            #expect(stored.attemptVersion == claim.attemptVersion)
        }
    }

    @Test(arguments: ["connected", "offline-known", "offline-unselected"])
    @MainActor func `recovered accepted Watch quick replies finish without another Gateway request`(
        recovery: String) async throws
    {
        try await withWatchDeliveryFixture { fixture in
            let command = fixture.command(body: .quickReply(
                promptId: "issued-prompt", actionId: "done", actionLabel: nil, note: nil))
            let owner = OpenClawWatchMessageOwner(context: command.context)
            _ = try await fixture.journal.admit(command, nowMs: WatchMessagingPayloadCodec.nowMs())
            let claim = try #require(try await fixture.journal.claim(
                command, nowMs: WatchMessagingPayloadCodec.nowMs()))
            #expect(try await fixture.journal.recordAccepted(claim, runID: command.commandId) == .applied)
            let accepted = try #require(try await fixture.journal.accepted(owner: owner).first)
            #expect(accepted.acceptedRunID == command.commandId)
            #expect(accepted.receipt?.terminal == nil)
            await fixture.coordinator.stopAndWait()
            try fixture.databases.close()
            let reopened = try OpenClawClientDatabases(directoryURL: fixture.directory)
            defer { try? reopened.close() }
            let journal = reopened.watchMessages
            let coordinator = WatchReplyCoordinator(
                journal: journal,
                gateway: fixture.gateway,
                messaging: fixture.messaging,
                reportStorageWarning: { message in
                    if message != nil { Issue.record("unexpected recovery storage failure") }
                },
                chatChanged: { _ in })

            let socket = GatewayTestWebSocketTask(sendHook: { _, _, index in
                if index > 0 { throw URLError(.unsupportedURL) }
            })
            if recovery == "connected" {
                var options = GatewayWebSocketTestSupport.identityFreeOperatorConnectOptions
                options.deviceAuthGatewayID = fixture.context.gatewayStableID
                options.allowStoredDeviceAuth = false
                try await fixture.gateway.connect(
                    url: #require(URL(string: "ws://watch-journal-test.invalid")),
                    credentials: .init(),
                    connectOptions: options,
                    sessionBox: WebSocketSessionBox(session: GatewayTestWebSocketSession(taskFactory: { socket })),
                    onConnected: {},
                    onDisconnected: { _ in },
                    onInvoke: { BridgeInvokeResponse(id: $0.id, ok: true) })
                try #require(await fixture.gateway.currentRoute(ifGatewayID: owner.gatewayStableID) != nil)
            } else {
                #expect(await fixture.gateway.currentRoute() == nil)
            }
            let sendsBeforeRecovery = socket.snapshotSendCount()

            await coordinator.resume(gatewayStableID: recovery == "offline-unselected" ? nil : owner.gatewayStableID)
            // Reopened acceptance is sufficient, even with no connected or selected Gateway.
            let recovered = await waitForMainActorWork {
                socket.snapshotSendCount() > sendsBeforeRecovery || fixture.messaging.sentChatReceipts.contains {
                    $0.commandId == command.commandId && $0.terminal != nil
                }
            }
            await coordinator.stopAndWait()
            #expect(recovered)
            let completed = try #require(try await journal.entries(owner: owner).first)
            let terminal = completed.receipt?.terminal
            #expect(completed.phase == .receiptReady)
            #expect(terminal?.outcome == .forwarded)
            #expect(terminal?.runId == command.commandId)
            #expect(completed.attemptVersion == claim.attemptVersion)
            #expect(fixture.messaging.sentChatReceipts.contains { $0 == completed.receipt })
            #expect(socket.snapshotSendCount() == sendsBeforeRecovery)
        }
    }

    @Test @MainActor
    func `mirrored Watch action uses the cold canonical registry and commits phone custody`() async throws {
        let (_, model) = makeWatchModel(notificationCenter: MockBootstrapNotificationCenter())
        let previous = OpenClawAppModelRegistry.appModel
        OpenClawAppModelRegistry.appModel = model
        let gatewayID = "watch-cold-notification-\(UUID().uuidString)"
        let databases = try OpenClawClientDatabases(directoryURL: #require(NodeAppModel.chatDatabaseDirectoryURL()))
        defer {
            OpenClawAppModelRegistry.appModel = previous
            try? databases.removeGatewayData(gatewayID: gatewayID)
            try? databases.close()
            model.disconnectGateway()
        }
        let identity = try #require(OpenClawChatSessionRoutingIdentity(
            scope: "per-sender", mainSessionKey: "main", defaultAgentID: "main"))
        let cache = databases.store(gatewayID: gatewayID)
        await cache.storeSessionRoutingIdentity(identity)
        await cache.retire()
        let journal = try await model.watchMessageJournal()
        let route = try #require(try await journal.route(gatewayStableID: gatewayID))
        let context = try OpenClawWatchChatDeliveryContext(
            gatewayStableID: gatewayID,
            routeGeneration: #require(route.owner.routeGeneration),
            agentId: "main",
            sessionKey: "main",
            deliverySessionKey: "agent:main:main",
            sessionRoutingContract: identity.contract)
        let userInfo: [AnyHashable: Any] = try [
            WatchPromptNotificationBridge.typeKey: WatchPromptNotificationBridge.typeValue,
            WatchPromptNotificationBridge.promptIDKey: "cold-prompt",
            WatchPromptNotificationBridge.gatewayStableIDKey: gatewayID,
            WatchPromptNotificationBridge.sessionKeyKey: "main",
            WatchPromptNotificationBridge.chatDeliveryContextKey: OpenClawWatchChatDeliveryCodec.encode(context),
            WatchPromptNotificationBridge.actionPrimaryIDKey: "done",
        ]
        let action = try #require(OpenClawAppDelegate.parseWatchPromptAction(
            actionIdentifier: WatchPromptNotificationBridge.actionPrimaryIdentifier, userInfo: userInfo))
        let delegate = OpenClawAppDelegate()
        #expect(delegate.appModel == nil)
        await delegate.routeWatchPromptAction(action, notificationCenter: MockBootstrapNotificationCenter())
        let row = try #require(try await journal.entries(owner: route.owner).first)
        #expect(row.destination == .phone)
        #expect(row.command?.context == context)
        #expect(row.phase == .queued)
    }

    @Test(arguments: ["reachable", "refresh", "refresh-command", "canceled-forget"])
    @MainActor func `Watch recovery retries a retained terminal receipt without a Gateway reconnect`(
        trigger: String) async throws
    {
        let (messaging, model) = makeWatchModel(notificationCenter: MockBootstrapNotificationCenter())
        messaging.sendError = URLError(.networkConnectionLost)
        let gatewayID = "watch-receipt-recovery-\(UUID().uuidString)"
        let databases = try OpenClawClientDatabases(directoryURL: #require(NodeAppModel.chatDatabaseDirectoryURL()))
        defer {
            try? databases.removeGatewayData(gatewayID: gatewayID)
            try? databases.close()
            model.disconnectGateway()
        }
        let identity = try #require(OpenClawChatSessionRoutingIdentity(
            scope: "per-sender", mainSessionKey: "main", defaultAgentID: "main"))
        let cache = databases.store(gatewayID: gatewayID)
        await cache.storeSessionRoutingIdentity(identity)
        await cache.retire()
        let journal = try await model.watchMessageJournal()
        try await journal.recoverInterruptedWork(nowMs: WatchMessagingPayloadCodec.nowMs())
        let route = try #require(try await journal.route(gatewayStableID: gatewayID))
        let context = try OpenClawWatchChatDeliveryContext(
            gatewayStableID: gatewayID,
            routeGeneration: #require(route.owner.routeGeneration),
            agentId: "main",
            sessionKey: "main",
            deliverySessionKey: "agent:main:main",
            sessionRoutingContract: identity.contract)
        let command = OpenClawWatchChatDeliveryCommand(
            context: context,
            commandId: UUID().uuidString,
            submittedAtMs: WatchMessagingPayloadCodec.nowMs(),
            body: .chat(text: "Receipt retry control"))
        try await model.admitWatchChatDelivery(command)
        let claim = try #require(try await journal.claim(
            command, nowMs: WatchMessagingPayloadCodec.nowMs()))
        #expect(try await journal.recordAccepted(claim, runID: command.commandId) == .applied)
        let accepted = try #require(try await journal.accepted(owner: route.owner).first)
        #expect(try await journal.recordTerminal(
            accepted, outcome: .reply(text: "Retained reply"), nowMs: WatchMessagingPayloadCodec.nowMs()) == .applied)
        try await model.admitWatchChatDelivery(command)
        try #require(await waitForMainActorWork {
            messaging.sentChatReceipts.contains { $0.commandId == command.commandId && $0.terminal != nil }
        })
        let receipt = try #require(try await journal.pendingReceipts(owner: route.owner).first?.receipt)
        let attemptsBefore = messaging.sentChatReceipts.filter { $0 == receipt }.count
        messaging.sendError = nil
        switch trigger {
        case "reachable":
            messaging.emitStatus(.init(
                supported: true, paired: true, appInstalled: true, reachable: true, activationState: "activated"))
        case "canceled-forget":
            try #require(await model.stageChatOfflineDataRemoval(gatewayID: gatewayID))
            model.cancelChatOfflineDataRemoval(gatewayID: gatewayID)
        case "refresh":
            messaging.emitAppSnapshotRequest(.init(
                requestId: UUID().uuidString, sentAtMs: WatchMessagingPayloadCodec.nowMs(), transport: "sendMessage"))
        default:
            messaging.emitAppCommand(makeWatchAppCommand(
                "receipt-refresh", .refresh, sentAt: WatchMessagingPayloadCodec.nowMs()))
        }
        let retried = await waitForMainActorWork {
            messaging.sentChatReceipts.filter { $0 == receipt }.count > attemptsBefore
        }
        #expect(retried)
        #expect(try await journal.pendingReceipts(owner: route.owner).first?.receipt == receipt)
    }

    @Test(arguments: [true, false])
    @MainActor func `a Watch message refreshes the Watch only while its chat is open`(isOpen: Bool) async throws {
        let (messaging, model) = makeWatchModel()
        let gatewayID = "watch-open-chat-\(UUID().uuidString)"
        let databases = try OpenClawClientDatabases(directoryURL: #require(NodeAppModel.chatDatabaseDirectoryURL()))
        defer {
            try? databases.removeGatewayData(gatewayID: gatewayID)
            try? databases.close()
            model.disconnectGateway()
        }
        let cache = databases.store(gatewayID: gatewayID)
        try await cache.storeSessionRoutingIdentity(#require(OpenClawChatSessionRoutingIdentity(
            scope: "per-sender", mainSessionKey: "main", defaultAgentID: "main")))
        await cache.retire()
        configureMockApprovalRoute(model, stableID: gatewayID)
        model.gatewayDefaultAgentId = "main"
        await model.syncWatchAppSnapshot(reason: "test")
        let open = try #require(messaging.lastSentAppSnapshot?.chatDeliveryContext)
        messaging.lastSentAppSnapshot = nil
        let other = OpenClawWatchChatDeliveryContext(
            gatewayStableID: open.gatewayStableID,
            routeGeneration: open.routeGeneration,
            agentId: open.agentId,
            sessionKey: "agent:main:other",
            deliverySessionKey: "agent:main:other",
            sessionRoutingContract: open.sessionRoutingContract)
        await model.syncWatchAppSnapshot(reason: "test", onlyFor: isOpen ? open : other)
        #expect(messaging.lastSentAppSnapshot?.chatDeliveryContext == (isOpen ? open : nil))
    }

    @Test(arguments: [
        "expired",
        "clock_error",
        "stale_route",
        "routing_changed",
        "identity_conflict",
        "capacity",
        "phone",
    ])
    @MainActor func `watch admission sends only permanent noncustodial denials`(scenario: String) async throws {
        let (messaging, model) = makeWatchModel(notificationCenter: MockBootstrapNotificationCenter())
        let gatewayID = "watch-denial-\(UUID().uuidString)"
        let databases = try OpenClawClientDatabases(directoryURL: #require(NodeAppModel.chatDatabaseDirectoryURL()))
        defer {
            try? databases.removeGatewayData(gatewayID: gatewayID)
            try? databases.close()
            model.disconnectGateway()
        }
        let identity = try #require(OpenClawChatSessionRoutingIdentity(
            scope: "per-sender", mainSessionKey: "main", defaultAgentID: "main"))
        let cache = databases.store(gatewayID: gatewayID)
        await cache.storeSessionRoutingIdentity(identity)
        await cache.retire()
        let journal = try await model.watchMessageJournal()
        let route = try #require(try await journal.route(gatewayStableID: gatewayID))
        let context = try OpenClawWatchChatDeliveryContext(
            gatewayStableID: gatewayID,
            routeGeneration: scenario == "stale_route" ? "retired-generation" : #require(route.owner.routeGeneration),
            agentId: "main",
            sessionKey: "main",
            deliverySessionKey: "agent:main:main",
            sessionRoutingContract: scenario == "routing_changed" ? "per-sender|old-main|main" : identity.contract)
        let nowMs = WatchMessagingPayloadCodec.nowMs()
        let submittedAt: Int64 = switch scenario {
        case "expired", "phone": nowMs - OpenClawWatchChatDeliveryCodec.lifetimeMs - 1
        case "clock_error": nowMs + OpenClawWatchChatDeliveryCodec.maxFutureSkewMs + 60000
        default: nowMs
        }
        let command = OpenClawWatchChatDeliveryCommand(
            context: context,
            commandId: UUID().uuidString,
            submittedAtMs: submittedAt,
            body: .chat(text: "Denial control"))
        if scenario == "identity_conflict" {
            _ = try await journal.admit(OpenClawWatchChatDeliveryCommand(
                context: context,
                commandId: command.commandId,
                submittedAtMs: nowMs,
                body: .chat(text: "Already owned immutable input")), nowMs: nowMs)
        } else if scenario == "capacity" {
            for index in 0..<OpenClawWatchChatDeliveryCodec.maxPendingCommands {
                _ = try await journal.admit(OpenClawWatchChatDeliveryCommand(
                    context: context,
                    commandId: "\(command.commandId)-\(index)",
                    submittedAtMs: nowMs,
                    body: .chat(text: "Pending capacity control")), nowMs: nowMs)
            }
        }
        let rowsBefore = try await journal.entries(owner: route.owner)
        // Expired but well-formed envelopes must reach the application rejection owner.
        let payload = try OpenClawWatchChatDeliveryCodec.encode(command)
        guard case let .chatDeliveryCommand(decoded)? = try WatchMessagingPayloadCodec.parseInboundPayload(
            payload, transport: "transferUserInfo")
        else {
            Issue.record("a structurally valid command did not reach admission")
            return
        }
        var failure: OpenClawWatchChatDeliveryError?
        do {
            try await model.admitWatchChatDelivery(decoded, destination: scenario == "phone" ? .phone : .watch)
            Issue.record("rejected command was admitted")
        } catch let error as OpenClawWatchChatDeliveryError {
            failure = error
        }
        let error = try #require(failure)
        #expect(error.code == (scenario == "phone" ? "expired" : scenario))
        #expect(try await journal.entries(owner: route.owner) == rowsBefore)
        if scenario == "capacity" || scenario == "phone" {
            #expect(messaging.sentChatReceipts.isEmpty)
        } else {
            let receipt = try #require(messaging.sentChatReceipts.first)
            #expect(messaging.sentChatReceipts.count == 1)
            #expect(receipt.context == command.context)
            #expect(receipt.commandId == command.commandId)
            #expect(receipt.state == .rejected(code: error.code, message: error.message))
            #expect(receipt.terminal == nil)
        }
    }

    @Test(arguments: [true, false])
    @MainActor func `unavailable mirrored Watch action waits for permitted failure notice without admitting`(
        notificationsEnabled: Bool) async
    {
        let restorePreference = overrideNotificationServingPreference(notificationsEnabled)
        let previous = OpenClawAppModelRegistry.appModel
        OpenClawAppModelRegistry.appModel = nil
        defer { restorePreference()
            OpenClawAppModelRegistry.appModel = previous
        }
        let center = MockBootstrapNotificationCenter()
        let gate = NotificationAuthorizationGate()
        center.authorizationStatusHandler = { await gate.wait() }
        let delegate = OpenClawAppDelegate()
        var completed = false
        let task = Task { @MainActor in
            await delegate.routeWatchPromptAction(.upgradeRequired, notificationCenter: center)
            completed = true
        }
        if notificationsEnabled {
            let deadline = ContinuousClock.now + .seconds(2)
            while await !(gate.hasStarted()), ContinuousClock.now < deadline {
                await Task.yield()
            }
            #expect(await gate.hasStarted())
            #expect(!completed)
            await gate.resume(returning: .authorized)
        }
        await task.value
        #expect(completed)
        #expect(center.addCalls == (notificationsEnabled ? 1 : 0))
    }

    @Test @MainActor func `pending watch recovery I ds are included without delivered notifications`() async {
        NodeAppModel._test_resetPersistedWatchExecApprovalBridgeState()
        defer { NodeAppModel._test_resetPersistedWatchExecApprovalBridgeState() }

        let appModel = NodeAppModel(notificationCenter: MockBootstrapNotificationCenter())
        appModel._test_recordPendingWatchExecApprovalRecoveryID("approval-watch-recovery")

        let ids = await appModel._test_pendingExecApprovalIDsForWatchRecovery()
        #expect(ids == ["approval-watch-recovery"])
    }

    @Test @MainActor func `delivered approval becomes durable watch recovery`() async {
        NodeAppModel._test_resetPersistedWatchExecApprovalBridgeState()
        defer { NodeAppModel._test_resetPersistedWatchExecApprovalBridgeState() }
        let notificationCenter = MockBootstrapNotificationCenter()
        notificationCenter.delivered = [NotificationSnapshot(
            identifier: "delivered-approval",
            userInfo: [
                "openclaw": [
                    "kind": ApprovalNotificationBridge.exec.requestedKind,
                    "approvalId": "approval-delivered-recovery",
                    "gatewayDeviceId": "gateway-device-a",
                ],
            ])]
        let firstModel = NodeAppModel(notificationCenter: notificationCenter)

        #expect(await firstModel._test_pendingExecApprovalIDsForWatchRecovery() == [
            "approval-delivered-recovery",
        ])
        #expect(firstModel._test_pendingWatchExecApprovalRecoveryIDs() == [
            "approval-delivered-recovery",
        ])

        let restoredModel = NodeAppModel(notificationCenter: MockBootstrapNotificationCenter())
        #expect(restoredModel._test_pendingWatchExecApprovalRecoveryIDs() == [
            "approval-delivered-recovery",
        ])
    }

    @Test @MainActor func `approval push owners dedupe and remove by exact bytes`() async {
        NodeAppModel._test_resetPersistedWatchExecApprovalBridgeState()
        defer { NodeAppModel._test_resetPersistedWatchExecApprovalBridgeState() }
        let composedOwner = "gateway-device-\u{00E9}"
        let decomposedOwner = "gateway-device-e\u{0301}"
        #expect(composedOwner == decomposedOwner)
        let appModel = NodeAppModel(notificationCenter: MockBootstrapNotificationCenter())
        let composedRecovery = ApprovalNotificationPrompt(
            approvalId: "approval-exact-push-recovery",
            gatewayDeviceId: composedOwner)
        let decomposedRecovery = ApprovalNotificationPrompt(
            approvalId: "approval-exact-push-recovery",
            gatewayDeviceId: decomposedOwner)

        appModel._test_recordPendingWatchExecApprovalRecoveryID(
            composedRecovery.approvalId,
            gatewayDeviceId: composedOwner)
        appModel._test_recordPendingWatchExecApprovalRecoveryID(
            decomposedRecovery.approvalId,
            gatewayDeviceId: decomposedOwner)
        var recoveryPushes = appModel.pendingWatchExecApprovalRecoveryPushes
        #expect(recoveryPushes.count == 2)
        #expect(Set(recoveryPushes.compactMap { GatewayStableIdentifier.key($0.gatewayDeviceId) }).count == 2)

        appModel.removePendingWatchExecApprovalRecoveryPush(composedRecovery)
        recoveryPushes = appModel.pendingWatchExecApprovalRecoveryPushes
        #expect(recoveryPushes.count == 1)
        #expect(GatewayStableIdentifier.key(recoveryPushes.first?.gatewayDeviceId) ==
            GatewayStableIdentifier.key(decomposedOwner))

        let composedResolved = ApprovalNotificationPrompt(
            approvalId: "approval-exact-push-resolved",
            gatewayDeviceId: composedOwner)
        let decomposedResolved = ApprovalNotificationPrompt(
            approvalId: "approval-exact-push-resolved",
            gatewayDeviceId: decomposedOwner)
        await appModel.handleExecApprovalResolvedRemotePush(composedResolved)
        await appModel.handleExecApprovalResolvedRemotePush(decomposedResolved)
        var resolvedPushes = appModel.pendingExecApprovalResolvedPushes
        #expect(resolvedPushes.count == 2)
        #expect(Set(resolvedPushes.compactMap { GatewayStableIdentifier.key($0.gatewayDeviceId) }).count == 2)

        appModel.removePendingExecApprovalResolvedPush(composedResolved)
        resolvedPushes = appModel.pendingExecApprovalResolvedPushes
        #expect(resolvedPushes.count == 1)
        #expect(GatewayStableIdentifier.key(resolvedPushes.first?.gatewayDeviceId) ==
            GatewayStableIdentifier.key(decomposedOwner))
    }

    @Test @MainActor func `shipped kindless approval cache migrates through owner scoped canonical readback`() async {
        NodeAppModel._test_resetPersistedWatchExecApprovalBridgeState()
        defer { NodeAppModel._test_resetPersistedWatchExecApprovalBridgeState() }
        NodeAppModel._test_setPersistedWatchExecApprovalBridgeStateJSON(#"""
        {
          "approvals": [{
            "id": "approval-shipped-cache",
            "gatewayStableID": "gateway-a",
            "commandText": "stale cached command",
            "commandPreview": null,
            "warningText": null,
            "allowedDecisions": ["allow-once", "deny"],
            "host": "gateway",
            "nodeId": null,
            "agentId": "main",
            "expiresAtMs": 4000000000000
          }]
        }
        """#)
        let appModel = makeNodeModelWithMockServices()

        #expect(appModel._test_watchExecApprovalCacheIDs().isEmpty)
        var readbacks = appModel._test_pendingPersistedExecApprovalReadbacks()
        #expect(readbacks.count == 1)
        #expect(readbacks.first?.approvalId == "approval-shipped-cache")
        #expect(readbacks.first?.gatewayStableID == "gateway-a")

        appModel._test_setUnifiedExecApprovalGetResponse(makePendingExecApprovalJSON(
            "approval-shipped-cache",
            commandText: "canonical command"))
        configureMockApprovalRoute(appModel, stableID: "gateway-b")
        await appModel.reconcileWatchExecApprovalCache(reason: "operator_reconnected")
        #expect(appModel._test_watchExecApprovalCacheIDs().isEmpty)
        #expect(appModel.pendingExecApprovalPrompt == nil)
        #expect(appModel._test_pendingPersistedExecApprovalReadbacks().count == 1)

        configureMockApprovalRoute(appModel, stableID: "gateway-a")
        await appModel.reconcileWatchExecApprovalCache(reason: "operator_reconnected")
        #expect(appModel._test_watchExecApprovalCacheIDs() == ["approval-shipped-cache"])
        #expect(appModel.pendingExecApprovalPrompt?.id == "approval-shipped-cache")
        #expect(appModel.pendingExecApprovalPrompt?.commandText == "canonical command")
        readbacks = appModel._test_pendingPersistedExecApprovalReadbacks()
        #expect(readbacks.isEmpty)
    }

    @Test @MainActor func `route prompt cannot clear ownerful push recovery`() throws {
        NodeAppModel._test_resetPersistedWatchExecApprovalBridgeState()
        defer { NodeAppModel._test_resetPersistedWatchExecApprovalBridgeState() }

        let appModel = NodeAppModel(notificationCenter: MockBootstrapNotificationCenter())
        configureMockApprovalRoute(appModel)
        appModel._test_recordPendingWatchExecApprovalRecoveryID("approval-watch-clear")
        #expect(appModel._test_pendingWatchExecApprovalRecoveryIDs() == ["approval-watch-clear"])

        try appModel._test_presentExecApprovalPrompt(
            #require(
                NodeAppModel._test_makeExecApprovalPrompt(
                    id: "approval-watch-clear",
                    commandText: "echo clear",
                    agentId: nil,
                    expiresAtMs: Int64(Date().timeIntervalSince1970 * 1000) + 60000)))

        #expect(appModel._test_pendingWatchExecApprovalRecoveryIDs() == ["approval-watch-clear"])
    }

    @Test func `approval notification stale error classification prefers structured details`() {
        let staleError = GatewayResponseError(
            method: "approval.get",
            code: "INVALID_REQUEST",
            message: "gateway error",
            details: ["reason": AnyCodable("APPROVAL_NOT_FOUND")])

        #expect(NodeAppModel.isApprovalNotificationStaleError(staleError))
    }

    @Test func `approval RPC family requires a complete route catalog family`() {
        #expect(NodeAppModel._test_execApprovalRPCFamily(
            unifiedGet: true,
            unifiedResolve: true,
            legacyGet: true,
            legacyResolve: true) == "unified")
        #expect(NodeAppModel._test_execApprovalRPCFamily(
            unifiedGet: false,
            unifiedResolve: false,
            legacyGet: true,
            legacyResolve: true) == "legacy")

        for methods in [
            (true, false, true, true),
            (false, true, true, true),
            (false, false, true, false),
            (false, false, false, true),
        ] {
            #expect(NodeAppModel._test_execApprovalRPCFamily(
                unifiedGet: methods.0,
                unifiedResolve: methods.1,
                legacyGet: methods.2,
                legacyResolve: methods.3) == "unavailable")
        }
        #expect(NodeAppModel._test_execApprovalRPCFamily(
            unifiedGet: nil,
            unifiedResolve: nil,
            legacyGet: nil,
            legacyResolve: nil) == "unavailable")
        #expect(NodeAppModel._test_execApprovalRPCFamily(
            unifiedGet: nil,
            unifiedResolve: nil,
            legacyGet: true,
            legacyResolve: true) == "unavailable")
    }

    @Test func `background aware exec approval reconnect covers watch and push paths`() {
        #expect(
            NodeAppModel.shouldUseBackgroundAwareExecApprovalReconnect(
                sourceReason: "watch_request",
                isBackgrounded: true))
        #expect(
            NodeAppModel.shouldUseBackgroundAwareExecApprovalReconnect(
                sourceReason: "push_request",
                isBackgrounded: true))
        #expect(
            NodeAppModel.shouldUseBackgroundAwareExecApprovalReconnect(
                sourceReason: "watch_resolve",
                isBackgrounded: true))
        #expect(
            !NodeAppModel.shouldUseBackgroundAwareExecApprovalReconnect(
                sourceReason: "direct",
                isBackgrounded: true))
        #expect(
            !NodeAppModel.shouldUseBackgroundAwareExecApprovalReconnect(
                sourceReason: "watch_request",
                isBackgrounded: false))
    }

    @Test func `exec approval event ID decodes gateway payload`() {
        let controlPrefixedID = "\u{001C}approval-1"
        #expect(NodeAppModel
            .execApprovalEventID(from: AnyCodable(["id": controlPrefixedID])) == controlPrefixedID)
        #expect(NodeAppModel
            .execApprovalEventID(from: AnyCodable(["id": " approval-1 "])) == " approval-1 ")
        #expect(NodeAppModel
            .execApprovalEventID(from: AnyCodable(["id": "\tapproval-1"])) == "\tapproval-1")
        #expect(NodeAppModel
            .execApprovalEventID(from: AnyCodable(["id": "\u{FEFF}approval-1"])) == "\u{FEFF}approval-1")
        #expect(NodeAppModel.execApprovalEventID(from: AnyCodable(["id": "."])) == nil)
        #expect(NodeAppModel.execApprovalEventID(from: AnyCodable(["id": ".."])) == nil)
        #expect(NodeAppModel.execApprovalEventID(from: AnyCodable(["id": "   "])) == "   ")
        #expect(NodeAppModel.execApprovalEventID(from: AnyCodable(["other": "approval-1"])) == nil)
    }

    @Test @MainActor func `resolved operator event after disconnect preserves approval state`() async throws {
        NodeAppModel._test_resetPersistedWatchExecApprovalBridgeState()
        defer { NodeAppModel._test_resetPersistedWatchExecApprovalBridgeState() }
        let notificationCenter = MockBootstrapNotificationCenter()
        notificationCenter.delivered = [NotificationSnapshot(
            identifier: "approval-event-notification",
            userInfo: [
                "openclaw": [
                    "kind": ApprovalNotificationBridge.exec.requestedKind,
                    "approvalId": "approval-event-resolved",
                    "gatewayDeviceId": "gateway-device-a",
                ],
            ])]
        let appModel = NodeAppModel(notificationCenter: notificationCenter)
        let gatewayStableID = "test-gateway"
        configureMockApprovalRoute(appModel, stableID: gatewayStableID)
        appModel._test_recordPendingWatchExecApprovalRecoveryID(
            "approval-event-resolved",
            gatewayDeviceId: "gateway-device-a")
        try appModel._test_presentExecApprovalPrompt(
            #require(
                NodeAppModel._test_makeExecApprovalPrompt(
                    id: "approval-event-resolved",
                    gatewayStableID: gatewayStableID,
                    commandText: "echo clear",
                    agentId: nil,
                    expiresAtMs: Int64(Date().timeIntervalSince1970 * 1000) + 60000)))

        var options = GatewayWebSocketTestSupport.identityFreeOperatorConnectOptions
        options.allowStoredDeviceAuth = false
        options.deviceAuthGatewayID = gatewayStableID
        let operatorSession = appModel.operatorSession
        let eventRoute: GatewayNodeSessionRoute
        do {
            try await operatorSession.connect(
                url: #require(URL(string: "ws://approval-event-test.invalid")),
                credentials: .init(),
                connectOptions: options,
                sessionBox: WebSocketSessionBox(session: GatewayTestWebSocketSession()),
                onConnected: {},
                onDisconnected: { _ in },
                onInvoke: { BridgeInvokeResponse(id: $0.id, ok: true) })
            eventRoute = try #require(await operatorSession.currentRoute())
            await operatorSession.disconnect()
        } catch {
            await operatorSession.disconnect()
            throw error
        }
        #expect(await operatorSession.currentRoute() == nil)
        #expect(!appModel.isOperatorGatewayConnected)
        #expect(appModel.pendingExecApprovalResolvedPushes.isEmpty)

        // The event subscriber captures its route before delivery; a late event
        // must retain approval state after that route disconnects, without reconnecting.
        await appModel.handleOperatorGatewayServerEvent(
            EventFrame(
                type: "event",
                event: ApprovalNotificationBridge.exec.resolvedKind,
                payload: AnyCodable(["id": "approval-event-resolved"]),
                seq: nil,
                stateversion: nil),
            expectedOperatorRoute: eventRoute)

        #expect(appModel.pendingExecApprovalPrompt?.id == "approval-event-resolved")
        #expect(appModel._test_pendingWatchExecApprovalRecoveryIDs() == ["approval-event-resolved"])
        let pendingResolvedPush = ApprovalNotificationPrompt(
            approvalId: "approval-event-resolved",
            gatewayDeviceId: nil)
        #expect(appModel.pendingExecApprovalResolvedPushes == [pendingResolvedPush])
        #expect(!notificationCenter.deliveredRemovedIdentifiers.contains([
            "approval-event-notification",
        ]))
    }

    @Test @MainActor func `resolved push without canonical readback preserves gateway recoveries`() async {
        NodeAppModel._test_resetPersistedWatchExecApprovalBridgeState()
        defer { NodeAppModel._test_resetPersistedWatchExecApprovalBridgeState() }
        let appModel = NodeAppModel(notificationCenter: MockBootstrapNotificationCenter())
        configureMockApprovalRoute(appModel, stableID: "gateway-a")
        appModel._test_setExecApprovalPromptFetchFailure("gateway unavailable")
        let gatewayA = ApprovalNotificationPrompt(
            approvalId: "shared-approval-id",
            gatewayDeviceId: "gateway-device-a")
        let gatewayB = ApprovalNotificationPrompt(
            approvalId: "shared-approval-id",
            gatewayDeviceId: "gateway-device-b")
        appModel._test_recordPendingWatchExecApprovalRecoveryID(
            gatewayA.approvalId,
            gatewayDeviceId: "gateway-device-a")
        appModel._test_recordPendingWatchExecApprovalRecoveryID(
            gatewayB.approvalId,
            gatewayDeviceId: "gateway-device-b")

        await appModel._test_handleExecApprovalResolvedForCurrentGateway(
            approvalId: gatewayA.approvalId,
            recoveryPushGatewayDeviceID: gatewayA.gatewayDeviceId)

        #expect(appModel.pendingWatchExecApprovalRecoveryPushes == [gatewayA, gatewayB])
    }

    @Test func `watch exec approval hydrate preserves exact missing I ds`() {
        let controlPrefixedID = "\u{001C}pending"
        let composedID = "pending-\u{00E9}"
        let decomposedID = "pending-e\u{0301}"
        let idsToFetch = NodeAppModel.watchExecApprovalIDsNeedingFetch(
            candidateIDs: [
                "cached",
                controlPrefixedID,
                "pending",
                composedID,
                decomposedID,
                "cached",
                "other",
                "",
                "  pending  ",
            ],
            cachedApprovalIDs: ["cached", "also-cached"])

        #expect(idsToFetch.count == 6)
        #expect(idsToFetch[0] == controlPrefixedID)
        #expect(idsToFetch[1] == "pending")
        #expect(Array(idsToFetch[2].utf8) == Array(composedID.utf8))
        #expect(Array(idsToFetch[3].utf8) == Array(decomposedID.utf8))
        #expect(idsToFetch[4] == "other")
        #expect(idsToFetch[5] == "  pending  ")
    }

    @Test @MainActor func `watch approval cache orders canonically equivalent I ds exactly`() async throws {
        NodeAppModel._test_resetPersistedWatchExecApprovalBridgeState()
        defer { NodeAppModel._test_resetPersistedWatchExecApprovalBridgeState() }
        let composedID = "approval-\u{00E9}"
        let decomposedID = "approval-e\u{0301}"
        let (watchService, appModel) = makeWatchModel()
        configureMockApprovalRoute(appModel)

        for approvalID in [composedID, decomposedID] {
            try appModel._test_presentExecApprovalPrompt(#require(
                NodeAppModel._test_makeExecApprovalPrompt(
                    id: approvalID,
                    commandText: "echo exact",
                    expiresAtMs: 4_000_000_000_000)))
        }

        let cachedIDs = appModel._test_watchExecApprovalCacheIDs()
        #expect(cachedIDs.count == 2)
        #expect(Array(cachedIDs[0].utf8) == Array(decomposedID.utf8))
        #expect(Array(cachedIDs[1].utf8) == Array(composedID.utf8))

        try await TestWait.observed("Watch snapshot containing both exact approval IDs") {
            watchService.lastSentExecApprovalSnapshot?.approvals.count == 2
        }
        let snapshotIDs = try #require(watchService.lastSentExecApprovalSnapshot).approvals.map(\.id)
        #expect(Array(snapshotIDs[0].utf8) == Array(decomposedID.utf8))
        #expect(Array(snapshotIDs[1].utf8) == Array(composedID.utf8))

        let restoredModel = NodeAppModel(watchMessagingService: MockWatchMessagingService())
        #expect(restoredModel._test_watchExecApprovalCacheIDs().count == 2)
    }

    @Test func `operator loop waits for bootstrap handoff before using stored token`() {
        #expect(
            !NodeAppModel.shouldStartOperatorGatewayLoop(
                token: nil,
                bootstrapToken: "fresh-bootstrap-token",
                password: nil,
                hasStoredOperatorToken: true))
        #expect(
            !NodeAppModel.shouldStartOperatorGatewayLoop(
                token: nil,
                bootstrapToken: nil,
                password: nil,
                hasStoredOperatorToken: false))
        #expect(
            NodeAppModel.shouldStartOperatorGatewayLoop(
                token: nil,
                bootstrapToken: nil,
                password: nil,
                hasStoredOperatorToken: false,
                hasVerifiedIngressPrincipal: true))
        #expect(
            !NodeAppModel.shouldStartOperatorGatewayLoop(
                token: nil,
                bootstrapToken: "fresh-bootstrap-token",
                password: nil,
                hasStoredOperatorToken: false,
                hasVerifiedIngressPrincipal: true))
        #expect(
            NodeAppModel.shouldStartOperatorGatewayLoop(
                token: nil,
                bootstrapToken: nil,
                password: nil,
                hasStoredOperatorToken: true))
        #expect(
            NodeAppModel.shouldStartOperatorGatewayLoop(
                token: "shared-token",
                bootstrapToken: "fresh-bootstrap-token",
                password: nil,
                hasStoredOperatorToken: false))
    }

    @Test func `credential handoff is required only for bootstrap authentication`() {
        #expect(NodeAppModel.usesBootstrapCredential(
            token: nil,
            bootstrapToken: "fresh-bootstrap-token",
            password: nil))
        #expect(!NodeAppModel.usesBootstrapCredential(
            token: "shared-token",
            bootstrapToken: "fresh-bootstrap-token",
            password: nil))
        #expect(!NodeAppModel.usesBootstrapCredential(
            token: nil,
            bootstrapToken: "fresh-bootstrap-token",
            password: "shared-password"))
        #expect(!NodeAppModel.usesBootstrapCredential(
            token: nil,
            bootstrapToken: nil,
            password: nil))
    }

    @Test @MainActor func `operator gateway requested event shows notification guidance when notifications off`() async throws {
        let (center, appModel) = makeNotificationModel(status: .notDetermined)
        appModel.resetExecApprovalNotificationGuidanceSuppression()
        defer { appModel.resetExecApprovalNotificationGuidanceSuppression() }

        await appModel.handleOperatorGatewayServerEvent(EventFrame(
            type: "event",
            event: ApprovalNotificationBridge.exec.requestedKind,
            payload: AnyCodable(["id": "approval-notifications-off"]),
            seq: nil,
            stateversion: nil))

        let prompt = try #require(appModel.pendingNotificationPermissionGuidancePrompt)
        #expect(prompt.approvalId == "approval-notifications-off")
    }

    @Test @MainActor func `requested event persists exact readback until canonical classification`() async {
        NodeAppModel._test_resetPersistedWatchExecApprovalBridgeState()
        defer { NodeAppModel._test_resetPersistedWatchExecApprovalBridgeState() }
        let center = MockBootstrapNotificationCenter()
        center.status = .authorized
        let appModel = NodeAppModel(
            notificationCenter: center,
            watchMessagingService: MockWatchMessagingService())
        configureMockApprovalRoute(appModel)
        appModel._test_setExecApprovalPromptFetchFailure("route_changed")

        await appModel.handleOperatorGatewayServerEvent(EventFrame(
            type: "event",
            event: ApprovalNotificationBridge.exec.requestedKind,
            payload: AnyCodable(["id": "approval-requested-retry"]),
            seq: nil,
            stateversion: nil))

        #expect(appModel._test_pendingPersistedExecApprovalReadbacks().map(\.approvalId) == [
            "approval-requested-retry",
        ])
        appModel._test_setUnifiedExecApprovalGetResponse(
            makePendingExecApprovalJSON("approval-requested-retry"))
        await appModel.reconcileWatchExecApprovalCache(reason: "operator_reconnected")

        #expect(appModel._test_pendingPersistedExecApprovalReadbacks().isEmpty)
        #expect(appModel._test_pendingExecApprovalInboxItems().map(\.id) == [
            "approval-requested-retry",
        ])
    }

    @Test @MainActor func `stale operator event cannot mutate approval UI after suspension`() async {
        let center = MockBootstrapNotificationCenter()
        let authorizationGate = NotificationAuthorizationGate()
        center.authorizationStatusHandler = { await authorizationGate.wait() }
        let appModel = NodeAppModel(notificationCenter: center)
        appModel.resetExecApprovalNotificationGuidanceSuppression()
        defer { appModel.resetExecApprovalNotificationGuidanceSuppression() }
        var routeIsCurrent = true
        let event = EventFrame(
            type: "event",
            event: ApprovalNotificationBridge.exec.requestedKind,
            payload: AnyCodable(["id": "approval-stale-route"]),
            seq: nil,
            stateversion: nil)

        let handling = Task { @MainActor in
            await appModel.handleOperatorGatewayServerEvent(
                event,
                shouldContinue: { routeIsCurrent })
        }
        let deadline = ContinuousClock().now.advanced(by: .seconds(2))
        while await !(authorizationGate.hasStarted()), ContinuousClock().now < deadline {
            await Task.yield()
        }
        routeIsCurrent = false
        await authorizationGate.resume(returning: .denied)
        await handling.value

        #expect(appModel.pendingNotificationPermissionGuidancePrompt == nil)
        #expect(appModel.pendingExecApprovalPrompt == nil)
    }

    @Test @MainActor func `suppressed operator gateway requested event does not show notification guidance`() async {
        let (center, appModel) = makeNotificationModel(status: .denied)
        appModel.resetExecApprovalNotificationGuidanceSuppression()
        defer { appModel.resetExecApprovalNotificationGuidanceSuppression() }
        appModel.dismissNotificationPermissionGuidancePrompt(suppressFuture: true)

        await appModel.handleOperatorGatewayServerEvent(EventFrame(
            type: "event",
            event: ApprovalNotificationBridge.exec.requestedKind,
            payload: AnyCodable(["id": "approval-suppressed"]),
            seq: nil,
            stateversion: nil))

        #expect(appModel.pendingNotificationPermissionGuidancePrompt == nil)
    }

    @Test @MainActor func `canonical resolved readback clears notification guidance prompt`() async throws {
        let (center, appModel) = makeNotificationModel(status: .denied)
        appModel.resetExecApprovalNotificationGuidanceSuppression()
        defer { appModel.resetExecApprovalNotificationGuidanceSuppression() }

        await appModel.handleOperatorGatewayServerEvent(EventFrame(
            type: "event",
            event: ApprovalNotificationBridge.exec.requestedKind,
            payload: AnyCodable(["id": "approval-guidance-resolved"]),
            seq: nil,
            stateversion: nil))
        _ = try #require(appModel.pendingNotificationPermissionGuidancePrompt)
        configureMockApprovalRoute(appModel)
        appModel._test_setUnifiedExecApprovalGetResponse(makeDeniedExecApprovalJSON(
            "approval-guidance-resolved",
            commandText: "echo guarded"))

        await appModel._test_handleExecApprovalResolvedForCurrentGateway(
            approvalId: "approval-guidance-resolved",
            recoveryPushGatewayDeviceID: nil)

        #expect(appModel.pendingNotificationPermissionGuidancePrompt == nil)
    }

    @Test @MainActor func `handle invoke rejects background commands`() async {
        let appModel = NodeAppModel()
        appModel.setScenePhase(.background)

        let req = BridgeInvokeRequest(id: "bg", command: OpenClawScreenCommand.record.rawValue)
        let res = await appModel.handleInvoke(req)
        #expect(res.ok == false)
        #expect(res.error?.code == .backgroundUnavailable)

        let talk = await appModel.handleInvoke(talkRequest(id: "bg-talk", command: .pttStart))
        #expect(talk.ok == false)
        #expect(talk.error?.message.contains("/talk") == true)
    }

    @Test(arguments: [
        ("camera.list", """
        {"devices":[{"id":"front-camera","name":"Front Camera",
        "position":"front","deviceType":"builtInWideAngleCamera"}]}
        """),
        ("camera.snap", #"{"format":"jpg","base64":"c25hcA==","width":37,"height":23}"#),
        ("camera.clip", #"{"format":"mp4","base64":"Y2xpcA==","durationMs":1700,"hasAudio":true}"#),
    ])
    @MainActor func `camera commands preserve wire fields`(command: String, expectedJSON: String) async throws {
        let defaults = UserDefaults.standard
        let key = "camera.enabled"
        let previous = defaults.object(forKey: key)
        defaults.set(true, forKey: key)
        defer {
            if let previous {
                defaults.set(previous, forKey: key)
            } else {
                defaults.removeObject(forKey: key)
            }
        }
        let appModel = NodeAppModel(camera: RecordingCameraService())
        let request = BridgeInvokeRequest(id: "camera-wire", command: command)

        let response = await appModel.handleInvoke(request)

        #expect(response.ok)
        #expect(response.id == request.id)
        let data = try #require(response.payloadJSON?.data(using: .utf8))
        let payload = try JSONDecoder().decode([String: OpenClawProtocol.AnyCodable].self, from: data)
        let expected = try JSONDecoder().decode(
            [String: OpenClawProtocol.AnyCodable].self,
            from: Data(expectedJSON.utf8))
        #expect(payload == expected)
    }

    @Test @MainActor func `handle invoke rejects camera when disabled`() async {
        let appModel = NodeAppModel()
        let req = BridgeInvokeRequest(id: "cam", command: OpenClawCameraCommand.snap.rawValue)

        let defaults = UserDefaults.standard
        let key = "camera.enabled"
        let previous = defaults.object(forKey: key)
        defaults.set(false, forKey: key)
        defer {
            if let previous {
                defaults.set(previous, forKey: key)
            } else {
                defaults.removeObject(forKey: key)
            }
        }

        let res = await appModel.handleInvoke(req)
        #expect(res.ok == false)
        #expect(res.error?.code == .unavailable)
        #expect(res.error?.message.contains("CAMERA_DISABLED") == true)
    }

    @Test @MainActor func `cancelled camera invoke clears progress HUD`() async {
        let defaults = UserDefaults.standard
        let key = "camera.enabled"
        let previous = defaults.object(forKey: key)
        defaults.set(true, forKey: key)
        defer {
            if let previous {
                defaults.set(previous, forKey: key)
            } else {
                defaults.removeObject(forKey: key)
            }
        }
        let appModel = NodeAppModel(camera: CancellingCameraService())
        let request = BridgeInvokeRequest(id: "cancelled-camera", command: OpenClawCameraCommand.snap.rawValue)

        let response = await appModel.handleInvoke(request)

        #expect(response.ok == false)
        #expect(response.error?.code == .unavailable)
        #expect(response.error?.message == "node invoke cancelled")
        #expect(appModel.toasts.current == nil)
    }

    @Test @MainActor func `a cancelled camera invoke says nothing and the one that finishes says Photo taken`() async {
        let defaults = UserDefaults.standard
        let key = "camera.enabled"
        let previous = defaults.object(forKey: key)
        defaults.set(true, forKey: key)
        defer {
            if let previous {
                defaults.set(previous, forKey: key)
            } else {
                defaults.removeObject(forKey: key)
            }
        }
        let firstStarted = AsyncStream<Void>.makeStream()
        let secondStarted = AsyncStream<Void>.makeStream()
        let camera = OverlappingCameraService(
            firstStarted: firstStarted.continuation,
            secondStarted: secondStarted.continuation)
        let appModel = NodeAppModel(camera: camera)
        let firstTask = Task {
            await appModel.handleInvoke(
                BridgeInvokeRequest(id: "camera-first", command: OpenClawCameraCommand.snap.rawValue))
        }
        for await _ in firstStarted.stream {
            break
        }
        let secondTask = Task {
            await appModel.handleInvoke(
                BridgeInvokeRequest(id: "camera-second", command: OpenClawCameraCommand.snap.rawValue))
        }
        for await _ in secondStarted.stream {
            break
        }

        await camera.releaseFirst()
        let firstResponse = await firstTask.value
        #expect(firstResponse.error?.message == "node invoke cancelled")
        #expect(appModel.toasts.current == nil)

        await camera.releaseSecond()
        let secondResponse = await secondTask.value
        #expect(secondResponse.ok)
        #expect(appModel.toasts.current?.toast.text == "Photo taken")
    }

    @Test @MainActor func `system notify returns unavailable when notifications off`() async throws {
        let (center, appModel) = makeNotificationModel(status: .notDetermined)
        let req = try makeInvokeRequest(
            id: "notify-off",
            command: OpenClawSystemCommand.notify.rawValue,
            params: OpenClawSystemNotifyParams(title: "Approval", body: "Review request"))

        let res = await appModel.handleInvoke(req)

        #expect(res.ok == false)
        #expect(res.error?.code == .unavailable)
        #expect(res.error?.message == "NOT_AUTHORIZED: notifications")
        #expect(center.addCalls == 0)
    }

    @Test @MainActor func `system notify schedules when notifications are already allowed`() async throws {
        let restorePreference = overrideNotificationServingPreference(true)
        defer { restorePreference() }
        let (center, appModel) = makeNotificationModel(status: .authorized)
        let req = try makeInvokeRequest(
            id: "notify-on",
            command: OpenClawSystemCommand.notify.rawValue,
            params: OpenClawSystemNotifyParams(title: "Approval", body: "Review request"))

        let res = await appModel.handleInvoke(req)

        #expect(res.ok)
        #expect(center.addCalls == 1)
    }

    @Test @MainActor func `system notify respects app notification opt out`() async throws {
        let restorePreference = overrideNotificationServingPreference(false)
        defer { restorePreference() }
        let (center, appModel) = makeNotificationModel(status: .authorized)
        let req = try makeInvokeRequest(
            id: "notify-disabled",
            command: OpenClawSystemCommand.notify.rawValue,
            params: OpenClawSystemNotifyParams(title: "Approval", body: "Review request"))

        let res = await appModel.handleInvoke(req)

        #expect(res.ok == false)
        #expect(res.error?.code == .unavailable)
        #expect(res.error?.message == "NOT_AUTHORIZED: notifications")
        #expect(center.addCalls == 0)
    }

    @Test @MainActor func `notification invokes check authorization only when serving`() async throws {
        let requests = try [
            (makeInvokeRequest(
                id: "notify",
                command: OpenClawSystemCommand.notify.rawValue,
                params: OpenClawSystemNotifyParams(title: "Build", body: "Finished")), false),
            (makeInvokeRequest(
                id: "push",
                command: OpenClawChatCommand.push.rawValue,
                params: OpenClawChatPushParams(text: "Build finished", speak: false)), false),
            (makeInvokeRequest(
                id: "push-speech",
                command: OpenClawChatCommand.push.rawValue,
                params: OpenClawChatPushParams(text: "Build finished", speak: true)), true),
        ]
        for (request, shouldSpeak) in requests {
            for enabled in [false, true] {
                let restore = overrideNotificationServingPreference(enabled)
                defer { restore() }
                let (center, model) = makeNotificationModel(status: .authorized)
                let reads = Mutex(0)
                center.authorizationStatusHandler = {
                    reads.withLock { $0 += 1 }
                    return .authorized
                }

                let response = await model.handleInvoke(request)
                if shouldSpeak {
                    await Task.yield()
                    TalkSystemSpeechSynthesizer.shared.stop()
                }
                let count = reads.withLock { $0 }
                #expect(count == (enabled ? 1 : 0))
                #expect(center.addCalls == (enabled ? 1 : 0))
                #expect(response.ok == (enabled || shouldSpeak))
                if !enabled, !shouldSpeak {
                    #expect(response.error?.code == .unavailable)
                    #expect(response.error?.message == "NOT_AUTHORIZED: notifications")
                }
            }
        }
    }

    @Test @MainActor func `apns registration requires notification authorization and relay disclosure`() async {
        let restorePreference = overrideNotificationServingPreference(true)
        defer { restorePreference() }
        let (center, appModel) = makeNotificationModel(status: .authorized)
        PushEnrollmentConsent.reset()
        defer { PushEnrollmentConsent.reset() }

        #expect(await appModel.canPublishAPNsRegistration() == false)
        #expect(await appModel.canPublishAPNsRegistration(usesRelayTransport: false))

        PushEnrollmentConsent.markDisclosureAccepted()
        center.status = .notDetermined
        #expect(await appModel.canPublishAPNsRegistration() == false)

        center.status = .authorized
        #expect(await appModel.canPublishAPNsRegistration())

        UserDefaults.standard.set(false, forKey: NotificationServingPreference.storageKey)
        #expect(await appModel.canPublishAPNsRegistration() == false)
    }

    @Test @MainActor func `apple token arriving after a retry moves notification setup past waiting for Apple`() async {
        let key = "push.apns.deviceTokenHex"
        let saved = UserDefaults.standard.object(forKey: key)
        UserDefaults.standard.removeObject(forKey: key)
        defer {
            if let saved {
                UserDefaults.standard.set(saved, forKey: key)
            } else {
                UserDefaults.standard.removeObject(forKey: key)
            }
        }
        let (_, appModel) = makeNotificationModel(status: .authorized)
        func state() -> NotificationDeliveryState {
            NotificationDeliveryState.resolve(
                choiceOn: true,
                inputs: NotificationDeliveryInputs(
                    gatewayConnected: true,
                    hasDeviceToken: appModel.hasAPNsDeviceToken,
                    registrationSubmitted: false))
        }
        #expect(state() == .waitingForApple)
        await appModel.retryNotificationRegistration(shouldContinue: { true })
        #expect(state() == .waitingForApple)
        appModel.updateAPNsDeviceToken(Data(repeating: 0xAB, count: 32))
        #expect(appModel.hasAPNsDeviceToken)
        #expect(state() == .notReady)

        let (_, restored) = makeNotificationModel(status: .authorized)
        restored.receiveAppleRegistration(.failure(.temporary))
        #expect(restored.hasAPNsDeviceToken)
        #expect(restored.appleRegistrationFailure == nil)
        #expect(UserDefaults.standard.string(forKey: key) == String(repeating: "ab", count: 32))
        restored.receiveAppleRegistration(.failure(.unavailable))
        #expect(!restored.hasAPNsDeviceToken)
        #expect(UserDefaults.standard.object(forKey: key) == nil)
    }

    @Test @MainActor func `chat push without speech returns unavailable when notifications off`() async throws {
        let (center, appModel) = makeNotificationModel(status: .notDetermined)
        let req = try makeInvokeRequest(
            id: "chat-push-off",
            command: OpenClawChatCommand.push.rawValue,
            params: OpenClawChatPushParams(text: "Build finished", speak: false))

        let res = await appModel.handleInvoke(req)

        #expect(res.ok == false)
        #expect(res.error?.code == .unavailable)
        #expect(res.error?.message == "NOT_AUTHORIZED: notifications")
        #expect(center.addCalls == 0)
    }

    @Test @MainActor func `chat push schedules when notifications are already allowed`() async throws {
        let restorePreference = overrideNotificationServingPreference(true)
        defer { restorePreference() }
        let (center, appModel) = makeNotificationModel(status: .authorized)
        let req = try makeInvokeRequest(
            id: "chat-push-on",
            command: OpenClawChatCommand.push.rawValue,
            params: OpenClawChatPushParams(text: "Build finished", speak: false))

        let res = await appModel.handleInvoke(req)

        #expect(res.ok)
        #expect(center.addCalls == 1)
    }

    @Test @MainActor func `cancelled chat push cannot continue as speech after authorization`() async throws {
        let (center, appModel) = makeNotificationModel(status: .denied)
        let authorizationGate = NotificationAuthorizationGate()
        center.authorizationStatusHandler = { await authorizationGate.wait() }
        let request = try makeInvokeRequest(
            id: "cancelled-chat-push",
            command: OpenClawChatCommand.push.rawValue,
            params: OpenClawChatPushParams(text: "Cancelled notification test", speak: true))
        let invocation = Task { @MainActor in await appModel.handleInvoke(request) }
        let deadline = ContinuousClock().now.advanced(by: .seconds(2))
        while await !(authorizationGate.hasStarted()), ContinuousClock().now < deadline {
            await Task.yield()
        }
        let authorizationStarted = await authorizationGate.hasStarted()
        invocation.cancel()
        await authorizationGate.resume(returning: .denied)
        let response = await invocation.value
        await Task.yield()
        TalkSystemSpeechSynthesizer.shared.stop()

        #expect(authorizationStarted)
        #expect(!response.ok)
        #expect(response.error?.message == "node invoke cancelled")
        #expect(center.addCalls == 0)
    }

    @Test @MainActor func `handle invoke rejects invalid screen format`() async {
        let appModel = NodeAppModel()
        let params = OpenClawScreenRecordParams(format: "gif")
        let data = try? JSONEncoder().encode(params)
        let json = data.flatMap { String(data: $0, encoding: .utf8) }

        let req = BridgeInvokeRequest(
            id: "screen",
            command: OpenClawScreenCommand.record.rawValue,
            paramsJSON: json)

        let res = await appModel.handleInvoke(req)
        #expect(res.ok == false)
        #expect(res.error?.message.contains("screen format must be mp4") == true)
    }

    @Test @MainActor func `handle invoke unknown command returns invalid request`() async {
        let appModel = NodeAppModel()
        let req = BridgeInvokeRequest(id: "unknown", command: "nope")
        let res = await appModel.handleInvoke(req)
        #expect(res.ok == false)
        #expect(res.error?.code == .invalidRequest)
    }

    @Test @MainActor func `handle invoke watch status returns service snapshot`() async throws {
        let watchService = MockWatchMessagingService()
        watchService.currentStatus = WatchMessagingStatus(
            supported: true,
            paired: true,
            appInstalled: true,
            reachable: false,
            activationState: "inactive")
        let appModel = NodeAppModel(watchMessagingService: watchService)
        let req = BridgeInvokeRequest(id: "watch-status", command: OpenClawWatchCommand.status.rawValue)

        let res = await appModel.handleInvoke(req)
        #expect(res.ok == true)

        let payloadData = try #require(res.payloadJSON?.data(using: .utf8))
        let payload = try JSONDecoder().decode(OpenClawWatchStatusPayload.self, from: payloadData)
        #expect(payload.supported == true)
        #expect(payload.reachable == false)
        #expect(payload.activationState == "inactive")
    }

    @Test @MainActor func `watch status refresh publishes service snapshot`() async {
        let watchService = MockWatchMessagingService()
        let status = WatchMessagingStatus(
            supported: true,
            paired: true,
            appInstalled: true,
            reachable: false,
            activationState: "activated")
        watchService.currentStatus = status
        let appModel = NodeAppModel(watchMessagingService: watchService)

        await appModel.refreshWatchMessagingStatus()

        #expect(appModel.watchMessagingStatus == status)
    }

    @Test @MainActor func `watch status callback publishes reachability changes`() async throws {
        let (watchService, appModel) = makeWatchModel()
        let status = WatchMessagingStatus(
            supported: true,
            paired: true,
            appInstalled: true,
            reachable: true,
            activationState: "activated")

        watchService.emitStatus(status)
        try await TestWait.observed("Watch reachability status") { appModel.watchMessagingStatus == status }

        #expect(appModel.watchMessagingStatus == status)
    }

    @Test @MainActor func `handle invoke watch notify routes to watch service`() async throws {
        let watchService = MockWatchMessagingService()
        watchService.nextSendResult = WatchNotificationSendResult(
            deliveredImmediately: false,
            queuedForDelivery: true,
            transport: "transferUserInfo")
        let appModel = NodeAppModel(watchMessagingService: watchService)
        appModel.connectedGatewayID = "gateway-watch-notify"
        let params = OpenClawWatchNotifyParams(
            title: "OpenClaw",
            body: "Meeting with Peter is at 4pm",
            priority: .timeSensitive)
        let req = try makeInvokeRequest(
            id: "watch-notify",
            command: OpenClawWatchCommand.notify.rawValue,
            params: params)

        let res = await appModel.handleInvoke(req, gatewayStableID: "gateway-a")
        #expect(res.ok == true)
        #expect(watchService.lastSent?.params.title == "OpenClaw")
        #expect(watchService.lastSent?.params.body == "Meeting with Peter is at 4pm")
        #expect(watchService.lastSent?.params.priority == .timeSensitive)
        #expect(watchService.lastSent?.gatewayStableID == "gateway-a")

        let payloadData = try #require(res.payloadJSON?.data(using: .utf8))
        let payload = try JSONDecoder().decode(OpenClawWatchNotifyPayload.self, from: payloadData)
        #expect(payload.deliveredImmediately == false)
        #expect(payload.queuedForDelivery == true)
        #expect(payload.transport == "transferUserInfo")
    }

    @Test @MainActor func `cancelled watch notification preserves cancellation after transport`() async throws {
        let restorePreference = overrideNotificationServingPreference(false)
        defer { restorePreference() }
        let (watchService, appModel) = makeWatchModel()
        let transportGate = WatchSnapshotSendGate()
        watchService.sendNotificationHandler = {
            await transportGate.wait()
            return WatchNotificationSendResult(
                deliveredImmediately: false,
                queuedForDelivery: true,
                transport: "transferUserInfo")
        }
        let request = try makeInvokeRequest(
            id: "cancelled-watch-notify",
            command: OpenClawWatchCommand.notify.rawValue,
            params: OpenClawWatchNotifyParams(title: "OpenClaw", body: "Cancelled mirror test"))
        let invocation = Task { @MainActor in await appModel.handleInvoke(request) }
        let deadline = ContinuousClock().now.advanced(by: .seconds(2))
        while await !(transportGate.hasStarted()), ContinuousClock().now < deadline {
            await Task.yield()
        }
        let transportStarted = await transportGate.hasStarted()
        invocation.cancel()
        await transportGate.resume()
        let response = await invocation.value

        #expect(transportStarted)
        #expect(!response.ok)
        #expect(response.error?.message == "node invoke cancelled")
    }

    @Test @MainActor func `watch notification receipt accepts an independent phone mirror`() async throws {
        let restorePreference = overrideNotificationServingPreference(true)
        defer { restorePreference() }
        let center = MockBootstrapNotificationCenter()
        let (watchService, appModel) = makeWatchModel(notificationCenter: center)
        let mirrorGate = WatchSnapshotSendGate()
        center.authorizationStatusHandler = {
            await mirrorGate.wait()
            return .authorized
        }
        watchService.nextSendResult = WatchNotificationSendResult(
            deliveredImmediately: false,
            queuedForDelivery: true,
            transport: "transferUserInfo")
        let request = try makeInvokeRequest(
            id: "accepted-watch-mirror",
            command: OpenClawWatchCommand.notify.rawValue,
            params: OpenClawWatchNotifyParams(
                title: " OpenClaw ",
                body: " Accepted mirror test\n",
                risk: .high,
                actions: [
                    OpenClawWatchAction(id: " ", label: "Ignored"),
                    OpenClawWatchAction(id: " a1 ", label: " A1 "),
                    OpenClawWatchAction(id: "a2", label: " "),
                    OpenClawWatchAction(id: "a2", label: "A2"),
                    OpenClawWatchAction(id: "a3", label: "A3"),
                    OpenClawWatchAction(id: "a4", label: "A4"),
                    OpenClawWatchAction(id: "a5", label: "A5"),
                ]))
        let invocation = Task { @MainActor in await appModel.handleInvoke(request) }
        let deadline = ContinuousClock().now.advanced(by: .seconds(2))
        while await !(mirrorGate.hasStarted()), ContinuousClock().now < deadline {
            await Task.yield()
        }
        let mirrorStarted = await mirrorGate.hasStarted()
        let responseBeforeMirror: BridgeInvokeResponse
        do {
            responseBeforeMirror = try await TestWait.value(of: invocation, "Watch notification response")
        } catch {
            invocation.cancel()
            await mirrorGate.resume()
            _ = await invocation.value
            throw error
        }
        invocation.cancel()
        await mirrorGate.resume()
        _ = await invocation.value
        try await center.notificationAdded.wait("independent phone notification mirror")

        #expect(mirrorStarted)
        #expect(responseBeforeMirror.ok)
        #expect(center.addCalls == 1)
        let content = try #require(center.lastAddedRequest?.content)
        #expect(content.title == "OpenClaw")
        #expect(content.body == "Accepted mirror test")
        #expect(content.interruptionLevel == .timeSensitive)
        #expect((0..<4).compactMap {
            content.userInfo[WatchPromptNotificationBridge.actionIDKey(index: $0)] as? String
        } == ["a1", "a2", "a3", "a4"])
        #expect(content.userInfo[WatchPromptNotificationBridge.actionLabelKey(index: 0)] as? String == "A1")
        #expect(content.userInfo[WatchPromptNotificationBridge.actionIDKey(index: 4)] == nil)
    }

    @Test @MainActor func `watch notification encodes the exact immutable quick reply target`() throws {
        let context = OpenClawWatchChatDeliveryContext(
            gatewayStableID: " gateway-e\u{301} ",
            routeGeneration: "issued-generation",
            agentId: "researcher",
            sessionKey: "global",
            deliverySessionKey: "global",
            sessionRoutingContract: "global|main|main")
        let payload = WatchMessagingPayloadCodec.encodeNotificationPayload(
            id: "prompt-a",
            params: OpenClawWatchNotifyParams(title: "Task", body: "Review?"),
            gatewayStableID: context.gatewayStableID,
            chatDeliveryContext: context)
        let encoded = try #require(payload["chatDeliveryContext"] as? [String: Any])
        #expect(try OpenClawWatchChatDeliveryCodec.decodeContext(encoded) == context)
        #expect((payload["sessionKey"] as? String)?.utf8.elementsEqual(context.sessionKey.utf8) == true)
        #expect((payload["gatewayStableID"] as? String)?.utf8.elementsEqual(context.gatewayStableID.utf8) == true)
    }

    @Test @MainActor func `watch exec approval codec preserves gateway owner`() throws {
        let approval = OpenClawWatchExecApprovalItem(
            id: "approval-a",
            gatewayStableID: "gateway-a",
            commandText: "echo safe",
            warningText: "Review shell expansion",
            allowedDecisions: [.allowOnce, .deny])
        let prompt = WatchMessagingPayloadCodec.encodeExecApprovalPromptPayload(
            OpenClawWatchExecApprovalPromptMessage(approval: approval))
        let encodedApproval = try #require(prompt["approval"] as? [String: Any])
        #expect(encodedApproval["gatewayStableID"] as? String == "gateway-a")
        #expect(encodedApproval["warningText"] as? String == "Review shell expansion")

        let reply = try #require(try parseWatchExecApprovalResolvePayload([
            "type": OpenClawWatchPayloadType.execApprovalResolve.rawValue,
            "replyId": "reply-a",
            "approvalId": "approval-a",
            "gatewayStableID": "gateway-a",
            "decision": OpenClawWatchExecApprovalDecision.allowOnce.rawValue,
        ], transport: "sendMessage"))
        #expect(reply.gatewayStableID == "gateway-a")

        let resolved = WatchMessagingPayloadCodec.encodeExecApprovalResolvedPayload(
            OpenClawWatchExecApprovalResolvedMessage(
                approvalId: "approval-a",
                gatewayStableID: "gateway-a",
                outcome: .allowedAlways,
                outcomeText: "This approval was already set to Always Allow."))
        let expired = WatchMessagingPayloadCodec.encodeExecApprovalExpiredPayload(
            OpenClawWatchExecApprovalExpiredMessage(
                approvalId: "approval-a",
                gatewayStableID: "gateway-a",
                reason: .notFound))
        #expect(resolved["gatewayStableID"] as? String == "gateway-a")
        #expect(resolved["outcome"] as? String == "allowedAlways")
        #expect(resolved["outcomeText"] as? String == "This approval was already set to Always Allow.")
        #expect(expired["gatewayStableID"] as? String == "gateway-a")

        let requestID = "\u{0085}snapshot-request-a"
        let heldApprovalID = "\u{0085}held-approval-a\u{0085}"
        let activeResolutionAttemptID = "\u{0085}resolution-attempt-a\u{0085}"
        let snapshotRequest = try #require(
            try parseWatchExecApprovalSnapshotRequestPayload([
                "type": OpenClawWatchPayloadType.execApprovalSnapshotRequest.rawValue,
                "requestId": requestID,
                "gatewayStableID": "gateway-a",
                "heldApprovals": [
                    [
                        "approvalId": heldApprovalID,
                        "activeResolutionAttemptId": activeResolutionAttemptID,
                    ],
                    ["approvalId": "held-approval-b"],
                ],
            ], transport: "sendMessage"))
        #expect(Array(snapshotRequest.requestId.utf8) == Array(requestID.utf8))
        #expect(snapshotRequest.gatewayStableID == "gateway-a")
        #expect(snapshotRequest.heldApprovals.count == 2)
        #expect(Array(snapshotRequest.heldApprovals[0].approvalId.utf8) == Array(heldApprovalID.utf8))
        #expect(try Array(#require(snapshotRequest.heldApprovals[0].activeResolutionAttemptId).utf8) ==
            Array(activeResolutionAttemptID.utf8))
        #expect(snapshotRequest.heldApprovals[1].activeResolutionAttemptId == nil)

        let snapshot = WatchMessagingPayloadCodec.encodeExecApprovalSnapshotPayload(
            OpenClawWatchExecApprovalSnapshotMessage(
                approvals: [approval],
                gatewayStableID: "gateway-a",
                requestId: requestID,
                requestGatewayStableID: "gateway-a"))
        #expect(try Array(#require(snapshot["requestId"] as? String).utf8) == Array(requestID.utf8))
        #expect(snapshot["requestGatewayStableID"] as? String == "gateway-a")

        let legacySnapshot = try JSONDecoder().decode(
            OpenClawWatchExecApprovalSnapshotMessage.self,
            from: Data(#"{"type":"watch.execApproval.snapshot","approvals":[]}"#.utf8))
        #expect(legacySnapshot.requestId == nil)
        #expect(legacySnapshot.requestGatewayStableID == nil)
        #expect(throws: DecodingError.self) {
            _ = try JSONDecoder().decode(
                OpenClawWatchExecApprovalSnapshotRequestMessage.self,
                from: Data(#"{"type":"watch.execApproval.snapshotRequest","requestId":"legacy"}"#.utf8))
        }
        // Shipped Watch binaries request snapshots with neither requestId nor heldApprovals.
        let shippedShapeRequest = try #require(
            try parseWatchExecApprovalSnapshotRequestPayload([
                "type": OpenClawWatchPayloadType.execApprovalSnapshotRequest.rawValue,
            ], transport: "sendMessage"))
        #expect(!shippedShapeRequest.requestId.isEmpty)
        #expect(shippedShapeRequest.heldApprovals.isEmpty)
        #expect(shippedShapeRequest.gatewayStableID == nil)
        let missingHeldApprovalsRequest = try #require(
            try parseWatchExecApprovalSnapshotRequestPayload([
                "type": OpenClawWatchPayloadType.execApprovalSnapshotRequest.rawValue,
                "requestId": "missing-held-approvals",
            ], transport: "applicationContext"))
        #expect(missingHeldApprovalsRequest.requestId == "missing-held-approvals")
        #expect(missingHeldApprovalsRequest.heldApprovals.isEmpty)
        let missingRequestIdRequest = try #require(
            try parseWatchExecApprovalSnapshotRequestPayload([
                "type": OpenClawWatchPayloadType.execApprovalSnapshotRequest.rawValue,
                "heldApprovals": [],
            ], transport: "applicationContext"))
        #expect(!missingRequestIdRequest.requestId.isEmpty)
        let emptyRequestIdRequest = try #require(
            try parseWatchExecApprovalSnapshotRequestPayload([
                "type": OpenClawWatchPayloadType.execApprovalSnapshotRequest.rawValue,
                "requestId": "",
                "heldApprovals": [],
            ], transport: "applicationContext"))
        #expect(!emptyRequestIdRequest.requestId.isEmpty)
        // A present heldApprovals key keeps strict rejection when malformed.
        #expect(try parseWatchExecApprovalSnapshotRequestPayload([
            "type": OpenClawWatchPayloadType.execApprovalSnapshotRequest.rawValue,
            "requestId": "malformed-held-approvals-shape",
            "heldApprovals": "not-an-array",
        ], transport: "applicationContext") == nil)
        #expect(try parseWatchExecApprovalSnapshotRequestPayload([
            "type": OpenClawWatchPayloadType.execApprovalSnapshotRequest.rawValue,
            "requestId": "malformed-held-approval",
            "heldApprovals": [
                ["approvalId": "valid"],
                ["approvalId": ""],
            ],
        ], transport: "applicationContext") == nil)
        #expect(try parseWatchExecApprovalSnapshotRequestPayload([
            "type": OpenClawWatchPayloadType.execApprovalSnapshotRequest.rawValue,
            "requestId": "malformed-attempt",
            "heldApprovals": [[
                "approvalId": "valid",
                "activeResolutionAttemptId": "",
            ]],
        ], transport: "applicationContext") == nil)
    }

    @Test @MainActor func `watch exec approval codec round trips exact opaque identifiers`() throws {
        let approvalID = "\u{0085}approval-a\u{0085}"
        let gatewayID = "\u{0085}gateway-a\u{0085}"
        let replyID = "\u{0085}reply-e\u{0301}\u{0085}"
        let prompt = WatchMessagingPayloadCodec.encodeExecApprovalPromptPayload(
            OpenClawWatchExecApprovalPromptMessage(approval: OpenClawWatchExecApprovalItem(
                id: approvalID,
                gatewayStableID: gatewayID,
                commandText: "echo exact",
                allowedDecisions: [.allowOnce, .deny])))
        let encodedApproval = try #require(prompt["approval"] as? [String: Any])
        let encodedApprovalID = try #require(encodedApproval["id"] as? String)
        let encodedGatewayID = try #require(encodedApproval["gatewayStableID"] as? String)
        let reply = try #require(try parseWatchExecApprovalResolvePayload([
            "type": OpenClawWatchPayloadType.execApprovalResolve.rawValue,
            "replyId": replyID,
            "approvalId": encodedApprovalID,
            "gatewayStableID": encodedGatewayID,
            "decision": OpenClawWatchExecApprovalDecision.allowOnce.rawValue,
        ], transport: "sendMessage"))

        #expect(Array(reply.replyId.utf8) == Array(replyID.utf8))
        #expect(Array(reply.approvalId.utf8) == Array(approvalID.utf8))
        #expect(try Array(#require(reply.gatewayStableID).utf8) == Array(gatewayID.utf8))
    }

    @Test @MainActor func `watch direct node setup codec carries opaque setup code`() {
        let payload = WatchMessagingPayloadCodec.encodeDirectNodeSetupPayload(
            setupCode: "opaque-bootstrap-code")

        #expect(payload["type"] as? String == OpenClawWatchPayloadType.directNodeSetup.rawValue)
        #expect(payload["setupCode"] as? String == "opaque-bootstrap-code")
        #expect(payload["sentAtMs"] is Int64)
        #expect(payload["token"] == nil)
        #expect(payload["password"] == nil)
    }

    @Test @MainActor func `watch payload codec preserves 64 bit epoch milliseconds`() throws {
        let sentAtMs: Int64 = 1_725_000_000_123
        let encodedTimestamp = NSNumber(value: sentAtMs)

        let resolution = try #require(try parseWatchExecApprovalResolvePayload([
            "type": OpenClawWatchPayloadType.execApprovalResolve.rawValue,
            "approvalId": "approval-a",
            "decision": OpenClawWatchExecApprovalDecision.allowOnce.rawValue,
            "sentAtMs": encodedTimestamp,
        ], transport: "sendMessage"))
        let approvalSnapshotRequest = try #require(
            try parseWatchExecApprovalSnapshotRequestPayload([
                "type": OpenClawWatchPayloadType.execApprovalSnapshotRequest.rawValue,
                "requestId": "timestamp-request",
                "sentAtMs": encodedTimestamp,
                "heldApprovals": [],
            ], transport: "sendMessage"))
        let appSnapshotRequest = try #require(try parseWatchAppSnapshotRequestPayload([
            "type": OpenClawWatchPayloadType.appSnapshotRequest.rawValue,
            "sentAtMs": encodedTimestamp,
        ], transport: "sendMessage"))
        let appCommand = try #require(try parseWatchAppCommandPayload([
            "type": OpenClawWatchPayloadType.appCommand.rawValue,
            "command": OpenClawWatchAppCommand.refresh.rawValue,
            "sentAtMs": encodedTimestamp,
        ], transport: "sendMessage"))

        #expect(resolution.sentAtMs == sentAtMs)
        #expect(approvalSnapshotRequest.sentAtMs == sentAtMs)
        #expect(appSnapshotRequest.sentAtMs == sentAtMs)
        #expect(appCommand.sentAtMs == sentAtMs)
    }

    @Test @MainActor func `watch application context retains app and approval snapshots`() throws {
        let appPayload = WatchMessagingPayloadCodec.encodeAppSnapshotPayload(
            OpenClawWatchAppSnapshotMessage(
                gatewayStatus: OpenClawWatchAppStatus(code: .gatewayConnected),
                gatewayStatusText: "Connected",
                gatewayConnected: true,
                agentName: "Main",
                agentAvatarURL: "https://example.com/avatar.png",
                sessionKey: "main",
                gatewayStableID: "gateway-a",
                talkStatus: OpenClawWatchAppStatus(code: .talkOff),
                talkStatusText: "Off",
                talkEnabled: false,
                talkListening: false,
                talkSpeaking: false,
                pendingApprovalCount: 1,
                chatStatus: OpenClawWatchAppStatus(code: .chatConnectIPhone),
                chatStatusText: "Connect iPhone chat to read messages",
                snapshotId: "app-a"))
        let approvalPayload = WatchMessagingPayloadCodec.encodeExecApprovalSnapshotPayload(
            OpenClawWatchExecApprovalSnapshotMessage(
                approvals: [
                    OpenClawWatchExecApprovalItem(
                        id: "approval-a",
                        gatewayStableID: "gateway-a",
                        commandText: "echo safe",
                        warningText: "Review shell expansion",
                        allowedDecisions: [.allowOnce, .deny]),
                ],
                gatewayStableID: "gateway-a",
                snapshotId: "approval-a"))

        let appContext = WatchMessagingPayloadCodec.encodeSnapshotApplicationContext(
            appPayload,
            merging: [:])
        let combined = WatchMessagingPayloadCodec.encodeSnapshotApplicationContext(
            approvalPayload,
            merging: appContext)

        #expect(combined["type"] as? String == OpenClawWatchPayloadType.execApprovalSnapshot.rawValue)
        let nestedApp = try #require(
            combined[OpenClawWatchPayloadType.appSnapshot.rawValue] as? [String: Any])
        let nestedApprovals = try #require(
            combined[OpenClawWatchPayloadType.execApprovalSnapshot.rawValue] as? [String: Any])
        #expect(nestedApp["gatewayStableID"] as? String == "gateway-a")
        #expect(nestedApp["agentAvatarUrl"] as? String == "https://example.com/avatar.png")
        #expect(nestedApp["agentAvatarURL"] == nil)
        let nestedChatStatus = try #require(nestedApp["chatStatus"] as? [String: Any])
        #expect(nestedChatStatus["code"] as? String == "chatConnectIPhone")
        #expect(nestedApp["chatStatusCode"] == nil)
        #expect(nestedApp["snapshotId"] as? String == "app-a")
        #expect(nestedApprovals["snapshotId"] as? String == "approval-a")
        #expect(nestedApprovals["gatewayStableID"] as? String == "gateway-a")
        #expect((nestedApprovals["approvals"] as? [Any])?.count == 1)
        let nestedApproval = try #require((nestedApprovals["approvals"] as? [[String: Any]])?.first)
        #expect(nestedApproval["warningText"] as? String == "Review shell expansion")
    }

    @Test @MainActor func `handle invoke watch notify rejects empty message`() async throws {
        let (watchService, appModel) = makeWatchModel()
        let params = OpenClawWatchNotifyParams(title: "   ", body: "\n")
        let req = try makeInvokeRequest(
            id: "watch-notify-empty",
            command: OpenClawWatchCommand.notify.rawValue,
            params: params)

        let res = await appModel.handleInvoke(req)
        #expect(res.ok == false)
        #expect(res.error?.code == .invalidRequest)
        #expect(watchService.lastSent == nil)
    }

    @Test @MainActor func `handle invoke watch notify adds default actions for prompt`() async throws {
        let (watchService, appModel) = makeWatchModel()
        let params = OpenClawWatchNotifyParams(
            title: "Task",
            body: "Action needed",
            priority: .passive,
            promptId: "prompt-123")
        let req = try makeInvokeRequest(
            id: "watch-notify-default-actions",
            command: OpenClawWatchCommand.notify.rawValue,
            params: params)

        let res = await appModel.handleInvoke(req)
        #expect(res.ok == true)
        #expect(watchService.lastSent?.params.risk == .low)
        let actionIDs = watchService.lastSent?.params.actions?.map(\.id)
        #expect(actionIDs == ["done", "snooze_10m", "open_phone", "escalate"])
    }

    @Test @MainActor func `legacy watch reply records update required without a prompt route fallback`() async {
        let (watchService, appModel) = makeWatchModel()
        appModel.connectedGatewayID = "gateway-current"
        watchService.emitLegacyChat()
        let rejected = await waitForMainActorWork { appModel.watchChatDeliveryWarning != nil }
        #expect(rejected)
        #expect(watchService.sentChatReceipts.isEmpty)
        #expect(appModel.openChatRequestID == 0)
    }

    @Test(arguments: ["stale", "whitespace", "trimmed-is-other", "ownerless"])
    @MainActor func `watch notify reply context follows exact installed ingress owner`(scenario: String) async throws {
        let (messaging, model) = makeWatchModel(notificationCenter: MockBootstrapNotificationCenter())
        let suffix = UUID().uuidString
        let currentID = scenario == "whitespace" ? " gateway-\(suffix) " : "gateway-\(suffix)"
        let ingressID: String? = switch scenario {
        case "stale": "other-gateway-\(suffix)"
        case "whitespace", "trimmed-is-other": " gateway-\(suffix) "
        default: nil
        }
        configureMockApprovalRoute(model, stableID: currentID)
        model.selectedAgentId = "ui-other"
        model.gatewayDefaultAgentId = "main"
        let databases = try OpenClawClientDatabases(directoryURL: #require(NodeAppModel.chatDatabaseDirectoryURL()))
        defer {
            try? databases.removeGatewayData(gatewayID: currentID)
            try? databases.close()
            model.disconnectGateway()
        }
        let identity = try #require(OpenClawChatSessionRoutingIdentity(
            scope: "per-sender", mainSessionKey: "main", defaultAgentID: "main"))
        let cache = databases.store(gatewayID: currentID)
        await cache.storeSessionRoutingIdentity(identity)
        await cache.retire()
        let params = OpenClawWatchNotifyParams(
            title: "Exact owner",
            body: "Informational notification",
            promptId: "prompt-\(suffix)",
            sessionKey: "agent:researcher:incident",
            gatewayStableID: currentID)
        let request = try makeInvokeRequest(
            id: "notify-\(suffix)", command: OpenClawWatchCommand.notify.rawValue, params: params)
        let response = await model.handleInvoke(request, gatewayStableID: ingressID)
        #expect(response.ok)
        let sent = try #require(messaging.lastSent)
        #expect(sent.gatewayStableID.map { Data($0.utf8) } == ingressID.map { Data($0.utf8) })
        #expect(sent.params.gatewayStableID.map { Data($0.utf8) } == ingressID.map { Data($0.utf8) })
        if scenario == "whitespace" {
            let context = try #require(messaging.lastChatDeliveryContext)
            #expect(context.gatewayStableID.utf8.elementsEqual(currentID.utf8))
            #expect(context.agentId == "researcher")
            #expect(context.sessionKey == "agent:researcher:incident")
        } else {
            // A foreign or ownerless informational alert cannot borrow the current UI's reply authority.
            #expect(messaging.lastChatDeliveryContext == nil)
        }
    }

    @Test @MainActor func `handle invoke watch notify adds approval defaults`() async throws {
        let (watchService, appModel) = makeWatchModel()
        let params = OpenClawWatchNotifyParams(
            title: "Approval",
            body: "Allow command?",
            promptId: "prompt-approval",
            kind: "approval")
        let req = try makeInvokeRequest(
            id: "watch-notify-approval-defaults",
            command: OpenClawWatchCommand.notify.rawValue,
            params: params)

        let res = await appModel.handleInvoke(req)
        #expect(res.ok == true)
        let actionIDs = watchService.lastSent?.params.actions?.map(\.id)
        #expect(actionIDs == ["approve", "decline", "open_phone", "escalate"])
        #expect(watchService.lastSent?.params.actions?[1].style == "destructive")
    }

    @Test @MainActor func `handle invoke watch notify derives priority from risk and caps actions`() async throws {
        let (watchService, appModel) = makeWatchModel()
        let params = OpenClawWatchNotifyParams(
            title: "Urgent",
            body: "Check now",
            risk: .high,
            actions: [
                OpenClawWatchAction(id: "a1", label: "A1"),
                OpenClawWatchAction(id: "a2", label: "A2"),
                OpenClawWatchAction(id: "a3", label: "A3"),
                OpenClawWatchAction(id: "a4", label: "A4"),
                OpenClawWatchAction(id: "a5", label: "A5"),
            ])
        let req = try makeInvokeRequest(
            id: "watch-notify-derive-priority",
            command: OpenClawWatchCommand.notify.rawValue,
            params: params)

        let res = await appModel.handleInvoke(req)
        #expect(res.ok == true)
        #expect(watchService.lastSent?.params.priority == .timeSensitive)
        #expect(watchService.lastSent?.params.risk == .high)
        let actionIDs = watchService.lastSent?.params.actions?.map(\.id)
        #expect(actionIDs == ["a1", "a2", "a3", "a4"])
    }

    @Test @MainActor func `handle invoke watch notify returns unavailable on delivery failure`() async throws {
        let watchService = MockWatchMessagingService()
        watchService.sendError = NSError(
            domain: "watch",
            code: 1,
            userInfo: [NSLocalizedDescriptionKey: "WATCH_UNAVAILABLE: no paired Apple Watch"])
        let appModel = NodeAppModel(watchMessagingService: watchService)
        let params = OpenClawWatchNotifyParams(title: "OpenClaw", body: "Delivery check")
        let req = try makeInvokeRequest(
            id: "watch-notify-fail",
            command: OpenClawWatchCommand.notify.rawValue,
            params: params)

        let res = await appModel.handleInvoke(req)
        #expect(res.ok == false)
        #expect(res.error?.code == .unavailable)
        #expect(res.error?.message.contains("WATCH_UNAVAILABLE") == true)
    }

    @Test @MainActor func `handle deep link records failure when not connected`() async throws {
        let appModel = NodeAppModel()
        let url = try #require(URL(string: "openclaw://agent?message=hello"))
        await appModel.handleDeepLink(url: url)
        #expect(ShareGatewayRelaySettings.loadLastEvent()?.contains("gateway not connected") == true)
    }

    @Test @MainActor func `handle deep link records oversized message rejection`() async throws {
        let appModel = NodeAppModel()
        let msg = String(repeating: "a", count: 20001)
        let url = try #require(URL(string: "openclaw://agent?message=\(msg)"))
        await appModel.handleDeepLink(url: url)
        #expect(ShareGatewayRelaySettings.loadLastEvent()?.contains("message too large") == true)
    }

    @Test @MainActor func `handle deep link requires confirmation when connected and unkeyed`() async {
        let appModel = NodeAppModel()
        appModel.apply(.connected(GatewaySessionInfo()), to: .node, route: nil)
        appModel.testAgentRequestHandler = { _ in }
        let url = makeAgentDeepLinkURL(message: "hello from deep link")

        await appModel.handleDeepLink(url: url)
        #expect(appModel.pendingAgentDeepLinkPrompt != nil)
        #expect(appModel.openChatRequestID == 0)

        await appModel.approvePendingAgentDeepLinkPrompt()
        #expect(appModel.pendingAgentDeepLinkPrompt == nil)
        #expect(appModel.openChatRequestID == 1)
        #expect(ShareGatewayRelaySettings.loadLastEvent()?.contains("Sent to gateway") == true)
    }

    @Test @MainActor func `handle deep link coalesces prompt when rate limited`() async throws {
        let appModel = NodeAppModel()
        appModel.apply(.connected(GatewaySessionInfo()), to: .node, route: nil)

        await appModel.handleDeepLink(url: makeAgentDeepLinkURL(message: "first prompt"))
        let firstPrompt = try #require(appModel.pendingAgentDeepLinkPrompt)

        await appModel.handleDeepLink(url: makeAgentDeepLinkURL(message: "second prompt"))
        let coalescedPrompt = try #require(appModel.pendingAgentDeepLinkPrompt)

        #expect(coalescedPrompt.id != firstPrompt.id)
        #expect(coalescedPrompt.messagePreview.contains("second prompt"))
    }

    @Test @MainActor func `handle deep link strips delivery fields before confirmation`() async throws {
        let appModel = NodeAppModel()
        appModel.apply(.connected(GatewaySessionInfo()), to: .node, route: nil)
        let url = makeAgentDeepLinkURL(
            message: "route this",
            deliver: true,
            to: "123456",
            channel: "telegram")

        await appModel.handleDeepLink(url: url)
        let prompt = try #require(appModel.pendingAgentDeepLinkPrompt)
        #expect(prompt.request.deliver == false)
        #expect(prompt.request.to == nil)
        #expect(prompt.request.channel == nil)
    }

    @Test @MainActor func `handle deep link rejects long message when connected`() async {
        let appModel = NodeAppModel()
        appModel.apply(.connected(GatewaySessionInfo()), to: .node, route: nil)
        let message = String(repeating: "x", count: 241)
        let url = makeAgentDeepLinkURL(message: message)

        await appModel.handleDeepLink(url: url)
        #expect(appModel.pendingAgentDeepLinkPrompt == nil)
        #expect(ShareGatewayRelaySettings.loadLastEvent()?.contains("Rejected") == true)
    }

    @Test @MainActor func `handle deep link with retired stored key still requires confirmation`() async throws {
        let retiredKeyName = "deeplink.agent.key"
        UserDefaults.standard.set("retired-demo-key", forKey: retiredKeyName)
        defer { UserDefaults.standard.removeObject(forKey: retiredKeyName) }
        let appModel = NodeAppModel()
        appModel.apply(.connected(GatewaySessionInfo()), to: .node, route: nil)
        var sent: [AgentDeepLink] = []
        appModel.testAgentRequestHandler = { sent.append($0) }
        let url = try #require(URL(
            string: "openclaw://agent?message=keyed&deliver=1&to=123456&channel=telegram&key=retired-demo-key"))

        await appModel.handleDeepLink(url: url)
        #expect(appModel.pendingAgentDeepLinkPrompt != nil)
        #expect(sent.isEmpty)

        appModel.declinePendingAgentDeepLinkPrompt()
        #expect(appModel.pendingAgentDeepLinkPrompt == nil)
        #expect(sent.isEmpty)

        // A fresh model skips the 5 s prompt throttle without waiting on it.
        let approvingModel = NodeAppModel()
        approvingModel.apply(.connected(GatewaySessionInfo()), to: .node, route: nil)
        approvingModel.testAgentRequestHandler = { sent.append($0) }
        await approvingModel.handleDeepLink(url: url)
        #expect(sent.isEmpty)
        await approvingModel.approvePendingAgentDeepLinkPrompt()
        #expect(sent.count == 1)
        let request = try #require(sent.first)
        #expect(request.deliver == false)
        #expect(request.to == nil)
        #expect(request.channel == nil)
    }

    @Test @MainActor func `stored operator scopes request permissions without granting disconnected authority`() throws {
        let tempDir = FileManager.default.temporaryDirectory
            .appendingPathComponent(UUID().uuidString, isDirectory: true)
        try FileManager.default.createDirectory(at: tempDir, withIntermediateDirectories: true)
        let previousStateDir = ProcessInfo.processInfo.environment["OPENCLAW_STATE_DIR"]
        setenv("OPENCLAW_STATE_DIR", tempDir.path, 1)
        defer {
            if let previousStateDir {
                setenv("OPENCLAW_STATE_DIR", previousStateDir, 1)
            } else {
                unsetenv("OPENCLAW_STATE_DIR")
            }
            try? FileManager.default.removeItem(at: tempDir)
        }

        let appModel = NodeAppModel()
        defer { appModel.disconnectGateway() }
        let stableID = "manual|gateway.example.com|443"
        let authenticationOwnerID = stableID
        let config = try GatewayConnectConfig(
            url: #require(URL(string: "wss://127.0.0.1:1")),
            stableID: stableID,
            tls: nil,
            token: nil,
            bootstrapToken: nil,
            password: nil,
            nodeOptions: GatewayConnectOptions(
                role: "node",
                scopes: [],
                caps: [],
                commands: [],
                permissions: [:],
                clientId: "openclaw-ios",
                clientMode: "node",
                clientDisplayName: nil,
                deviceAuthGatewayID: authenticationOwnerID))
        appModel.applyGatewayConnectConfig(config)
        let identity = DeviceIdentityStore.loadOrCreate()
        #expect(appModel.hasOperatorAdminScope == false)

        _ = DeviceAuthStore.storeToken(
            deviceId: identity.deviceId,
            role: "operator",
            token: "operator-token",
            scopes: ["operator.read", "operator.admin", "operator.approvals"],
            gatewayID: authenticationOwnerID)
        #expect(appModel.hasOperatorAdminScope == false)
        #expect(appModel._test_shouldRequestStoredOperatorAdminScope(gatewayID: authenticationOwnerID))
        #expect(appModel._test_shouldRequestStoredOperatorApprovalScope(
            gatewayID: authenticationOwnerID,
            forceTalkPermissionUpgradeRequest: true))

        let otherStableID = "manual|other.example.com|443"
        #expect(!appModel._test_shouldRequestStoredOperatorAdminScope(gatewayID: otherStableID))
        #expect(!appModel._test_shouldRequestStoredOperatorApprovalScope(
            gatewayID: otherStableID,
            forceTalkPermissionUpgradeRequest: true))

        DeviceAuthStore.clearToken(
            deviceId: identity.deviceId,
            role: "operator",
            gatewayID: authenticationOwnerID)
        #expect(appModel.hasOperatorAdminScope == false)
    }

    @Test @MainActor func `send voice transcript throws when gateway offline`() async {
        let appModel = NodeAppModel()
        await #expect(throws: Error.self) {
            try await appModel.sendVoiceTranscript(text: "hello", sessionKey: "main")
        }
    }

    @Test
    func `cancellation retires queued and late one shot frames`() async {
        let socket = GatewayTestWebSocketTask()
        socket.resume()
        socket.emitReceiveSuccess(.string("queued-before-cancellation"))
        socket.cancel(with: .normalClosure, reason: nil)
        let (events, continuation) = AsyncStream<Result<URLSessionWebSocketTask.Message, Error>>.makeStream()
        socket.receive { continuation.yield($0) }
        socket.emitReceiveSuccess(.string("late-after-cancellation"))
        continuation.finish()
        var errors: [URLError.Code] = []
        for await result in events {
            switch result {
            case .success:
                Issue.record("Canceled sockets must not deliver queued or late frames")
            case let .failure(error):
                errors.append((error as? URLError)?.code ?? .unknown)
            }
        }
        #expect(errors == [.cancelled])
    }
}

extension TalkModeManagerTests {
    @Test(.serialized, .testWaitLimit, arguments: ["ready", "stop", "session-switch"])
    @MainActor func `PTT startup refusal preserves its send until acceptance or invalidation`(
        action: String) async throws
    {
        let talkMode = TalkModeManager(allowSimulatorCapture: true)
        let gateway = GatewayNodeSession()
        let refusal = TalkPreparationBarrier()
        var sends: [Data] = []
        var accepted = false
        let recordSend: @MainActor @Sendable (Data) -> Int = { params in
            sends.append(params)
            return sends.count
        }
        let finishAcceptedTurn: @MainActor @Sendable () -> Void = {
            accepted = true
            // Admission is the boundary under test; stop before starting real speech output.
            talkMode.stop()
        }
        defer {
            refusal.release()
            talkMode.stop()
        }
        let socket = GatewayTestWebSocketTask(sendHook: { socket, message, _ in
            let data: Data = switch message {
            case let .data(value): value
            case let .string(value): Data(value.utf8)
            @unknown default: Data()
            }
            let frame = try #require(JSONSerialization.jsonObject(with: data) as? [String: Any])
            guard let method = frame["method"] as? String, method != "connect" else { return }
            var response: [String: Any] = try [
                "type": "res", "id": #require(frame["id"] as? String), "ok": true, "payload": [:],
            ]
            var holdRefusal = false
            if method == "chat.send" {
                let params = try #require(frame["params"] as? [String: Any])
                let attempt = try await recordSend(JSONSerialization.data(withJSONObject: params, options: .sortedKeys))
                if attempt == 1 {
                    response["ok"] = false
                    response["error"] = [
                        "code": "UNAVAILABLE", "message": "Agent is preparing", "retryable": true,
                        "retryAfterMs": 1,
                        "details": ["reason": "startup-sidecars", "method": "chat.send"],
                    ]
                    holdRefusal = action != "ready"
                } else {
                    response["payload"] = try [
                        "runId": #require(params["idempotencyKey"] as? String), "status": "ok",
                    ]
                }
            } else if method == "chat.history" {
                await finishAcceptedTurn()
            }
            try socket.emitReceiveSuccess(.data(JSONSerialization.data(withJSONObject: response)))
            if holdRefusal { await refusal.suspendFirstPreparation() }
        }, receiveHook: { socket, index in
            if index == 0 { return .data(GatewayWebSocketTestSupport.connectChallengeData()) }
            return .data(GatewayWebSocketTestSupport.connectOkData(
                id: socket.snapshotConnectRequestID() ?? "connect",
                capabilities: [GatewayServerCapability.chatSendRoutingContract.rawValue]))
        })
        var options = GatewayWebSocketTestSupport.identityFreeOperatorConnectOptions
        options.allowStoredDeviceAuth = false
        try await gateway.connect(
            url: #require(URL(string: "ws://talk-startup-test.invalid")),
            credentials: .init(),
            connectOptions: options,
            sessionBox: WebSocketSessionBox(session: GatewayTestWebSocketSession(taskFactory: { socket })),
            onConnected: {},
            onDisconnected: { _ in },
            onInvoke: { BridgeInvokeResponse(id: $0.id, ok: true) })
        talkMode.attachGateway(gateway)
        talkMode.updateMainSessionKey("agent:main:startup-test")
        talkMode.updateGatewayConnected(true)
        let capture = try await talkMode.beginPushToTalk()
        await talkMode._test_handlePushToTalkTranscript(
            "Keep this spoken message", isFinal: false, captureId: capture.captureId)
        #expect(talkMode.endPushToTalk(captureId: capture.captureId).status == "queued")
        if action != "ready" {
            await refusal.waitUntilEntered()
            if action == "stop" {
                talkMode.stop()
            } else {
                talkMode.updateMainSessionKey("agent:main:replacement")
            }
            refusal.release()
        }
        await waitForTalkCondition { talkMode._test_finishingPushToTalkCaptureId() == nil }
        await gateway.disconnect()
        #expect(accepted == (action == "ready"))
        try #require(sends.count == (action == "ready" ? 2 : 1))
        let first = try #require(JSONSerialization.jsonObject(with: sends[0]) as? [String: Any])
        #expect((first["message"] as? String)?.contains("Keep this spoken message") == true)
        #expect(first["sessionKey"] as? String == "agent:main:startup-test")
        #expect((first["idempotencyKey"] as? String)?.isEmpty == false)
        if action == "ready" { #expect(sends[0] == sends[1]) }
    }
}
