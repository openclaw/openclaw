import Foundation
import Observation
import OpenClawKit
import OpenClawProtocol
import SwiftUI
import Synchronization
import Testing
#if os(macOS)
import AppKit
#endif
@testable import OpenClawChatUI

private func chatTextMessage(
    role: String,
    text: String,
    timestamp: Double,
    contentId: String? = nil,
    idempotencyKey: String? = nil) -> AnyCodable
{
    var content: [String: Any] = ["type": "text", "text": text]
    if let contentId {
        content["id"] = contentId
    }
    var message: [String: Any] = [
        "role": role,
        "content": [content],
        "timestamp": timestamp,
    ]
    if let idempotencyKey {
        message["__openclaw"] = ["idempotencyKey": idempotencyKey]
    }
    return AnyCodable(message)
}

private func userText(_ text: String, at timestamp: Double, idempotencyKey: String? = nil) -> AnyCodable {
    chatTextMessage(role: "user", text: text, timestamp: timestamp, idempotencyKey: idempotencyKey)
}

private func assistantText(
    _ text: String,
    at timestamp: Double,
    contentId: String? = nil,
    idempotencyKey: String? = nil) -> AnyCodable
{
    chatTextMessage(
        role: "assistant",
        text: text,
        timestamp: timestamp,
        contentId: contentId,
        idempotencyKey: idempotencyKey)
}

private func textHistory(_ messages: AnyCodable...) -> OpenClawChatHistoryPayload {
    historyPayload(messages: messages)
}

private func textHistory(sessionId: String?, _ messages: AnyCodable...) -> OpenClawChatHistoryPayload {
    historyPayload(sessionId: sessionId, messages: messages)
}

private func chatErrorMessage(role: String, errorMessage: String, timestamp: Double) -> AnyCodable {
    AnyCodable([
        "role": role,
        "content": [],
        "timestamp": timestamp,
        "stopReason": "error",
        "errorMessage": errorMessage,
    ])
}

extension [OpenClawChatMessage] {
    fileprivate func containsUserText(_ text: String) -> Bool {
        contains { message in
            message.role == "user" &&
                message.content.contains { $0.text == text }
        }
    }
}

extension OpenClawChatViewModel {
    fileprivate var addSnapshot: ChatComposerAddCapabilities {
        self.composerAddCapabilities(entry: self.currentSessionEntry())
    }

    fileprivate var createIssueEnabled: Bool? {
        let add = self.addSnapshot
        guard let connector = add.catalog.connectors.first(where: { $0.name == "github" }),
              let tool = connector.tools.first(where: { $0.name == "create_issue" })
        else { return nil }
        return add.switches.toolEnabled(tool, server: connector.name)
    }

    fileprivate func waitForPendingSessionSettings(
        in sessionKey: String,
        canonicalSessionKey: String? = nil,
        agentID: String? = nil,
        sessionRoutingContract: String? = nil) async
    {
        let target = self.sessionSettingsPatchTarget(
            in: sessionKey,
            canonicalSessionKey: canonicalSessionKey,
            agentID: agentID,
            sessionRoutingContract: sessionRoutingContract)
        await self.waitForPendingSessionSettings(for: target)
    }
}

private func historyPayload(
    sessionKey: String = "main",
    sessionId: String? = "sess-main",
    messages: [AnyCodable] = [],
    supportsActiveRunState: Bool = true,
    hasActiveRun: Bool? = nil,
    activeRunIds: [String]? = nil,
    inFlightRun: OpenClawChatInFlightRun? = nil,
    canonicalKey: String? = nil,
    agentId: String? = nil,
    deltaCursor: String? = nil) -> OpenClawChatHistoryPayload
{
    OpenClawChatHistoryPayload(
        sessionKey: sessionKey,
        sessionId: sessionId,
        messages: messages,
        thinkingLevel: "off",
        sessionInfo: supportsActiveRunState
            ? OpenClawChatSessionInfo(
                hasActiveRun: hasActiveRun ?? (inFlightRun != nil),
                activeRunIds: activeRunIds ?? inFlightRun.map { [$0.runId] },
                key: canonicalKey,
                agentId: agentId)
            : nil,
        inFlightRun: inFlightRun,
        deltaCursor: deltaCursor)
}

private func mainAndOtherHistory() -> [OpenClawChatHistoryPayload] {
    [historyPayload(), historyPayload(sessionKey: "other", sessionId: "sess-other")]
}

private func sessionMessageEvent(
    sessionKey: String = "agent:main:main",
    agentId: String? = nil,
    role: String,
    text: String,
    timestamp: Double,
    idempotencyKey: String? = nil,
    messageId: String,
    messageSeq: Int) -> OpenClawChatTransportEvent
{
    .sessionMessage(OpenClawSessionMessageEventPayload(
        sessionKey: sessionKey,
        agentId: agentId,
        message: cacheMessage(role: role, text: text, timestamp: timestamp, idempotencyKey: idempotencyKey),
        messageId: messageId,
        messageSeq: messageSeq))
}

private func deltaChatEvent(
    runId: String,
    sessionKey: String,
    agentId: String? = nil,
    message: AnyCodable) -> OpenClawChatTransportEvent
{
    .chat(OpenClawChatEventPayload(
        runId: runId,
        sessionKey: sessionKey,
        agentId: agentId,
        state: "delta",
        message: message,
        errorMessage: nil))
}

private func finalChatEvent(
    runId: String?,
    sessionKey: String = "main",
    message: AnyCodable? = nil) -> OpenClawChatTransportEvent
{
    .chat(OpenClawChatEventPayload(
        runId: runId,
        sessionKey: sessionKey,
        state: "final",
        message: message,
        errorMessage: nil))
}

private func progressCard(
    sessionKey: String = "agent:main:main",
    revision: Int,
    markdown: String? = nil,
    steps: [ProgressCardStep]? = nil) -> ProgressCard
{
    ProgressCard(
        sessionkey: sessionKey,
        revision: revision,
        updatedat: revision * 1000,
        markdown: markdown,
        steps: steps)
}

private func progressCardAccessDenied() -> GatewayResponseError {
    GatewayResponseError(
        method: "progressCard.get",
        code: "INVALID_REQUEST",
        message: "Session access denied",
        details: ["code": AnyCodable("SESSION_PARTICIPATION_REQUIRED")])
}

private func legacyPlanStep(_ step: String, status: String) -> AnyCodable {
    AnyCodable([
        "step": AnyCodable(step),
        "status": AnyCodable(status),
    ])
}

private func usageEvent(runId: String, outputTokens: Int, seq: Int) -> OpenClawAgentEventPayload {
    OpenClawAgentEventPayload(
        runId: runId,
        seq: seq,
        stream: "usage",
        ts: seq,
        data: ["outputTokens": AnyCodable(outputTokens)])
}

private func sessionEntry(
    key: String = "main",
    updatedAt: Double = 1,
    sessionId: String? = nil,
    displayName: String? = nil,
    label: String? = nil,
    pinned: Bool = false,
    pinnedAt: Double? = nil,
    archived: Bool = false,
    model: String? = nil,
    modelProvider: String? = nil,
    thinkingLevel: String? = nil,
    thinkingLevels: [OpenClawChatThinkingLevelOption]? = nil,
    thinkingOptions: [String]? = nil,
    thinkingDefault: String? = nil,
    verboseLevel: String? = nil,
    fastMode: OpenClawChatFastMode? = nil,
    effectiveFastMode: OpenClawChatFastMode? = nil,
    totalTokens: Int? = nil,
    totalTokensFresh: Bool? = nil,
    contextTokens: Int? = nil,
    permissionMode: OpenClawChatPermissionMode? = nil,
    toolOverrides: OpenClawChatSessionToolOverrides? = nil,
    hasActiveRun: Bool? = nil,
    activeRunIds: [String]? = nil) -> OpenClawChatSessionEntry
{
    OpenClawChatSessionEntry(
        key: key,
        displayName: displayName,
        updatedAt: updatedAt,
        sessionId: sessionId,
        thinkingLevel: thinkingLevel,
        verboseLevel: verboseLevel,
        totalTokens: totalTokens,
        totalTokensFresh: totalTokensFresh,
        modelProvider: modelProvider,
        model: model,
        contextTokens: contextTokens,
        thinkingLevels: thinkingLevels,
        thinkingOptions: thinkingOptions,
        thinkingDefault: thinkingDefault,
        label: label,
        pinned: pinned ? true : nil,
        pinnedAt: pinnedAt ?? (pinned ? updatedAt : nil),
        archived: archived ? true : nil,
        archivedAt: archived ? updatedAt : nil,
        hasActiveRun: hasActiveRun,
        activeRunIds: activeRunIds,
        fastMode: fastMode,
        effectiveFastMode: effectiveFastMode,
        permissionMode: permissionMode,
        toolOverrides: toolOverrides)
}

private func sessionsResponse(
    _ sessions: [OpenClawChatSessionEntry],
    ts: Double? = nil,
    defaults: OpenClawChatSessionsDefaults? = nil) -> OpenClawChatSessionsListResponse
{
    OpenClawChatSessionsListResponse(
        ts: ts,
        path: nil,
        count: sessions.count,
        defaults: defaults,
        sessions: sessions)
}

private func composerSessions(
    sessionId: String?,
    permissionMode: OpenClawChatPermissionMode? = nil,
    toolOverrides: OpenClawChatSessionToolOverrides? = nil) -> [OpenClawChatSessionsListResponse]
{
    [sessionsResponse([sessionEntry(
        sessionId: sessionId,
        permissionMode: permissionMode,
        toolOverrides: toolOverrides)])]
}

private func permissionPatchCatalog() -> OpenClawChatComposerCapabilityCatalog {
    OpenClawChatComposerCapabilityCatalog(
        sessionSettingsAvailable: true,
        permissionMutationAvailable: true,
        sessionSettingsCASAvailable: true)
}

private func thinkingOption(_ id: String, label: String? = nil) -> OpenClawChatThinkingLevelOption {
    OpenClawChatThinkingLevelOption(id: id, label: label ?? id)
}

private func modelChoice(
    id: String,
    name: String,
    provider: String = "anthropic",
    available: Bool? = nil,
    unavailableReason: String? = nil,
    unavailableUntil: Int? = nil,
    reasoning: Bool? = nil,
    supportsFastMode: Bool? = nil,
    thinkingLevels: [OpenClawChatThinkingLevelOption]? = nil) -> OpenClawChatModelChoice
{
    OpenClawChatModelChoice(
        modelID: id,
        name: name,
        provider: provider,
        available: available,
        unavailableReason: unavailableReason,
        unavailableUntil: unavailableUntil,
        contextWindow: nil,
        reasoning: reasoning,
        supportsFastMode: supportsFastMode,
        thinkingLevels: thinkingLevels)
}

private func opusChoice(available: Bool, unavailableReason: String? = nil) -> OpenClawChatModelChoice {
    modelChoice(
        id: "claude-opus-4-6",
        name: "Claude Opus 4.6",
        available: available,
        unavailableReason: unavailableReason)
}

private func sessionsResponse(selecting choice: OpenClawChatModelChoice) -> OpenClawChatSessionsListResponse {
    sessionsResponse(sessionEntry(model: choice.modelID, modelProvider: choice.provider))
}

private func reasoningModelChoices() -> [OpenClawChatModelChoice] {
    [
        modelChoice(id: "model-a", name: "A", provider: "openai", reasoning: true),
        modelChoice(id: "model-b", name: "B", provider: "openai", reasoning: true),
    ]
}

private func reasoningModelSessions(levels: [OpenClawChatThinkingLevelOption]) -> OpenClawChatSessionsListResponse {
    sessionsResponse(sessionEntry(
        model: "model-a",
        modelProvider: "openai",
        thinkingLevel: "off",
        thinkingLevels: levels))
}

private func openAIModelPatchResult(
    _ model: String,
    thinking: String?,
    levels: [OpenClawChatThinkingLevelOption]? = nil) -> OpenClawChatModelPatchResult
{
    OpenClawChatModelPatchResult(
        modelProvider: "openai",
        model: model,
        thinkingLevel: thinking,
        thinkingLevels: levels)
}

private func sessionsResponse(
    _ session: OpenClawChatSessionEntry,
    ts: Double? = 1,
    defaults: OpenClawChatSessionsDefaults? = nil) -> OpenClawChatSessionsListResponse
{
    sessionsResponse([session], ts: ts, defaults: defaults)
}

private func historyPayloadWithoutRunState(
    sessionKey: String = "main",
    sessionId: String? = "sess-main",
    messages: [AnyCodable] = [],
    thinkingLevel: String = "off") -> OpenClawChatHistoryPayload
{
    OpenClawChatHistoryPayload(
        sessionKey: sessionKey,
        sessionId: sessionId,
        messages: messages,
        thinkingLevel: thinkingLevel)
}

private func commandChoice(
    name: String,
    aliases: [String],
    description: String = "",
    source: OpenClawChatCommandChoice.Source = .command,
    acceptsArgs: Bool = false) -> OpenClawChatCommandChoice
{
    OpenClawChatCommandChoice(
        id: "\(source.rawValue):\(name)",
        name: name,
        textAliases: aliases,
        description: description,
        source: source,
        acceptsArgs: acceptsArgs)
}

private struct ToolActivityEvent: Equatable {
    var id: String
    var name: String
    var isActive: Bool
    var sessionKey: String
}

@MainActor
private final class ToolActivityRecorder {
    private(set) var events: [ToolActivityEvent] = [] {
        didSet { self.waiters.resumeSatisfied() }
    }

    private var waiters = StateWaiters()

    func waitForEventCount(_ count: Int) async {
        guard self.events.count < count else { return }
        await withCheckedContinuation { continuation in
            self.waiters.append(continuation) { self.events.count >= count }
        }
    }

    func record(id: String, name: String, isActive: Bool, sessionKey: String) {
        self.events.append(ToolActivityEvent(
            id: id,
            name: name,
            isActive: isActive,
            sessionKey: sessionKey))
    }
}

@MainActor
private func makeViewModel(
    sessionKey: String = "main",
    activeAgentId: String? = nil,
    historyResponses: [OpenClawChatHistoryPayload] = [historyPayload()],
    sessionRoutingContract: String? = nil,
    sessionsResponses: [OpenClawChatSessionsListResponse] = [],
    modelResponses: [[OpenClawChatModelChoice]] = [],
    modelAvailabilityIsSessionScoped: Bool = false,
    modelCatalogHook: (@Sendable (Int) async throws -> OpenClawChatModelCatalogSnapshot?)? = nil,
    modelPatchResults: [OpenClawChatModelPatchResult?] = [],
    thinkingPatchResults: [OpenClawChatModelPatchResult?] = [],
    commandResponses: [[OpenClawChatCommandChoice]] = [],
    requestHistoryHook: (@Sendable (String) async throws -> Void)? = nil,
    fetchProgressCardHook: (@Sendable (String, String?) async throws -> ProgressCard?)? = nil,
    progressCardStoreAvailable: Bool? = nil,
    advertisedMethodHook: (@Sendable (String) async -> Bool?)? = nil,
    historyResponseHook: (@Sendable (String, Int, [String]) async throws -> OpenClawChatHistoryPayload?)? = nil,
    setActiveSessionHook: (@Sendable (String) async throws -> Void)? = nil,
    createSessionHook: (@Sendable (String, String?) async throws -> Void)? = nil,
    resetSessionHook: (@Sendable (String) async throws -> Void)? = nil,
    compactSessionHook: (@Sendable (String) async throws -> Void)? = nil,
    setSessionModelHook: (@Sendable (String?) async throws -> Void)? = nil,
    setSessionThinkingHook: (@Sendable (String) async throws -> Void)? = nil,
    sessionSettingsPatchHook: (
        @Sendable (OpenClawChatSessionSettingsPatch) async throws -> OpenClawChatModelPatchResult?)? = nil,
    composerCapabilityCatalog: OpenClawChatComposerCapabilityCatalog? = nil,
    composerCapabilityCatalogHook: (
        @Sendable (String, String?) async -> OpenClawChatComposerCapabilityCatalog)? = nil,
    renameSessionHook: (@Sendable (String, String) async throws -> Void)? = nil,
    setSessionPinnedHook: (@Sendable (String, Bool) async throws -> Void)? = nil,
    setSessionArchivedHook: (@Sendable (String, Bool) async throws -> Void)? = nil,
    listSessionsHook: (
        @Sendable (TestSessionListQuery) async throws -> OpenClawChatSessionsListResponse?)? = nil,
    sendMessageHook: (@Sendable (String) async throws -> OpenClawChatSendResponse)? = nil,
    sendMessageStatus: String = "ok",
    waitForRunCompletionHook: (@Sendable (String, Int) async -> OpenClawChatRunObservation)? = nil,
    acquireSessionSettingsRouteLeaseHook: (@Sendable () async -> Void)? = nil,
    swarmEnabledHook: (@Sendable (String) async throws -> Bool)? = nil,
    listChildSessionsHook: (@Sendable (String) async throws -> OpenClawChatChildSessionsResult)? = nil,
    listQuestionsHook: (@Sendable () async throws -> [QuestionRecord])? = nil,
    healthResponses: [Bool] = [true],
    initialThinkingLevel: String? = nil,
    initialVerboseLevel: String? = nil,
    modelPickerStore: ChatModelPickerStore? = nil,
    onSessionChanged: (@MainActor (String) -> Void)? = nil,
    onThinkingLevelChanged: (@MainActor @Sendable (String) -> Void)? = nil,
    onToolActivity: (@MainActor @Sendable (
        _ id: String,
        _ name: String,
        _ isActive: Bool,
        _ sessionKey: String) -> Void)? = nil,
    onThinkingPreferenceChanged: (@MainActor @Sendable (String?) -> Void)? = nil,
    onVerboseLevelChanged: (@MainActor @Sendable (String) -> Void)? = nil,
    onVerbosePreferenceChanged: (@MainActor @Sendable (String?) -> Void)? = nil) async
    -> (TestChatTransport, OpenClawChatViewModel)
{
    // Default to a throwaway suite so model selections in unrelated tests never
    // write favorites/recents into the test host's standard UserDefaults.
    let pickerStore = modelPickerStore
        ??
        ChatModelPickerStore(defaults: UserDefaults(suiteName: "ChatViewModelTests.\(UUID().uuidString)") ??
            .standard)
    let transport = TestChatTransport(
        historyResponses: historyResponses,
        sessionsResponses: sessionsResponses,
        modelResponses: modelResponses,
        modelAvailabilityIsSessionScoped: modelAvailabilityIsSessionScoped,
        modelCatalogHook: modelCatalogHook,
        modelPatchResults: modelPatchResults,
        thinkingPatchResults: thinkingPatchResults,
        commandResponses: commandResponses,
        requestHistoryHook: requestHistoryHook,
        fetchProgressCardHook: fetchProgressCardHook,
        advertisedMethodHook: advertisedMethodHook ?? progressCardStoreAvailable
            .map { available in { @Sendable method in method == "progressCard.get" ? available : nil } },
        historyResponseHook: historyResponseHook,
        setActiveSessionHook: setActiveSessionHook,
        createSessionHook: createSessionHook,
        resetSessionHook: resetSessionHook,
        compactSessionHook: compactSessionHook,
        setSessionModelHook: setSessionModelHook,
        setSessionThinkingHook: setSessionThinkingHook,
        sessionSettingsPatchHook: sessionSettingsPatchHook,
        composerCapabilityCatalog: composerCapabilityCatalog,
        composerCapabilityCatalogHook: composerCapabilityCatalogHook,
        renameSessionHook: renameSessionHook,
        setSessionPinnedHook: setSessionPinnedHook,
        setSessionArchivedHook: setSessionArchivedHook,
        listSessionsHook: listSessionsHook,
        sendMessageHook: sendMessageHook,
        sendMessageStatus: sendMessageStatus,
        waitForRunCompletionHook: waitForRunCompletionHook,
        acquireSessionSettingsRouteLeaseHook: acquireSessionSettingsRouteLeaseHook,
        swarmEnabledHook: swarmEnabledHook,
        listChildSessionsHook: listChildSessionsHook,
        listQuestionsHook: listQuestionsHook,
        healthResponses: healthResponses)
    let vm = OpenClawChatViewModel(
        sessionKey: sessionKey,
        transport: transport,
        activeAgentId: activeAgentId,
        sessionRoutingContract: sessionRoutingContract,
        modelPickerStore: pickerStore,
        initialThinkingLevel: initialThinkingLevel,
        initialVerboseLevel: initialVerboseLevel,
        onSessionChanged: onSessionChanged,
        onThinkingLevelChanged: onThinkingLevelChanged,
        onToolActivity: onToolActivity,
        onThinkingPreferenceChanged: onThinkingPreferenceChanged,
        onVerboseLevelChanged: onVerboseLevelChanged,
        onVerbosePreferenceChanged: onVerbosePreferenceChanged)
    return (transport, vm)
}

@MainActor
private func bootstrapped(
    _ fixture: (TestChatTransport, OpenClawChatViewModel),
    sessionId: String? = nil) async throws -> (TestChatTransport, OpenClawChatViewModel)
{
    try await loadAndWaitBootstrap(vm: fixture.1, sessionId: sessionId)
    return fixture
}

@MainActor
private func loadAndWaitBootstrap(
    vm: OpenClawChatViewModel,
    sessionId: String? = nil) async throws
{
    vm.load()
    let bootstrap = try #require(vm.bootstrapTask)
    await bootstrap.value
    #expect(!vm.isLoading)
    #expect(vm.healthOK)
    if let sessionId { #expect(vm.sessionId == sessionId) }
}

@discardableResult
private func sendUserMessage(_ vm: OpenClawChatViewModel, text: String = "hi") async -> Task<Void, Never>? {
    await MainActor.run {
        vm.input = text
        return vm.send()
    }
}

private func waitForLastSentRunId(_ transport: TestChatTransport) async throws -> String {
    try await waitForSentRunId(after: 0, transport)
}

private func waitForSentRunId(after sentRunCount: Int, _ transport: TestChatTransport) async throws -> String {
    await transport.waitForState { $0.sentRunIds.count > sentRunCount }
    return try #require(await transport.calls.sentRunIds.last)
}

@discardableResult
private func sendMessageAndEmitFinal(
    transport: TestChatTransport,
    vm: OpenClawChatViewModel,
    text: String,
    sessionKey: String = "main") async throws -> String
{
    let sentRunCount = await transport.calls.sentRunIds.count
    let send = try #require(await sendUserMessage(vm, text: text))
    await send.value
    let sentRunIds = await transport.calls.sentRunIds
    try #require(sentRunIds.count > sentRunCount)
    let runId = try #require(sentRunIds.last)
    await MainActor.run {
        #expect(vm.pendingRunCount == 1 || (!vm.isSending && vm.pendingRunCount == 0))
    }

    transport.emit(
        finalChatEvent(runId: runId, sessionKey: sessionKey))
    return runId
}

private func emitAssistantText(
    transport: TestChatTransport,
    runId: String,
    text: String,
    seq: Int = 1)
{
    transport.emit(
        .agent(
            OpenClawAgentEventPayload(
                runId: runId,
                seq: seq,
                stream: "assistant",
                ts: Int(Date().timeIntervalSince1970 * 1000),
                data: ["text": AnyCodable(text)])))
}

private func emitToolStart(
    transport: TestChatTransport,
    runId: String,
    seq: Int = 2)
{
    transport.emit(
        .agent(
            OpenClawAgentEventPayload(
                runId: runId,
                seq: seq,
                stream: "tool",
                ts: Int(Date().timeIntervalSince1970 * 1000),
                data: [
                    "phase": AnyCodable("start"),
                    "name": AnyCodable("demo"),
                    "toolCallId": AnyCodable("t1"),
                    "args": AnyCodable(["x": 1]),
                ])))
}

private func emitAgentLifecycleEnd(
    transport: TestChatTransport,
    runId: String,
    seq: Int = 3)
{
    transport.emit(
        .agent(
            OpenClawAgentEventPayload(
                runId: runId,
                seq: seq,
                stream: "lifecycle",
                ts: Int(Date().timeIntervalSince1970 * 1000),
                data: ["phase": AnyCodable("end")])))
}

private func legacyPlanEvent(
    runId: String = "sess-main",
    steps: [AnyCodable],
    explanation: String? = nil,
    seq: Int = 1,
    timestamp: Int? = 1000) -> OpenClawChatTransportEvent
{
    var data: [String: AnyCodable] = [
        "phase": AnyCodable("update"),
        "steps": AnyCodable(steps),
    ]
    if let explanation {
        data["explanation"] = AnyCodable(explanation)
    }
    return .agent(OpenClawAgentEventPayload(
        runId: runId,
        seq: seq,
        stream: "plan",
        ts: timestamp,
        data: data))
}

private func emitExternalFinal(
    transport: TestChatTransport,
    runId: String = "other-run",
    sessionKey: String = "main")
{
    transport.emit(
        finalChatEvent(runId: runId, sessionKey: sessionKey))
}

@MainActor
private final class CallbackBox {
    var values: [String] = []
}

@MainActor
private final class OptionalCallbackBox {
    var values: [String?] = []
}

private actor AsyncGate {
    private var continuation: CheckedContinuation<Void, Never>?
    private var isOpen = false

    func wait() async {
        guard !self.isOpen else { return }
        await withCheckedContinuation { continuation in
            self.continuation = continuation
        }
    }

    func open() {
        self.isOpen = true
        self.continuation?.resume()
        self.continuation = nil
    }
}

/// Deadline-free waits over recorded test state: each waiter resumes on the first change that satisfies it.
private struct StateWaiters {
    private typealias Waiter = (isSatisfied: () -> Bool, continuation: CheckedContinuation<Void, Never>)
    private var waiters: [Waiter] = []

    mutating func append(_ continuation: CheckedContinuation<Void, Never>, until isSatisfied: @escaping () -> Bool) {
        self.waiters.append((isSatisfied, continuation))
    }

    mutating func resumeSatisfied() {
        var pending: [Waiter] = []
        for waiter in self.waiters {
            if waiter.isSatisfied() {
                waiter.continuation.resume()
            } else {
                pending.append(waiter)
            }
        }
        self.waiters = pending
    }
}

private actor AsyncCounter {
    private var value: Int {
        didSet { self.waiters.resumeSatisfied() }
    }

    private var waiters = StateWaiters()

    init(_ initialValue: Int = 0) {
        self.value = initialValue
    }

    func increment() -> Int {
        self.value += 1
        return self.value
    }

    func current() -> Int {
        self.value
    }

    func wait(until isSatisfied: @escaping @Sendable (Int) -> Bool) async {
        guard !isSatisfied(self.value) else { return }
        await withCheckedContinuation { continuation in
            self.waiters.append(continuation) { isSatisfied(self.value) }
        }
    }
}

private actor AsyncStringRecorder {
    private var values: [String] = [] {
        didSet { self.waiters.resumeSatisfied() }
    }

    private var waiters = StateWaiters()

    func append(_ value: String) {
        self.values.append(value)
    }

    func current() -> [String] {
        self.values
    }

    func wait(until isSatisfied: @escaping @Sendable ([String]) -> Bool) async {
        guard !isSatisfied(self.values) else { return }
        await withCheckedContinuation { continuation in
            self.waiters.append(continuation) { isSatisfied(self.values) }
        }
    }
}

private actor SessionSubscribeGate {
    private var waiters: [CheckedContinuation<Void, Never>] = []
    private var blockedObservers: [CheckedContinuation<Void, Never>] = []

    func wait() async {
        await withCheckedContinuation { continuation in
            self.waiters.append(continuation)
            let observers = self.blockedObservers
            self.blockedObservers = []
            for observer in observers {
                observer.resume()
            }
        }
    }

    func waitUntilBlocked() async {
        guard self.waiters.isEmpty else { return }
        await withCheckedContinuation { continuation in
            self.blockedObservers.append(continuation)
        }
    }

    func release() {
        let waiters = self.waiters
        self.waiters = []
        for waiter in waiters {
            waiter.resume()
        }
    }
}

@MainActor
private final class WeakReference<Value: AnyObject> {
    weak var value: Value?

    init(_ value: Value) {
        self.value = value
    }
}

@MainActor
private func weakReference<Value: AnyObject>(to value: Value?) throws -> WeakReference<Value> {
    let value = try #require(value)
    return WeakReference(value)
}

struct TestSessionListQuery: Equatable, Sendable {
    var limit: Int?
    var search: String?
    var archived: Bool
}

private struct ChatTransportRecords: Sendable {
    var historyCallCount: Int = 0
    var sessionsCallCount: Int = 0
    var modelsCallCount: Int = 0
    var modelAgentIDs: [String?] = []
    var commandsCallCount: Int = 0
    var healthCallCount: Int = 0
    var activeSessionKeys: [String] = []
    var createdSessionKeys: [String] = []
    var createdParentSessionKeys: [String?] = []
    var resetSessionKeys: [String] = []
    var compactSessionKeys: [String] = []
    var sentSessionKeys: [String] = []
    var sentAgentIDs: [String?] = []
    var sentRoutingContracts: [String?] = []
    var sentSettingsExpectations: [OpenClawChatSessionSettingsExpectation?] = []
    var sentMessages: [String] = []
    var sentRunIds: [String] = []
    var commandSessionKeys: [String] = []
    var sentThinkingLevels: [String] = []
    var abortedRunIds: [String] = []
    var historyInputRunIDs: [[String]] = []
    var waitCompletionRunIds: [String] = []
    var patchedModels: [String?] = []
    var patchedModelTargets: [(sessionKey: String, agentID: String?)] = []
    var patchedThinkingLevels: [String] = []
    var sessionSettingsPatches: [OpenClawChatSessionSettingsPatch] = []
    var sessionSettingsTargets: [(sessionKey: String, agentID: String?)] = []
    var listSessionsQueries: [TestSessionListQuery] = []
    var renamedLabelsByKey: [(key: String, label: String)] = []
    var pinnedChanges: [(key: String, pinned: Bool)] = []
    var archivedChanges: [(key: String, expectedSessionID: String?, archived: Bool)] = []
    var sessionSettingsRouteGeneration: UInt64 = 0
    var capturedSessionSettingsRouteGenerations: [UInt64] = []
}

private actor TestChatTransportState {
    private(set) var records = ChatTransportRecords() {
        didSet { self.waiters.resumeSatisfied() }
    }

    private var waiters = StateWaiters()

    /// Resumes once the recorded transport state satisfies `isSatisfied`, without a wall-clock deadline.
    func wait(until isSatisfied: @escaping @Sendable (ChatTransportRecords) -> Bool) async {
        guard !isSatisfied(self.records) else { return }
        await withCheckedContinuation { continuation in
            self.waiters.append(continuation) { isSatisfied(self.records) }
        }
    }

    func record(_ update: @Sendable (inout ChatTransportRecords) -> Void) {
        update(&self.records)
    }
}

final class TestChatTransport: @unchecked Sendable, OpenClawChatTransport {
    private let state = TestChatTransportState()
    private let historyResponses: [OpenClawChatHistoryPayload]
    private let sessionsResponses: [OpenClawChatSessionsListResponse]
    private let modelResponses: [[OpenClawChatModelChoice]]
    private let modelAvailabilityIsSessionScoped: Bool
    private let modelCatalogHook: (@Sendable (Int) async throws -> OpenClawChatModelCatalogSnapshot?)?
    private let modelPatchResults: [OpenClawChatModelPatchResult?]
    private let thinkingPatchResults: [OpenClawChatModelPatchResult?]
    private let commandResponses: [[OpenClawChatCommandChoice]]
    private let requestHistoryHook: (@Sendable (String) async throws -> Void)?
    let liveConnection: Mutex<Bool?>
    private let historyCursorHook: (@Sendable (String, String?) async throws -> OpenClawChatHistoryPayload)?
    private let fetchProgressCardHook: (@Sendable (String, String?) async throws -> ProgressCard?)?
    private let advertisedMethodHook: (@Sendable (String) async -> Bool?)?
    private let historyResponseHook:
        (@Sendable (String, Int, [String]) async throws -> OpenClawChatHistoryPayload?)?
    private let setActiveSessionHook: (@Sendable (String) async throws -> Void)?
    private let createSessionHook: (@Sendable (String, String?) async throws -> Void)?
    private let resetSessionHook: (@Sendable (String) async throws -> Void)?
    private let compactSessionHook: (@Sendable (String) async throws -> Void)?
    private let setSessionModelHook: (@Sendable (String?) async throws -> Void)?
    private let setSessionThinkingHook: (@Sendable (String) async throws -> Void)?
    private let sessionSettingsPatchHook:
        (@Sendable (OpenClawChatSessionSettingsPatch) async throws -> OpenClawChatModelPatchResult?)?
    private let composerCapabilityCatalog: OpenClawChatComposerCapabilityCatalog?
    private let composerCapabilityCatalogHook:
        (@Sendable (String, String?) async -> OpenClawChatComposerCapabilityCatalog)?
    private let renameSessionHook: (@Sendable (String, String) async throws -> Void)?
    private let setSessionPinnedHook: (@Sendable (String, Bool) async throws -> Void)?
    private let setSessionArchivedHook: (@Sendable (String, Bool) async throws -> Void)?
    private let listSessionsHook:
        (@Sendable (TestSessionListQuery) async throws -> OpenClawChatSessionsListResponse?)?
    private let sendMessageHook: (@Sendable (String) async throws -> OpenClawChatSendResponse)?
    private let sendMessageStatus: String
    private let waitForRunCompletionHook:
        (@Sendable (String, Int) async -> OpenClawChatRunObservation)?
    private let acquireSessionSettingsRouteLeaseHook: (@Sendable () async -> Void)?
    private let swarmEnabledHook: (@Sendable (String) async throws -> Bool)?
    private let listChildSessionsHook: (@Sendable (String) async throws -> OpenClawChatChildSessionsResult)?
    private let listQuestionsHook: (@Sendable () async throws -> [QuestionRecord])?
    private let getQuestionHook: (@Sendable (String) async throws -> QuestionRecord)?
    private let resolveQuestionHook: (@Sendable (String, [String: [String]], [String]?) async throws
        -> QuestionAnswers)?
    private let cancelQuestionHook: (@Sendable (String) async throws -> Void)?
    private let healthResponses: [Bool]

    private let stream: AsyncStream<OpenClawChatTransportEvent>
    private let continuation: AsyncStream<OpenClawChatTransportEvent>.Continuation

    init(
        historyResponses: [OpenClawChatHistoryPayload],
        sessionsResponses: [OpenClawChatSessionsListResponse] = [],
        modelResponses: [[OpenClawChatModelChoice]] = [],
        modelAvailabilityIsSessionScoped: Bool = false,
        modelCatalogHook: (@Sendable (Int) async throws -> OpenClawChatModelCatalogSnapshot?)? = nil,
        modelPatchResults: [OpenClawChatModelPatchResult?] = [],
        thinkingPatchResults: [OpenClawChatModelPatchResult?] = [],
        commandResponses: [[OpenClawChatCommandChoice]] = [],
        requestHistoryHook: (@Sendable (String) async throws -> Void)? = nil,
        liveConnection: Bool? = nil,
        historyCursorHook: (@Sendable (String, String?) async throws -> OpenClawChatHistoryPayload)? = nil,
        fetchProgressCardHook: (@Sendable (String, String?) async throws -> ProgressCard?)? = nil,
        advertisedMethodHook: (@Sendable (String) async -> Bool?)? = nil,
        historyResponseHook: (@Sendable (String, Int, [String]) async throws -> OpenClawChatHistoryPayload?)? = nil,
        setActiveSessionHook: (@Sendable (String) async throws -> Void)? = nil,
        createSessionHook: (@Sendable (String, String?) async throws -> Void)? = nil,
        resetSessionHook: (@Sendable (String) async throws -> Void)? = nil,
        compactSessionHook: (@Sendable (String) async throws -> Void)? = nil,
        setSessionModelHook: (@Sendable (String?) async throws -> Void)? = nil,
        setSessionThinkingHook: (@Sendable (String) async throws -> Void)? = nil,
        sessionSettingsPatchHook: (
            @Sendable (OpenClawChatSessionSettingsPatch) async throws -> OpenClawChatModelPatchResult?)? = nil,
        composerCapabilityCatalog: OpenClawChatComposerCapabilityCatalog? = nil,
        composerCapabilityCatalogHook: (
            @Sendable (String, String?) async -> OpenClawChatComposerCapabilityCatalog)? = nil,
        renameSessionHook: (@Sendable (String, String) async throws -> Void)? = nil,
        setSessionPinnedHook: (@Sendable (String, Bool) async throws -> Void)? = nil,
        setSessionArchivedHook: (@Sendable (String, Bool) async throws -> Void)? = nil,
        listSessionsHook: (
            @Sendable (TestSessionListQuery) async throws -> OpenClawChatSessionsListResponse?)? = nil,
        sendMessageHook: (@Sendable (String) async throws -> OpenClawChatSendResponse)? = nil,
        sendMessageStatus: String = "ok",
        waitForRunCompletionHook: (@Sendable (String, Int) async -> OpenClawChatRunObservation)? = nil,
        acquireSessionSettingsRouteLeaseHook: (@Sendable () async -> Void)? = nil,
        swarmEnabledHook: (@Sendable (String) async throws -> Bool)? = nil,
        listChildSessionsHook: (@Sendable (String) async throws -> OpenClawChatChildSessionsResult)? = nil,
        listQuestionsHook: (@Sendable () async throws -> [QuestionRecord])? = nil,
        getQuestionHook: (@Sendable (String) async throws -> QuestionRecord)? = nil,
        resolveQuestionHook: (@Sendable (String, [String: [String]], [String]?) async throws -> QuestionAnswers)? = nil,
        cancelQuestionHook: (@Sendable (String) async throws -> Void)? = nil,
        healthResponses: [Bool] = [true])
    {
        self.historyResponses = historyResponses
        self.historyCursorHook = historyCursorHook
        self.sessionsResponses = sessionsResponses
        self.modelResponses = modelResponses
        self.modelAvailabilityIsSessionScoped = modelAvailabilityIsSessionScoped
        self.modelCatalogHook = modelCatalogHook
        self.modelPatchResults = modelPatchResults
        self.thinkingPatchResults = thinkingPatchResults
        self.commandResponses = commandResponses
        self.requestHistoryHook = requestHistoryHook
        self.liveConnection = Mutex(liveConnection)
        self.fetchProgressCardHook = fetchProgressCardHook
        self.advertisedMethodHook = advertisedMethodHook
        self.historyResponseHook = historyResponseHook
        self.setActiveSessionHook = setActiveSessionHook
        self.createSessionHook = createSessionHook
        self.resetSessionHook = resetSessionHook
        self.compactSessionHook = compactSessionHook
        self.setSessionModelHook = setSessionModelHook
        self.setSessionThinkingHook = setSessionThinkingHook
        self.sessionSettingsPatchHook = sessionSettingsPatchHook
        self.composerCapabilityCatalog = composerCapabilityCatalog
        self.composerCapabilityCatalogHook = composerCapabilityCatalogHook
        self.renameSessionHook = renameSessionHook
        self.setSessionPinnedHook = setSessionPinnedHook
        self.setSessionArchivedHook = setSessionArchivedHook
        self.listSessionsHook = listSessionsHook
        self.sendMessageHook = sendMessageHook
        self.sendMessageStatus = sendMessageStatus
        self.waitForRunCompletionHook = waitForRunCompletionHook
        self.acquireSessionSettingsRouteLeaseHook = acquireSessionSettingsRouteLeaseHook
        self.swarmEnabledHook = swarmEnabledHook
        self.listChildSessionsHook = listChildSessionsHook
        self.listQuestionsHook = listQuestionsHook
        self.getQuestionHook = getQuestionHook
        self.resolveQuestionHook = resolveQuestionHook
        self.cancelQuestionHook = cancelQuestionHook
        self.healthResponses = healthResponses
        var cont: AsyncStream<OpenClawChatTransportEvent>.Continuation!
        self.stream = AsyncStream { c in
            cont = c
        }
        self.continuation = cont
    }

    func events() -> AsyncStream<OpenClawChatTransportEvent> {
        self.stream
    }

    /// Set to answer a resubscription with this history page.
    let subscriptionPage = Mutex<OpenClawChatHistoryPayload?>(nil)

    func subscriptionCanReturnHistory(sessionKey _: String) async -> Bool {
        self.subscriptionPage.withLock { $0 != nil }
    }

    func subscribeWithOpeningPage(sessionKey: String, cursor _: String?) async throws -> OpenClawChatOpeningPage? {
        try await self.setActiveSessionKey(sessionKey)
        guard let page = self.subscriptionPage.withLock({ $0 }) else { return nil }
        return { page }
    }

    func setActiveSessionKey(_ sessionKey: String) async throws {
        await self.state.record { $0.activeSessionKeys.append(sessionKey) }
        if let setActiveSessionHook {
            try await setActiveSessionHook(sessionKey)
        }
    }

    func createSession(
        key: String,
        label _: String?,
        parentSessionKey: String?,
        worktree _: Bool?) async throws -> OpenClawChatCreateSessionResponse
    {
        if let createSessionHook {
            try await createSessionHook(key, parentSessionKey)
        }
        await self.state.record { $0.createdSessionKeys.append(key) }
        await self.state.record { $0.createdParentSessionKeys.append(parentSessionKey) }
        return OpenClawChatCreateSessionResponse(ok: true, key: key, sessionId: "created-\(key)")
    }

    func hasLiveConnection() async -> Bool? {
        self.liveConnection.withLock { $0 }
    }

    func requestHistory(sessionKey: String, cursor: String?, inputRunIDs: [String]) async throws
        -> OpenClawChatHistoryPayload
    {
        await self.state.record { $0.historyInputRunIDs.append(inputRunIDs) }
        if let cursor { return try await self.requestHistory(sessionKey: sessionKey, cursor: cursor) }
        return try await self.requestHistory(sessionKey: sessionKey)
    }

    func requestHistory(sessionKey: String, cursor: String) async throws -> OpenClawChatHistoryPayload {
        if let historyCursorHook { return try await historyCursorHook(sessionKey, cursor) }
        return try await self.requestHistory(sessionKey: sessionKey)
    }

    func requestHistory(sessionKey: String) async throws -> OpenClawChatHistoryPayload {
        if let historyCursorHook { return try await historyCursorHook(sessionKey, nil) }
        let idx = await state.nextHistoryCallIndex()
        if let requestHistoryHook {
            try await requestHistoryHook(sessionKey)
        }
        if let historyResponseHook {
            let sentRunIds = await self.calls.sentRunIds
            if let response = try await historyResponseHook(sessionKey, idx, sentRunIds) {
                return response
            }
        }
        if idx < self.historyResponses.count {
            return self.historyResponses[idx]
        }
        return self.historyResponses.last ?? OpenClawChatHistoryPayload(
            sessionKey: sessionKey,
            sessionId: nil,
            messages: [],
            thinkingLevel: "off")
    }

    func fetchProgressCard(sessionKey: String, agentID: String?) async throws -> ProgressCard? {
        try await self.fetchProgressCardHook?(sessionKey, agentID)
    }

    func gatewayAdvertisesMethod(_ method: String) async -> Bool? {
        await self.advertisedMethodHook?(method)
    }

    var supportsComposerCapabilities: Bool {
        self.composerCapabilityCatalog != nil || self.composerCapabilityCatalogHook != nil
    }

    func loadComposerCapabilityCatalog(
        sessionKey: String,
        agentID: String?,
        isLocalDraft _: Bool) async -> OpenClawChatComposerCapabilityCatalog
    {
        if let composerCapabilityCatalogHook {
            return await composerCapabilityCatalogHook(sessionKey, agentID)
        }
        return self.composerCapabilityCatalog ?? OpenClawChatComposerCapabilityCatalog()
    }

    func sendMessage(
        sessionKey: String,
        agentID: String?,
        expectedSessionRoutingContract: String?,
        message: String,
        thinking: String,
        idempotencyKey: String,
        attachments: [OpenClawChatAttachmentPayload]) async throws -> OpenClawChatSendResponse
    {
        try await self.sendMessage(
            sessionKey: sessionKey,
            target: OpenClawChatSendTarget(
                agentID: agentID,
                expectedSessionRoutingContract: expectedSessionRoutingContract,
                expectedSessionSettings: nil),
            message: message,
            thinking: thinking,
            idempotencyKey: idempotencyKey,
            attachments: attachments)
    }

    func sendMessage(
        sessionKey: String,
        target: OpenClawChatSendTarget,
        message: String,
        thinking: String,
        idempotencyKey: String,
        attachments: [OpenClawChatAttachmentPayload]) async throws -> OpenClawChatSendResponse
    {
        await self.state.record { $0.sentAgentIDs.append(target.agentID) }
        await self.state.record { $0.sentRoutingContracts.append(target.expectedSessionRoutingContract) }
        await self.state.record { $0.sentSettingsExpectations.append(target.expectedSessionSettings) }
        return try await self.sendMessage(
            sessionKey: sessionKey,
            message: message,
            thinking: thinking,
            idempotencyKey: idempotencyKey,
            attachments: attachments)
    }

    func sendMessage(
        sessionKey: String,
        message: String,
        thinking: String,
        idempotencyKey: String,
        attachments _: [OpenClawChatAttachmentPayload]) async throws -> OpenClawChatSendResponse
    {
        await self.state.record { $0.sentSessionKeys.append(sessionKey) }
        await self.state.record { $0.sentMessages.append(message) }
        await self.state.record { $0.sentRunIds.append(idempotencyKey) }
        await self.state.record { $0.sentThinkingLevels.append(thinking) }
        if let sendMessageHook {
            return try await sendMessageHook(idempotencyKey)
        }
        return OpenClawChatSendResponse(runId: idempotencyKey, status: self.sendMessageStatus)
    }

    func abortRun(sessionKey _: String, runId: String) async throws {
        await self.state.record { $0.abortedRunIds.append(runId) }
    }

    func isSwarmEnabled(sessionKey: String) async throws -> Bool {
        try await self.swarmEnabledHook?(sessionKey) ?? false
    }

    func listChildSessions(parentKey: String) async throws -> OpenClawChatChildSessionsResult {
        try await self.listChildSessionsHook?(parentKey) ?? OpenClawChatChildSessionsResult(rows: [], isComplete: true)
    }

    func listSessions(
        limit: Int?,
        search: String?,
        archived: Bool) async throws -> OpenClawChatSessionsListResponse
    {
        let query = TestSessionListQuery(limit: limit, search: search, archived: archived)
        // Single actor hop: bootstrap assertions in older tests race the
        // post-health sync, so this fake must not add suspension points.
        let idx = await state.recordSessionsCall(query)
        if let listSessionsHook, let response = try await listSessionsHook(query) {
            return response
        }
        if idx < self.sessionsResponses.count {
            return self.sessionsResponses[idx]
        }
        return self.sessionsResponses.last ?? OpenClawChatSessionsListResponse(
            ts: nil,
            path: nil,
            count: 0,
            defaults: nil,
            sessions: [])
    }

    func patchSession(
        key: String,
        expectedSessionID: String?,
        label: String??,
        category _: String??,
        color _: String?? = nil,
        pinned: Bool?,
        archived: Bool?,
        unread _: Bool?) async throws
    {
        if let label, let label {
            await self.state.renamedLabelsAppend(key: key, label: label)
            if let renameSessionHook {
                try await renameSessionHook(key, label)
            }
        }
        if let pinned {
            await self.state.pinnedChangesAppend(key: key, pinned: pinned)
            if let setSessionPinnedHook {
                try await setSessionPinnedHook(key, pinned)
            }
        }
        if let archived {
            await self.state.archivedChangesAppend(
                key: key,
                expectedSessionID: expectedSessionID,
                archived: archived)
            if let setSessionArchivedHook {
                try await setSessionArchivedHook(key, archived)
            }
        }
    }

    func listModels(agentID: String?) async throws -> [OpenClawChatModelChoice] {
        let idx = await state.recordModelsCall(agentID: agentID)
        if idx < self.modelResponses.count {
            return self.modelResponses[idx]
        }
        return self.modelResponses.last ?? []
    }

    func loadModelCatalog(
        sessionKey _: String,
        agentID: String?) async throws -> OpenClawChatModelCatalogSnapshot
    {
        let idx = await state.recordModelsCall(agentID: agentID)
        if let catalog = try await self.modelCatalogHook?(idx) {
            return catalog
        }
        let choices = if idx < self.modelResponses.count {
            self.modelResponses[idx]
        } else {
            self.modelResponses.last ?? []
        }
        return OpenClawChatModelCatalogSnapshot(
            choices: choices,
            availabilityIsSessionScoped: self.modelAvailabilityIsSessionScoped)
    }

    var supportsSlashCommandCatalog: Bool {
        !self.commandResponses.isEmpty
    }

    func listCommands(sessionKey: String) async throws -> [OpenClawChatCommandChoice] {
        await self.state.record { $0.commandSessionKeys.append(sessionKey) }
        let idx = await state.nextCommandsCallIndex()
        if idx < self.commandResponses.count {
            return self.commandResponses[idx]
        }
        return self.commandResponses.last ?? []
    }

    func setSessionModel(sessionKey: String, model: String?) async throws {
        _ = try await self.patchSessionModel(sessionKey: sessionKey, agentID: nil, model: model)
    }

    func acquireSessionSettingsRouteLease() async -> OpenClawChatSessionSettingsRouteLease? {
        if let acquireSessionSettingsRouteLeaseHook {
            await acquireSessionSettingsRouteLeaseHook()
        }
        let generation = await state.captureSessionSettingsRouteGeneration()
        let transport = self
        return OpenClawChatSessionSettingsRouteLease { sessionKey, agentID, patch in
            guard await transport.state.records.sessionSettingsRouteGeneration == generation else {
                throw OpenClawChatTransportSendError.notDispatched
            }
            return try await transport.patchSessionSettings(
                sessionKey: sessionKey,
                agentID: agentID,
                patch: patch)
        }
    }

    func patchSessionModel(
        sessionKey: String,
        agentID: String?,
        model: String?) async throws -> OpenClawChatModelPatchResult?
    {
        let index = await state.recordPatchedModel(
            sessionKey: sessionKey,
            agentID: agentID,
            model: model)
        if let setSessionModelHook {
            try await setSessionModelHook(model)
        }
        if index < self.modelPatchResults.count {
            return self.modelPatchResults[index]
        }
        if let last = modelPatchResults.last {
            return last
        }
        return nil
    }

    func resetSession(sessionKey: String) async throws {
        await self.state.record { $0.resetSessionKeys.append(sessionKey) }
        if let resetSessionHook {
            try await resetSessionHook(sessionKey)
        }
    }

    func compactSession(sessionKey: String) async throws {
        await self.state.record { $0.compactSessionKeys.append(sessionKey) }
        if let compactSessionHook {
            try await compactSessionHook(sessionKey)
        }
    }

    func setSessionThinking(sessionKey: String, thinkingLevel: String) async throws {
        _ = try await self.patchSessionThinking(sessionKey: sessionKey, thinkingLevel: thinkingLevel)
    }

    func patchSessionSettings(
        sessionKey: String,
        agentID: String?,
        patch: OpenClawChatSessionSettingsPatch) async throws -> OpenClawChatModelPatchResult?
    {
        await self.state.sessionSettingsPatchesAppend(
            patch,
            sessionKey: sessionKey,
            agentID: agentID)
        if let sessionSettingsPatchHook {
            return try await sessionSettingsPatchHook(patch)
        }
        var result: OpenClawChatModelPatchResult?
        if let model = patch.model {
            result = try await self.patchSessionModel(sessionKey: sessionKey, agentID: agentID, model: model)
        }
        if let thinkingLevelUpdate = patch.thinkingLevel {
            guard let thinkingLevel = thinkingLevelUpdate else {
                throw NSError(
                    domain: "TestChatTransport",
                    code: 0,
                    userInfo: [NSLocalizedDescriptionKey: "thinkingLevel cannot be cleared"])
            }
            let thinkingResult = try await patchSessionThinking(
                sessionKey: sessionKey,
                thinkingLevel: thinkingLevel)
            result = OpenClawChatModelPatchResult(
                key: thinkingResult?.key ?? result?.key ?? sessionKey,
                modelProvider: thinkingResult?.modelProvider ?? result?.modelProvider,
                model: thinkingResult?.model ?? result?.model,
                thinkingLevel: thinkingResult?.thinkingLevel ?? thinkingLevel,
                thinkingLevels: thinkingResult?.thinkingLevels ?? result?.thinkingLevels)
        }
        return result
    }

    private func patchSessionThinking(
        sessionKey: String,
        thinkingLevel: String) async throws -> OpenClawChatModelPatchResult?
    {
        let index = await state.recordPatchedThinkingLevel(thinkingLevel)
        if let setSessionThinkingHook {
            try await setSessionThinkingHook(thinkingLevel)
        }
        if index < self.thinkingPatchResults.count {
            return self.thinkingPatchResults[index]
        }
        if let last = thinkingPatchResults.last {
            return last
        }
        return OpenClawChatModelPatchResult(
            key: sessionKey,
            modelProvider: nil,
            model: nil,
            thinkingLevel: thinkingLevel)
    }

    func requestHealth(timeoutMs _: Int) async throws -> Bool {
        let idx = await state.nextHealthCallIndex()
        if idx < self.healthResponses.count {
            return self.healthResponses[idx]
        }
        return self.healthResponses.last ?? true
    }

    func listQuestions() async throws -> [QuestionRecord] {
        try await self.listQuestionsHook?() ?? []
    }

    func getQuestion(id: String) async throws -> QuestionRecord {
        guard let getQuestionHook else {
            throw NSError(
                domain: "TestChatTransport",
                code: 0,
                userInfo: [NSLocalizedDescriptionKey: "missing question.get fixture"])
        }
        return try await getQuestionHook(id)
    }

    func resolveQuestion(
        id: String,
        answers: [String: [String]],
        secretStoreAllowedHosts: [String]?) async throws -> QuestionAnswers
    {
        guard let resolveQuestionHook else { throw CancellationError() }
        return try await resolveQuestionHook(id, answers, secretStoreAllowedHosts)
    }

    func cancelQuestion(id: String) async throws {
        try await self.cancelQuestionHook?(id)
    }

    func waitForRunCompletion(
        runId: String,
        timeoutMs: Int) async -> OpenClawChatRunObservation
    {
        await self.state.record { $0.waitCompletionRunIds.append(runId) }
        return await self.waitForRunCompletionHook?(runId, timeoutMs) ?? .unavailable
    }

    func emit(_ evt: OpenClawChatTransportEvent) {
        self.continuation.yield(evt)
    }

    fileprivate func waitForState(_ isSatisfied: @escaping @Sendable (ChatTransportRecords) -> Bool) async {
        await self.state.wait(until: isSatisfied)
    }

    fileprivate var calls: ChatTransportRecords {
        get async { await self.state.records }
    }

    func sentMessages() async -> [String] {
        await self.calls.sentMessages
    }

    func replaceSessionSettingsRoute() async {
        await self.state.replaceSessionSettingsRoute()
    }
}

extension TestChatTransportState {
    fileprivate func captureSessionSettingsRouteGeneration() -> UInt64 {
        self.records.capturedSessionSettingsRouteGenerations.append(self.records.sessionSettingsRouteGeneration)
        return self.records.sessionSettingsRouteGeneration
    }

    fileprivate func replaceSessionSettingsRoute() {
        self.records.sessionSettingsRouteGeneration &+= 1
    }

    fileprivate func nextHistoryCallIndex() -> Int {
        defer { self.records.historyCallCount += 1 }
        return self.records.historyCallCount
    }

    private func nextSessionsCallIndex() -> Int {
        defer { self.records.sessionsCallCount += 1 }
        return self.records.sessionsCallCount
    }

    fileprivate func recordSessionsCall(_ query: TestSessionListQuery) -> Int {
        self.records.listSessionsQueries.append(query)
        return self.nextSessionsCallIndex()
    }

    fileprivate func recordModelsCall(agentID: String?) -> Int {
        self.records.modelAgentIDs.append(agentID)
        defer { self.records.modelsCallCount += 1 }
        return self.records.modelsCallCount
    }

    fileprivate func nextCommandsCallIndex() -> Int {
        defer { self.records.commandsCallCount += 1 }
        return self.records.commandsCallCount
    }

    fileprivate func nextHealthCallIndex() -> Int {
        defer { self.records.healthCallCount += 1 }
        return self.records.healthCallCount
    }

    fileprivate func recordPatchedModel(
        sessionKey: String,
        agentID: String?,
        model: String?) -> Int
    {
        let index = self.records.patchedModels.count
        self.records.patchedModels.append(model)
        self.records.patchedModelTargets.append((sessionKey: sessionKey, agentID: agentID))
        return index
    }

    fileprivate func recordPatchedThinkingLevel(_ v: String) -> Int {
        let index = self.records.patchedThinkingLevels.count
        self.records.patchedThinkingLevels.append(v)
        return index
    }

    fileprivate func sessionSettingsPatchesAppend(
        _ patch: OpenClawChatSessionSettingsPatch,
        sessionKey: String,
        agentID: String?)
    {
        self.records.sessionSettingsPatches.append(patch)
        self.records.sessionSettingsTargets.append((sessionKey: sessionKey, agentID: agentID))
    }

    fileprivate func renamedLabelsAppend(key: String, label: String) {
        self.records.renamedLabelsByKey.append((key: key, label: label))
    }

    fileprivate func pinnedChangesAppend(key: String, pinned: Bool) {
        self.records.pinnedChanges.append((key: key, pinned: pinned))
    }

    fileprivate func archivedChangesAppend(key: String, expectedSessionID: String?, archived: Bool) {
        self.records.archivedChanges.append((
            key: key,
            expectedSessionID: expectedSessionID,
            archived: archived))
    }
}

private actor QuestionListGate {
    private var continuation: CheckedContinuation<[QuestionRecord], Never>?
    private var waitingObservers: [CheckedContinuation<Void, Never>] = []

    func wait() async -> [QuestionRecord] {
        await withCheckedContinuation { continuation in
            self.continuation = continuation
            for observer in self.waitingObservers {
                observer.resume()
            }
            self.waitingObservers = []
        }
    }

    func waitUntilWaiting() async {
        guard self.continuation == nil else { return }
        await withCheckedContinuation { self.waitingObservers.append($0) }
    }

    func resume(with records: [QuestionRecord]) {
        self.continuation?.resume(returning: records)
        self.continuation = nil
    }
}

private actor QuestionListEventRace {
    private let firstGate = QuestionListGate()
    private var callCount = 0
    private let currentRecords: [QuestionRecord]

    init(currentRecords: [QuestionRecord]) {
        self.currentRecords = currentRecords
    }

    var calls: Int {
        self.callCount
    }

    func request() async -> [QuestionRecord] {
        self.callCount += 1
        if self.callCount == 1 {
            return await self.firstGate.wait()
        }
        return self.currentRecords
    }

    func waitUntilFirstWaiting() async {
        await self.firstGate.waitUntilWaiting()
    }

    func resumeFirst(with records: [QuestionRecord]) async {
        await self.firstGate.resume(with: records)
    }
}

private func chatQuestionRecord(
    id: String,
    status: QuestionStatus = .pending,
    expiresAtMs: Int = 4_000_000_000_000,
    sessionKey: String? = "main",
    answers: QuestionAnswers? = nil) -> QuestionRecord
{
    QuestionRecord(
        id: id,
        questions: [
            Question(
                questionid: "choice",
                header: "Choice",
                question: "Choose",
                options: [QuestionOption(label: "One"), QuestionOption(label: "Two")]),
        ],
        agentid: "main",
        sessionkey: sessionKey,
        createdatms: 1,
        expiresatms: expiresAtMs,
        status: status,
        answers: answers)
}

private actor SwarmCapabilityScript {
    enum Step: Sendable {
        case value(Bool)
        case failure
    }

    private var steps: [Step]

    init(_ steps: [Step]) {
        self.steps = steps
    }

    func next() throws -> Bool {
        guard !self.steps.isEmpty else { return false }
        switch self.steps.removeFirst() {
        case let .value(value):
            return value
        case .failure:
            throw CancellationError()
        }
    }
}

struct ChatViewModelTests {
    @Test func `legacy plan renders only when progress card store is unavailable`() async throws {
        let (_, vm) = try await bootstrapped(makeViewModel(
            historyResponses: [historyPayload(canonicalKey: "agent:main:main", agentId: "main")],
            progressCardStoreAvailable: false), sessionId: "sess-main")
        await waitForObservedState { vm.progressCardStoreAvailable == false }

        await MainActor.run {
            vm.handleTransportEvent(legacyPlanEvent(
                steps: [
                    legacyPlanStep("  Inspect state  ", status: "in_progress"),
                    AnyCodable("Write fix"),
                    legacyPlanStep("Verify", status: "completed"),
                    legacyPlanStep("Also active", status: "in_progress"),
                    legacyPlanStep("   ", status: "pending"),
                    legacyPlanStep("Invalid status", status: "blocked"),
                    AnyCodable(42),
                ],
                explanation: "  Working through the change  ",
                timestamp: 4321))
        }

        let card = try #require(await MainActor.run { vm.progressCard })
        #expect(card.sessionkey == "main")
        #expect(card.updatedat == 4321)
        #expect(card.markdown == "Working through the change")
        #expect(card.steps?.map(\.step) == ["Inspect state", "Write fix", "Verify", "Also active"])
        #expect(card.steps?.map(\.status.rawValue) == ["in_progress", "pending", "completed", "in_progress"])
    }

    @Test(arguments: [false, true])
    func `route replacement invalidates a stale known-absent capability`(sequenceGap: Bool) async throws {
        let capabilityPhase = AsyncCounter()
        let capabilityGate = SessionSubscribeGate()
        let (_, vm) = try await bootstrapped(makeViewModel(
            historyResponses: [historyPayload(canonicalKey: "agent:main:main", agentId: "main")],
            advertisedMethodHook: { method in
                guard method == "progressCard.get" else { return nil }
                switch await capabilityPhase.current() {
                case 0: return false
                case 1: await capabilityGate.wait()
                default: break
                }
                return true
            }), sessionId: "sess-main")
        await waitForObservedState { vm.progressCardStoreAvailable == false }
        await MainActor.run {
            vm.handleTransportEvent(legacyPlanEvent(
                steps: [legacyPlanStep("Old gateway step", status: "in_progress")]))
        }
        #expect(await MainActor.run { vm.progressCard } != nil)

        // A replacement route may be a different Gateway; the stale known-absent
        // value must not authorize the legacy path against a dual-emitting one.
        // Hold its capability reply until the unknown-capability assertions finish.
        _ = await capabilityPhase.increment()
        await MainActor.run { vm.handleTransportEvent(sequenceGap ? .seqGap : .routeChanged) }
        await capabilityGate.waitUntilBlocked()
        #expect(await MainActor.run { vm.progressCardStoreAvailable } == nil)

        await MainActor.run {
            vm.handleTransportEvent(legacyPlanEvent(
                steps: [legacyPlanStep("New gateway step", status: "in_progress")]))
        }
        #expect(await MainActor.run { vm.progressCard?.steps?.first?.step } ==
            (sequenceGap ? "Old gateway step" : nil))
        _ = await capabilityPhase.increment()
        await capabilityGate.release()
    }

    @Test func `legacy plan is ignored when progress card store is available`() async throws {
        let (_, vm) = try await bootstrapped(makeViewModel(
            historyResponses: [historyPayload(canonicalKey: "agent:main:main", agentId: "main")],
            progressCardStoreAvailable: true), sessionId: "sess-main")
        await waitForObservedState { vm.progressCardStoreAvailable == true }

        await MainActor.run {
            vm.handleTransportEvent(legacyPlanEvent(
                steps: [legacyPlanStep("Ignored", status: "in_progress")]))
        }

        #expect(await MainActor.run { vm.progressCard == nil })
    }

    @Test func `legacy plan is ignored while progress card capability is unknown`() async throws {
        let (_, vm) = try await bootstrapped(makeViewModel(
            historyResponses: [historyPayload(canonicalKey: "agent:main:main", agentId: "main")],
            progressCardStoreAvailable: nil), sessionId: "sess-main")

        await MainActor.run {
            vm.handleTransportEvent(legacyPlanEvent(
                steps: [legacyPlanStep("Ignored", status: "in_progress")]))
        }

        #expect(await MainActor.run { vm.progressCard == nil })
        #expect(await MainActor.run { vm.progressCardStoreAvailable == nil })
    }

    @Test func `unadvertised progress card store skips durable fetch`() async throws {
        let fetchCalls = AsyncCounter()
        let (_, vm) = try await bootstrapped(makeViewModel(
            historyResponses: [historyPayload(canonicalKey: "agent:main:main", agentId: "main")],
            fetchProgressCardHook: { _, _ in
                _ = await fetchCalls.increment()
                return progressCard(revision: 1)
            },
            progressCardStoreAvailable: false), sessionId: "sess-main")
        await waitForObservedState { vm.progressCardStoreAvailable == false }

        let refresh = await MainActor.run {
            vm.progressCardStoreAvailable = nil
            return vm.handleTransportEvent(.progressCardChanged(ProgressCardChangedEvent(
                sessionkey: "main",
                revision: 1)))
        }
        await refresh?.value
        #expect(await MainActor.run { vm.progressCardStoreAvailable == false })

        #expect(await fetchCalls.current() == 0)
        #expect(await MainActor.run { vm.progressCard == nil })
    }

    @Test func `empty legacy plan clears progress card`() async throws {
        let (_, vm) = try await bootstrapped(makeViewModel(
            historyResponses: [historyPayload(canonicalKey: "agent:main:main", agentId: "main")],
            progressCardStoreAvailable: false), sessionId: "sess-main")
        await waitForObservedState { vm.progressCardStoreAvailable == false }
        await MainActor.run {
            vm.handleTransportEvent(legacyPlanEvent(
                steps: [legacyPlanStep("Existing", status: "in_progress")]))
        }
        #expect(await MainActor.run { vm.progressCard != nil })

        await MainActor.run {
            vm.handleTransportEvent(legacyPlanEvent(steps: []))
        }

        #expect(await MainActor.run { vm.progressCard == nil })
    }

    @Test func `successive legacy plan snapshots use distinct revisions`() async throws {
        let (_, vm) = try await bootstrapped(makeViewModel(
            historyResponses: [historyPayload(canonicalKey: "agent:main:main", agentId: "main")],
            progressCardStoreAvailable: false), sessionId: "sess-main")
        await waitForObservedState { vm.progressCardStoreAvailable == false }

        await MainActor.run {
            vm.handleTransportEvent(legacyPlanEvent(
                steps: [AnyCodable("First")],
                seq: 1))
        }
        let firstRevision = try #require(await MainActor.run { vm.progressCard?.revision })
        #expect(await MainActor.run { vm.progressCard?.steps?.first?.status.rawValue } == "pending")

        await MainActor.run {
            vm.handleTransportEvent(legacyPlanEvent(
                steps: [AnyCodable("Second")],
                seq: 2))
        }

        #expect(await MainActor.run { vm.progressCard?.steps?.first?.step } == "Second")
        #expect(await MainActor.run { vm.progressCard?.revision } == firstRevision + 1)
    }

    @Test func `progress card change fetches durable card beyond run completion`() async throws {
        let fetchCalls = AsyncCounter()
        let card = progressCard(
            revision: 1,
            steps: [ProgressCardStep(step: "Implement", status: .inProgress)])
        let (_, vm) = try await bootstrapped(makeViewModel(
            historyResponses: [historyPayload(canonicalKey: "agent:main:main", agentId: "main")],
            fetchProgressCardHook: { _, _ in
                await fetchCalls.increment() == 1 ? nil : card
            }))
        await fetchCalls.wait { $0 >= 1 }
        #expect(await fetchCalls.current() == 1)
        let refresh = await MainActor.run {
            vm.handleTransportEvent(.progressCardChanged(ProgressCardChangedEvent(
                sessionkey: "agent:main:main",
                revision: 1)))
        }
        await refresh?.value
        #expect(await MainActor.run { vm.progressCard?.revision == 1 })

        await MainActor.run {
            vm.pendingRuns = ["run-1"]
            vm.clearPendingRuns()
        }
        #expect(await MainActor.run { vm.progressCard?.revision } == 1)
        #expect(await fetchCalls.current() == 2)
    }

    @Test func `nil progress card revision clears only after authoritative fetch`() async throws {
        let fetchCalls = AsyncCounter()
        let (_, vm) = try await bootstrapped(makeViewModel(
            historyResponses: [historyPayload(canonicalKey: "agent:main:main", agentId: "main")],
            fetchProgressCardHook: { _, _ in
                await fetchCalls.increment() == 1 ? progressCard(revision: 3, markdown: "Working") : nil
            }))
        await waitForObservedState { vm.progressCard?.revision == 3 }

        let refresh = await MainActor.run {
            vm.handleTransportEvent(.progressCardChanged(ProgressCardChangedEvent(
                sessionkey: "agent:main:main",
                revision: nil)))
        }

        await refresh?.value
        #expect(await fetchCalls.current() == 2)
        #expect(await MainActor.run { vm.progressCard == nil })
    }

    @Test func `unchanged progress card revision refreshes its target`() async throws {
        let fetchCalls = AsyncCounter()
        let (_, vm) = try await bootstrapped(makeViewModel(
            historyResponses: [historyPayload(canonicalKey: "agent:main:main", agentId: "main")],
            fetchProgressCardHook: { _, _ in
                _ = await fetchCalls.increment()
                return progressCard(revision: 4, markdown: "Still working")
            }))
        await waitForObservedState { vm.progressCard?.revision == 4 }

        let refresh = await MainActor.run {
            vm.handleTransportEvent(.progressCardChanged(ProgressCardChangedEvent(
                sessionkey: "main",
                revision: 4)))
        }

        await refresh?.value
        #expect(await fetchCalls.current() == 2)
        #expect(await MainActor.run { vm.progressCard?.revision } == 4)
    }

    @Test func `progress card change for another session is ignored`() async throws {
        let fetchCalls = AsyncCounter()
        let (_, vm) = try await bootstrapped(makeViewModel(
            historyResponses: [historyPayload(canonicalKey: "agent:main:main", agentId: "main")],
            fetchProgressCardHook: { _, _ in
                _ = await fetchCalls.increment()
                return progressCard(revision: 5, markdown: "Current")
            }))
        await waitForObservedState { vm.progressCard?.revision == 5 }

        await MainActor.run {
            vm.handleTransportEvent(.progressCardChanged(ProgressCardChangedEvent(
                sessionkey: "agent:main:other",
                revision: 6)))
        }

        #expect(await MainActor.run { vm.progressCard?.revision } == 5)
        #expect(await fetchCalls.current() == 1)
    }

    @Test(arguments: [false, true])
    func `session switch drops stale progress card outcomes`(denied: Bool) async throws {
        let oldFetchGate = AsyncGate()
        let fetchedSessions = AsyncStringRecorder()
        let (_, vm) = try await bootstrapped(makeViewModel(
            historyResponses: [
                historyPayload(canonicalKey: "agent:main:main", agentId: "main"),
                historyPayload(sessionKey: "other", canonicalKey: "agent:main:other", agentId: "main"),
            ],
            fetchProgressCardHook: { sessionKey, _ in
                await fetchedSessions.append(sessionKey)
                if sessionKey == "agent:main:main" {
                    await oldFetchGate.wait()
                    if denied { throw progressCardAccessDenied() }
                    return progressCard(sessionKey: "agent:main:main", revision: 1, markdown: "Old")
                }
                return progressCard(sessionKey: "agent:main:other", revision: 2, markdown: "New")
            }))
        await fetchedSessions.wait { $0.count >= 1 }
        #expect(await fetchedSessions.current() == ["agent:main:main"])

        await MainActor.run { vm.switchSession(to: "other") }
        #expect(await MainActor.run { vm.progressCard == nil })
        await waitForObservedState { vm.progressCard?.revision == 2 }
        await oldFetchGate.open()
        try await Task.sleep(for: .milliseconds(50))

        #expect(await MainActor.run { vm.progressCard?.revision } == 2)
        #expect(await fetchedSessions.current() == ["agent:main:main", "agent:main:other"])
    }

    @Test func `progress card fetch failure stays silent`() async throws {
        let fetchCalls = AsyncCounter()
        let (_, vm) = try await bootstrapped(makeViewModel(
            historyResponses: [historyPayload(canonicalKey: "agent:main:main", agentId: "main")],
            fetchProgressCardHook: { _, _ in
                _ = await fetchCalls.increment()
                throw CancellationError()
            }))
        await fetchCalls.wait { $0 >= 1 }
        #expect(await fetchCalls.current() == 1)

        #expect(await MainActor.run { vm.progressCard == nil })
        #expect(await MainActor.run { vm.errorText == nil })
    }

    @Test(arguments: [false, true])
    func `failed progress refresh evicts only denied cards`(denied: Bool) async throws {
        let fetchCalls = AsyncCounter()
        let (_, vm) = try await bootstrapped(makeViewModel(
            historyResponses: [historyPayload(canonicalKey: "agent:main:main", agentId: "main")],
            fetchProgressCardHook: { _, _ in
                let call = await fetchCalls.increment()
                if call != 2 {
                    return progressCard(revision: call == 1 ? 3 : 4, markdown: "Durable")
                }
                if denied { throw progressCardAccessDenied() }
                throw CancellationError()
            }))
        await waitForObservedState { vm.progressCard?.revision == 3 }

        let failedRefresh = await MainActor.run {
            vm.handleTransportEvent(.progressCardChanged(ProgressCardChangedEvent(
                sessionkey: "agent:main:main",
                revision: 4)))
        }
        await failedRefresh?.value
        #expect(await fetchCalls.current() == 2)

        #expect(await MainActor.run { vm.progressCard?.revision } == (denied ? nil : 3))
        #expect(await MainActor.run { vm.errorText == nil })

        let restoredRefresh = await MainActor.run {
            vm.handleTransportEvent(.progressCardChanged(ProgressCardChangedEvent(
                sessionkey: "agent:main:main",
                revision: 5)))
        }
        await restoredRefresh?.value
        #expect(await MainActor.run { vm.progressCard?.revision == 4 })
    }

    @Test @MainActor func `progress upgrade hint survives bootstrap and clears only its own error`() async throws {
        let modelsGate = SessionSubscribeGate()
        let calls = AsyncCounter()
        let (_, vm) = await makeViewModel(
            sessionKey: "global",
            activeAgentId: "research",
            historyResponses: [historyPayload(sessionKey: "global", canonicalKey: "global", agentId: "research")],
            modelCatalogHook: { _ in
                await modelsGate.wait()
                return nil
            },
            fetchProgressCardHook: { _, _ in
                let call = await calls.increment()
                if call == 1 {
                    throw OpenClawChatProgressCardError.ownerScopeUnavailable
                }
                return progressCard(sessionKey: "agent:research:global", revision: call, markdown: "Supported")
            },
            progressCardStoreAvailable: true)
        vm.applyProgressCard(progressCard(sessionKey: "agent:research:global", revision: 1, markdown: "Retained"))
        vm.load()
        await modelsGate.waitUntilBlocked()
        // The transport call count advances before its error reaches the view model.
        await waitForObservedState { vm.errorText != nil }
        #expect(await calls.current() == 1)
        #expect(vm.errorText == OpenClawChatTransportUpgradeMessage.progressCardAgentScope)
        await modelsGate.release()
        let bootstrap = try #require(vm.bootstrapTask)
        await bootstrap.value
        #expect(!vm.isLoading)
        #expect(vm.progressCard?.markdown == "Retained")
        #expect(vm.errorText == OpenClawChatTransportUpgradeMessage.progressCardAgentScope)

        await vm.handleTransportEvent(.progressCardChanged(ProgressCardChangedEvent(
            sessionkey: "agent:research:global", revision: 2)))?.value
        #expect(vm.progressCard?.revision == 2)
        #expect(vm.errorText == nil)
        vm.errorText = "Unrelated chat action failed"
        await vm.handleTransportEvent(.progressCardChanged(ProgressCardChangedEvent(
            sessionkey: "agent:research:global", revision: 3)))?.value
        #expect(vm.progressCard?.revision == 3)
        #expect(vm.errorText == "Unrelated chat action failed")
    }

    @Test @MainActor func `history canonical progress tuple survives delayed routing`() async throws {
        let history = try JSONDecoder().decode(OpenClawChatHistoryPayload.self, from: Data(
            #"{"sessionKey":"agent:research:main","sessionId":"research-session","messages":[],"sessionInfo":{"key":"global","agentId":"research","hasActiveRun":false}}"#
                .utf8))
        let requests = AsyncStringRecorder()
        let (_, vm) = try await bootstrapped(makeViewModel(
            sessionKey: "agent:research:main",
            activeAgentId: "research",
            historyResponses: [history],
            fetchProgressCardHook: { key, owner in
                await requests.append("\(owner ?? "nil")|\(key)")
                return progressCard(sessionKey: "agent:research:global", revision: 1, markdown: "Research")
            },
            progressCardStoreAvailable: true))
        await waitForObservedState { vm.progressCard != nil }
        #expect(await requests.current() == ["research|global"])
    }

    @Test @MainActor func `health progress waits for the held canonical history tuple`() async throws {
        let historyGate = SessionSubscribeGate()
        let capabilityGate = SessionSubscribeGate()
        let capabilityCalls = AsyncCounter()
        let capabilityReturned = AsyncCounter()
        let requests = AsyncStringRecorder()
        let history = try JSONDecoder().decode(OpenClawChatHistoryPayload.self, from: Data(
            #"{"sessionKey":"agent:research:main","sessionId":"research-session","messages":[],"sessionInfo":{"key":"global","agentId":"research","hasActiveRun":false}}"#
                .utf8))
        let (_, vm) = await makeViewModel(
            sessionKey: "agent:research:main",
            activeAgentId: "research",
            historyResponses: [history],
            requestHistoryHook: { _ in await historyGate.wait() },
            fetchProgressCardHook: { key, owner in
                await requests.append("\(owner ?? "nil")|\(key)")
                return progressCard(sessionKey: "agent:research:global", revision: 1, markdown: "Research")
            },
            advertisedMethodHook: { method in
                guard method == "progressCard.get" else { return nil }
                if await capabilityCalls.increment() == 1 { await capabilityGate.wait() }
                _ = await capabilityReturned.increment()
                return true
            })
        vm.applyProgressCard(progressCard(sessionKey: "agent:research:global", revision: 1, markdown: "Retained"))
        vm.load()
        await historyGate.waitUntilBlocked()
        vm.handleTransportEvent(.health(ok: true))
        await capabilityGate.waitUntilBlocked()
        await capabilityGate.release()
        await capabilityReturned.wait { $0 >= 1 }
        #expect(await capabilityReturned.current() == 1)
        await Task { @MainActor in }.value
        #expect(await requests.current().isEmpty)
        #expect(vm.progressCard?.markdown == "Retained")
        await historyGate.release()
        await waitForObservedState { vm.progressCard?.markdown == "Research" }
        #expect(await requests.current() == ["research|global"])
    }

    @Test @MainActor func `retired history cannot restore a canonical progress target`() async throws {
        let history = try JSONDecoder().decode(OpenClawChatHistoryPayload.self, from: Data(
            #"{"sessionKey":"agent:research:main","messages":[],"sessionInfo":{"key":"global","agentId":"research","hasActiveRun":false}}"#
                .utf8))
        let requests = AsyncStringRecorder()
        let capabilityReturned = AsyncCounter()
        let (_, vm) = await makeViewModel(
            sessionKey: "agent:research:main",
            activeAgentId: "research",
            historyResponses: [],
            fetchProgressCardHook: { key, owner in
                await requests.append("\(owner ?? "nil")|\(key)")
                return progressCard(sessionKey: "agent:research:global", revision: 2, markdown: "Old route")
            },
            advertisedMethodHook: { method in
                guard method == "progressCard.get" else { return nil }
                _ = await capabilityReturned.increment()
                return true
            })
        let oldRequest = vm.beginHistoryRequest()
        vm.clearProgressCard()
        vm.applyProgressCard(progressCard(sessionKey: "agent:research:global", revision: 1, markdown: "Retained"))
        _ = await vm.applyHistoryPayload(
            history,
            for: oldRequest,
            preservingOptimisticLocalMessages: false,
            decodedMessages: OpenClawChatViewModel.decodeMessages(
                history.messages ?? [], activity: history.activity))
        await vm.scheduleProgressCardFetch()?.value
        #expect(await capabilityReturned.current() == 1)
        #expect(await requests.current().isEmpty)
        #expect(vm.progressCard?.markdown == "Retained")
    }

    @Test(arguments: [false, true]) @MainActor
    func `replacement route refreshes canonical progress history before routing hydration`(
        sequenceGap: Bool) async throws
    {
        let history = try JSONDecoder().decode(OpenClawChatHistoryPayload.self, from: Data(
            #"{"sessionKey":"agent:research:main","messages":[],"sessionInfo":{"key":"agent:research:workbench","agentId":"research","hasActiveRun":false}}"#
                .utf8))
        let oldHistory = try JSONDecoder().decode(OpenClawChatHistoryPayload.self, from: Data(
            #"{"sessionKey":"agent:research:main","messages":[],"sessionInfo":{"key":"global","agentId":"research","hasActiveRun":false}}"#
                .utf8))
        let historyGate = SessionSubscribeGate()
        let historyCalls = AsyncCounter()
        let requests = AsyncStringRecorder()
        let (_, vm) = await makeViewModel(
            sessionKey: "agent:research:main",
            activeAgentId: "research",
            historyResponses: [history],
            requestHistoryHook: { _ in
                _ = await historyCalls.increment()
                await historyGate.wait()
            },
            fetchProgressCardHook: { key, owner in
                await requests.append("\(owner ?? "nil")|\(key)")
                return progressCard(sessionKey: "agent:research:workbench", revision: 1, markdown: "New route")
            },
            progressCardStoreAvailable: true)
        let oldRequest = vm.beginHistoryRequest()
        vm.healthOK = true
        let recovery = vm.handleTransportEvent(sequenceGap ? .seqGap : .routeChanged)
        vm.handleTransportEvent(.health(ok: true))
        await historyGate.waitUntilBlocked()
        #expect(await historyCalls.current() == 1)
        _ = await vm.applyHistoryPayload(
            oldHistory,
            for: oldRequest,
            preservingOptimisticLocalMessages: false,
            decodedMessages: OpenClawChatViewModel.decodeMessages(
                oldHistory.messages ?? [], activity: oldHistory.activity))
        await historyGate.release()
        await recovery?.value
        // Admitted history schedules its own progress fetch; await the card it publishes.
        await waitForObservedState { vm.progressCard?.markdown == "New route" }
        #expect(await requests.current() == ["research|agent:research:workbench"])
    }

    @Test @MainActor func `per sender global progress card preserves selected owner`() async throws {
        let (_, vm) = try await bootstrapped(makeViewModel(
            sessionKey: "global",
            activeAgentId: "research",
            historyResponses: [historyPayload(sessionKey: "global", canonicalKey: "global", agentId: "research")],
            sessionRoutingContract: "per-sender|workbench|main",
            fetchProgressCardHook: { key, agentID in
                let owner = agentID ?? OpenClawChatSessionKey.agentID(from: key) ?? "main"
                return progressCard(sessionKey: "agent:\(owner):global", revision: 1, markdown: "\(owner) raw global")
            },
            progressCardStoreAvailable: true))
        await waitForObservedState { vm.progressCard != nil }
        #expect(vm.sessionKey == "global")
        #expect(vm.progressCard?.markdown == "research raw global")
    }

    @Test @MainActor func `ambiguous global null progress event refreshes its captured target`() async throws {
        let calls = AsyncCounter()
        let (_, vm) = try await bootstrapped(makeViewModel(
            sessionKey: "global",
            activeAgentId: "main",
            historyResponses: [historyPayload(sessionKey: "global", canonicalKey: "global", agentId: "main")],
            sessionRoutingContract: "per-sender|workbench|main",
            fetchProgressCardHook: { _, _ in
                _ = await calls.increment()
                return progressCard(sessionKey: "agent:main:global", revision: 1, markdown: "Retained raw global")
            },
            progressCardStoreAvailable: true))
        await waitForObservedState { vm.progressCard?.markdown == "Retained raw global" }
        let before = await calls.current()
        // A different ordinary row has the same wire key and can emit this clear.
        let refresh = vm.handleTransportEvent(.progressCardChanged(ProgressCardChangedEvent(
            sessionkey: "agent:main:global", revision: nil)))
        _ = try #require(vm.progressCard)
        await refresh?.value
        #expect(await calls.current() == before + 1)
        #expect(vm.progressCard?.markdown == "Retained raw global")
    }

    @Test @MainActor func `global progress card follows selected owner through bootstrap`() async throws {
        let fetchedSessions = AsyncStringRecorder()
        let (_, vm) = try await bootstrapped(makeViewModel(
            sessionKey: "global",
            activeAgentId: "research",
            historyResponses: [
                historyPayload(sessionKey: "global", canonicalKey: "global", agentId: "research"),
                historyPayload(sessionKey: "global", canonicalKey: "global", agentId: "main"),
            ],
            sessionRoutingContract: "global|workbench|main",
            fetchProgressCardHook: { key, agentID in
                await fetchedSessions.append("\(agentID ?? "nil")|\(key)")
                let owner = agentID ?? "main"
                return progressCard(sessionKey: "agent:\(owner):global", revision: 1, markdown: owner)
            },
            progressCardStoreAvailable: true))
        await waitForObservedState { vm.progressCard != nil }
        #expect(vm.sessionKey == "global")
        #expect(vm.progressCard?.markdown == "research")
        #expect(await fetchedSessions.current() == ["research|global"])
        vm.syncActiveAgentId("main")
        #expect(vm.progressCard == nil)
        await waitForObservedState { vm.progressCard?.markdown == "main" }
        #expect(await fetchedSessions.current() == ["research|global", "main|global"])
    }

    @Test @MainActor func `global progress card alias accepts only its owners canonical pokes`() async throws {
        let calls = AsyncCounter()
        let (_, vm) = try await bootstrapped(makeViewModel(
            sessionKey: "agent:research:workbench",
            activeAgentId: "research",
            historyResponses: [historyPayload(
                sessionKey: "agent:research:workbench",
                canonicalKey: "global",
                agentId: "research")],
            sessionRoutingContract: "global|workbench|main",
            fetchProgressCardHook: { _, _ in
                await progressCard(
                    sessionKey: "agent:research:global",
                    revision: calls.increment(),
                    markdown: "Research")
            },
            progressCardStoreAvailable: true))
        await waitForObservedState { vm.progressCard?.revision == 1 }
        #expect(vm.sessionKey == "agent:research:workbench")
        for owner in ["main", "research"] {
            await vm.handleTransportEvent(.progressCardChanged(ProgressCardChangedEvent(
                sessionkey: "agent:\(owner):global", revision: 2)))?.value
        }
        #expect(vm.progressCard?.revision == 2)
        #expect(await calls.current() == 2)
        vm.handleTransportEvent(.progressCardChanged(ProgressCardChangedEvent(
            sessionkey: "agent:main:global", revision: nil)))
        #expect(vm.progressCard?.revision == 2)
        await vm.handleTransportEvent(.progressCardChanged(ProgressCardChangedEvent(
            sessionkey: "agent:research:global", revision: nil)))?.value
        #expect(vm.progressCard?.revision == 3)
    }

    @Test @MainActor func `global progress card capability cannot cross a gateway route change`() async {
        let oldCapability = SessionSubscribeGate()
        let calls = AsyncCounter()
        let oldReplyReady = AsyncCounter()
        let (_, vm) = await makeViewModel(
            sessionKey: "global",
            activeAgentId: "research",
            historyResponses: [historyPayload(sessionKey: "global", canonicalKey: "global", agentId: "research")],
            sessionRoutingContract: "global|workbench|main",
            fetchProgressCardHook: { _, _ in progressCard(
                sessionKey: "agent:research:global",
                revision: 1,
                markdown: "Current gateway") },
            advertisedMethodHook: { method in
                guard method == "progressCard.get" else { return nil }
                if await calls.increment() == 1 {
                    let advertised = false
                    await oldCapability.wait()
                    _ = await oldReplyReady.increment()
                    return advertised
                }
                return true
            })
        vm.load()
        await oldCapability.waitUntilBlocked()
        vm.handleTransportEvent(.health(ok: false))
        vm.handleTransportEvent(.routeChanged)
        vm.handleTransportEvent(.health(ok: true))
        await waitForObservedState { vm.progressCard?.markdown == "Current gateway" }
        #expect(vm.progressCardStoreAvailable == true)
        await oldCapability.release()
        await oldReplyReady.wait { $0 >= 1 }
        #expect(await oldReplyReady.current() == 1)
        await Task { @MainActor in }.value
        #expect(vm.progressCardStoreAvailable == true)
    }

    @Test func `successful history load fetches progress card`() async throws {
        let fetchedSessions = AsyncStringRecorder()
        let (_, vm) = try await bootstrapped(makeViewModel(
            historyResponses: [historyPayload(canonicalKey: "agent:main:main", agentId: "main")],
            fetchProgressCardHook: { sessionKey, _ in
                await fetchedSessions.append(sessionKey)
                return progressCard(revision: 7, markdown: "# Durable update")
            }))
        await waitForObservedState { vm.progressCard?.revision == 7 }

        #expect(await fetchedSessions.current() == ["agent:main:main"])
    }

    @Test @MainActor func `tool input delta updates the matching pending edit diff`() {
        let viewModel = OpenClawChatViewModel(
            sessionKey: "main",
            transport: TestChatTransport(historyResponses: []))
        viewModel.sessionId = "run-1"
        viewModel.handleTransportEvent(.agent(OpenClawAgentEventPayload(
            runId: "run-1",
            seq: 1,
            stream: "tool",
            ts: 1000,
            data: [
                "phase": AnyCodable("start"),
                "name": AnyCodable("apply_patch"),
                "toolCallId": AnyCodable("tool-1"),
                "args": AnyCodable(["patch": "*** Begin Patch"]),
            ])))
        viewModel.handleTransportEvent(.agent(OpenClawAgentEventPayload(
            runId: "run-1",
            seq: 2,
            stream: "tool",
            ts: 1001,
            data: [
                "phase": AnyCodable("input_delta"),
                "name": AnyCodable("apply_patch"),
                "toolCallId": AnyCodable("tool-1"),
                "diff": AnyCodable([
                    "added": AnyCodable(12),
                    "removed": AnyCodable(4),
                ]),
            ])))

        #expect(viewModel.pendingToolCalls.first?.diffStat == ChatToolDiffStat(
            added: 12,
            removed: 4))
    }

    @Test @MainActor func `transient Swarm capability failure preserves state and retries until explicit false`() async {
        let script = SwarmCapabilityScript([.value(true), .failure, .value(false)])
        var child = sessionEntry(key: "agent:main:child", updatedAt: 1)
        child.parentSessionKey = "main"
        child.status = "running"
        child.swarmGroupId = "swarm:main:turn-1"
        let swarmChild = child
        let transport = TestChatTransport(
            historyResponses: [],
            swarmEnabledHook: { _ in try await script.next() },
            listChildSessionsHook: { _ in OpenClawChatChildSessionsResult(rows: [swarmChild], isComplete: true) })
        let viewModel = OpenClawChatViewModel(sessionKey: "main", transport: transport)

        await viewModel.refreshSwarmCapability()
        #expect(viewModel.swarmEnabled)
        #expect(viewModel.swarmSessions.map(\.key) == ["agent:main:child"])

        await viewModel.refreshSwarmCapability()
        #expect(viewModel.swarmEnabled)
        #expect(viewModel.swarmSessions.map(\.key) == ["agent:main:child"])

        await viewModel.swarmRefreshTask?.value
        #expect(!viewModel.swarmEnabled && viewModel.swarmSessions.isEmpty)
    }

    @Test @MainActor func `metadata changes enable and disable Swarm progress without reconnecting`() async {
        let script = SwarmCapabilityScript([.value(false), .value(true), .value(false)])
        var child = sessionEntry(key: "agent:main:child", updatedAt: 1)
        child.parentSessionKey = "main"
        child.status = "running"
        child.swarmGroupId = "swarm:main:turn-1"
        let swarmChild = child
        let transport = TestChatTransport(
            historyResponses: [],
            swarmEnabledHook: { _ in try await script.next() },
            listChildSessionsHook: { _ in OpenClawChatChildSessionsResult(rows: [swarmChild], isComplete: true) })
        let viewModel = OpenClawChatViewModel(sessionKey: "main", transport: transport)

        await viewModel.refreshSwarmCapability()
        #expect(viewModel.activeSwarmGroups.isEmpty)

        await viewModel.handleTransportEvent(.chatMetadataChanged())?.value
        #expect(!viewModel.activeSwarmGroups.isEmpty)

        await viewModel.handleTransportEvent(.chatMetadataChanged())?.value
        #expect(viewModel.activeSwarmGroups.isEmpty)
    }

    @Test @MainActor func `older Swarm capability completion cannot undo a newer disable`() async {
        let calls = AsyncCounter()
        let olderGate = SessionSubscribeGate()
        let transport = TestChatTransport(
            historyResponses: [],
            swarmEnabledHook: { _ in
                if await calls.increment() == 1 {
                    await olderGate.wait()
                    return true
                }
                return false
            })
        let viewModel = OpenClawChatViewModel(sessionKey: "global", transport: transport, activeAgentId: "research")
        let older = Task { await viewModel.refreshSwarmCapability() }
        await olderGate.waitUntilBlocked()

        await viewModel.refreshSwarmCapability()
        #expect(!viewModel.swarmEnabled)
        await olderGate.release()
        await older.value
        #expect(!viewModel.swarmEnabled)
    }

    @Test @MainActor func `Swarm preserves partial children and rechecks capability before paging`() async {
        let script = SwarmCapabilityScript([.value(true), .value(false)])
        var child = sessionEntry(key: "agent:main:child", updatedAt: 1)
        child.parentSessionKey = "agent:main:main"
        child.status = "running"
        child.swarmGroupId = "swarm:agent:main:main:turn-1"
        let swarmChild = child
        let transport = TestChatTransport(
            historyResponses: [],
            swarmEnabledHook: { _ in try await script.next() },
            listChildSessionsHook: { parentKey in
                OpenClawChatChildSessionsResult(
                    rows: parentKey == "agent:main:main" ? [swarmChild] : [], isComplete: false)
            })
        let viewModel = OpenClawChatViewModel(sessionKey: "main", transport: transport, activeAgentId: "main")

        await viewModel.refreshSwarmCapability()
        #expect(viewModel.swarmEnabled)
        #expect(viewModel.swarmSessions.map(\.key) == ["agent:main:child"])
        #expect(viewModel.activeSwarmGroups.first?.running == 1)

        await viewModel.refreshSwarmCapability()
        #expect(!viewModel.swarmEnabled)
        #expect(viewModel.swarmSessions.isEmpty)
    }

    @Test(.timeLimit(.minutes(1))) @MainActor
    func `chats of one agent share the Swarm answer until it can have changed`() async {
        let answers = AsyncCounter()
        let childReads = AsyncCounter()
        let transport = TestChatTransport(
            historyResponses: [],
            swarmEnabledHook: { _ in
                _ = await answers.increment()
                return true
            },
            listChildSessionsHook: { _ in
                _ = await childReads.increment()
                return OpenClawChatChildSessionsResult(rows: [], isComplete: true)
            })
        let owner = OpenClawWebConversation()
        owner.mode = .native
        let viewModel = OpenClawChatViewModel(
            sessionKey: "agent:main:a", transport: transport, webConversation: owner, activeAgentId: "main")
        func open(_ key: String) async {
            let reads = await childReads.current()
            viewModel.switchSession(to: key)
            await childReads.wait { $0 > reads }
        }

        await viewModel.refreshSwarmCapability()
        #expect(await answers.current() == 1)
        await open("agent:main:b")
        await open("agent:main:a")
        #expect(await answers.current() == 1)

        await viewModel.handleTransportEvent(.chatMetadataChanged())?.value
        #expect(await answers.current() == 2)
        await open("agent:main:b")
        #expect(await answers.current() == 2)

        await open("agent:work:c")
        #expect(await answers.current() == 3)

        var reads = await childReads.current()
        viewModel.load()
        await childReads.wait { [reads] in $0 > reads }
        #expect(await answers.current() == 4)

        reads = await childReads.current()
        viewModel.setWebConversationMode(.web)
        viewModel.setWebConversationMode(.native)
        await childReads.wait { [reads] in $0 > reads }
        #expect(await answers.current() == 5)
    }

    @Test(.timeLimit(.minutes(1))) @MainActor
    func `a Swarm answer from before missed events is not reused in the next chat`() async throws {
        let answers = AsyncCounter()
        let childReads = AsyncCounter()
        let answerGate = SessionSubscribeGate()
        let recoveryGate = SessionSubscribeGate()
        let transport = TestChatTransport(
            historyResponses: [],
            historyResponseHook: { _, _, _ in
                await recoveryGate.wait()
                return nil
            },
            swarmEnabledHook: { _ in
                guard await answers.increment() == 1 else { return true }
                await answerGate.wait()
                return false
            },
            listChildSessionsHook: { _ in
                _ = await childReads.increment()
                return OpenClawChatChildSessionsResult(rows: [], isComplete: true)
            })
        let viewModel = OpenClawChatViewModel(sessionKey: "agent:main:a", transport: transport, activeAgentId: "main")
        let older = Task { await viewModel.refreshSwarmCapability() }
        await answerGate.waitUntilBlocked()
        viewModel.handleTransportEvent(.seqGap)
        await answerGate.release()
        await older.value
        try #require(viewModel.knownSwarmSupport == nil)

        viewModel.switchSession(to: "agent:main:b")
        await childReads.wait { $0 > 0 }
        #expect(await answers.current() == 2)
        viewModel.detachTransport()
        await recoveryGate.release()
    }

    @Test @MainActor func `route change clears and revalidates Swarm state`() async {
        let script = SwarmCapabilityScript([.value(true), .value(true)])
        var child = sessionEntry(key: "agent:main:child", updatedAt: 1)
        child.parentSessionKey = "main"
        child.status = "running"
        child.swarmGroupId = "swarm:main:turn-1"
        let swarmChild = child
        let transport = TestChatTransport(
            historyResponses: [],
            swarmEnabledHook: { _ in try await script.next() },
            listChildSessionsHook: { _ in OpenClawChatChildSessionsResult(rows: [swarmChild], isComplete: true) })
        let viewModel = OpenClawChatViewModel(sessionKey: "main", transport: transport)

        await viewModel.refreshSwarmCapability()
        #expect(viewModel.swarmEnabled)
        #expect(!viewModel.swarmSessions.isEmpty)

        viewModel.handleTransportEvent(.routeChanged)
        #expect(!viewModel.swarmEnabled)
        #expect(viewModel.swarmSessions.isEmpty)
        await waitForObservedState { !viewModel.swarmSessions.isEmpty }
        #expect(viewModel.swarmEnabled && !viewModel.swarmSessions.isEmpty)
    }

    @Test @MainActor func `Swarm child lifecycle event still triggers canonical session refresh`() async {
        let refreshStarted = AsyncStream<Void>.makeStream()
        let transport = TestChatTransport(historyResponses: [], listSessionsHook: { _ in
            refreshStarted.continuation.yield()
            return nil
        })
        let viewModel = OpenClawChatViewModel(sessionKey: "main", transport: transport)
        viewModel.swarmEnabled = true

        viewModel.handleTransportEvent(.sessionsChanged(.init(
            sessionKey: "agent:main:child",
            parentSessionKey: "main",
            reason: "create",
            swarmGroupId: "swarm:main:turn-1")))

        for await _ in refreshStarted.stream {
            break
        }
        #expect(await transport.calls.listSessionsQueries.count == 1)
    }

    @Test(arguments: ["lifecycle", "subagent-status"]) @MainActor
    func `finished helper clears parent wait without reopening the sidebar`(reason: String) async {
        var parent = sessionEntry(hasActiveRun: true, activeRunIds: ["parent-run"])
        parent.status = "running"
        parent.hasActiveSubagentRun = true
        var helper = sessionEntry(
            key: "agent:main:subagent:helper",
            hasActiveRun: true,
            activeRunIds: ["helper-run"])
        helper.status = "running"
        helper.parentSessionKey = parent.key
        var waiting = parent
        waiting.updatedAt = 2
        waiting.hasActiveRun = false
        waiting.activeRunIds = []
        waiting.status = "done"
        var idle = waiting
        idle.updatedAt = 3
        // Ordinary parents omit this field once their last descendant finishes.
        idle.hasActiveSubagentRun = nil
        var finished = helper
        finished.updatedAt = 3
        finished.status = "done"
        finished.hasActiveRun = false
        finished.activeRunIds = []
        let transport = TestChatTransport(
            historyResponses: [],
            sessionsResponses: [sessionsResponse([waiting, helper]), sessionsResponse([idle, finished])])
        let viewModel = OpenClawChatViewModel(sessionKey: parent.key, transport: transport)
        viewModel.sessions = [parent, helper]
        #expect(viewModel.subagentWait == nil)

        await viewModel.handleTransportEvent(.sessionsChanged(.init(
            sessionKey: parent.key,
            reason: "lifecycle",
            phase: "end",
            runId: "parent-run",
            session: waiting)))?.value
        #expect(viewModel.subagentWait?.child?.key == helper.key)

        await viewModel.handleTransportEvent(.sessionsChanged(.init(
            sessionKey: helper.key,
            parentSessionKey: parent.key,
            reason: reason,
            phase: reason == "lifecycle" ? "end" : nil,
            runId: "helper-run",
            session: finished)))?.value
        #expect(viewModel.subagentWait == nil)
    }

    @Test @MainActor func `unchanged Swarm progress still follows parent ownership`() {
        let model = OpenClawChatViewModel(
            sessionKey: "global", transport: TestChatTransport(historyResponses: []), activeAgentId: "work")
        defer { model.detachTransport() }
        let note = OpenClawChatSessionsChangedEvent(
            sessionKey: "global", agentId: "work", reason: "swarm-note", swarmGroupId: "swarm:global:turn",
            kind: "log", text: "Ready")
        model.swarmEnabled = true
        model.sessions = [.init(key: "global", agentId: "work")]
        model.swarmSessions = [
            .init(key: "agent:work:a", parentSessionKey: "global", status: "running", swarmGroupId: note.swarmGroupId),
        ]
        #expect(model.observeSwarmEvent(note))
        #expect(model.activeSwarmGroups.first?.narrator == "Ready")

        let changed = Mutex(false)
        withObservationTracking { _ = model.activeSwarmGroups } onChange: { changed.withLock { $0 = true } }
        #expect(model.observeSwarmEvent(note))
        #expect(!changed.withLock { $0 })

        model.sessions = [.init(key: "global", agentId: "main")]
        #expect(model.observeSwarmEvent(note))
        #expect(changed.withLock { $0 })
        #expect(model.activeSwarmGroups.isEmpty)
    }

    @Test @MainActor func `global Swarm activity follows the selected agent owner`() async {
        let (_, viewModel) = await makeViewModel(
            sessionKey: "global",
            activeAgentId: "work",
            historyResponses: [])
        viewModel.swarmEnabled = true
        let initial = viewModel.swarmActivityState
        let foreign = OpenClawChatSessionsChangedEvent(
            sessionKey: "global",
            agentId: "main",
            reason: "swarm-note",
            swarmGroupId: "swarm:global:turn-1",
            kind: "phase",
            text: "Foreign phase")

        viewModel.handleTransportEvent(.sessionsChanged(foreign))
        #expect(viewModel.swarmActivityState == initial)

        let selected = OpenClawChatSessionsChangedEvent(
            sessionKey: "global",
            agentId: "work",
            reason: "swarm-note",
            swarmGroupId: "swarm:global:turn-1",
            kind: "phase",
            text: "Selected phase")
        viewModel.handleTransportEvent(.sessionsChanged(selected))
        #expect(viewModel.swarmActivityState != initial)
    }

    @Test @MainActor func `sidebar question previews use request text across sessions and retire terminal cards`() {
        let viewModel = OpenClawChatViewModel(
            sessionKey: "main",
            transport: TestChatTransport(historyResponses: []))
        let record = QuestionRecord(
            id: "sidebar-secret-request",
            questions: [Question(
                questionid: "credential", header: "Credential", question: "Provide the deployment credential",
                options: [], isother: true, issecret: true)],
            agentid: "main", sessionkey: "agent:main:inactive",
            createdatms: 1, expiresatms: 4_000_000_000_000, status: .pending)
        viewModel.upsertQuestion(record)
        let card = viewModel.questionCards[0]
        card.setOtherText(questionID: "credential", value: "synthetic-draft-do-not-preview")
        #expect(viewModel.visibleQuestionCards.isEmpty)
        #expect(viewModel.pendingQuestionAttentionRequests.first?.preview == "Provide the deployment credential")
        #expect(viewModel.pendingQuestionAttentionRequests.first?.sessionKey == "agent:main:inactive")
        viewModel.resolveQuestionEvent(.init(id: record.id, status: .cancelled))
        #expect(viewModel.pendingQuestionAttentionRequests.isEmpty)
        #expect(card.otherText.isEmpty)
        #expect(viewModel.questionCards.count == 1)
    }

    @Test @MainActor func `detached question refresh cannot restore requests or restart expiry tasks`() async {
        let gate = QuestionListGate()
        let viewModel = OpenClawChatViewModel(
            sessionKey: "main",
            transport: TestChatTransport(historyResponses: [], listQuestionsHook: { await gate.wait() }))
        viewModel.upsertQuestion(chatQuestionRecord(id: "old-owner"))
        let card = viewModel.questionCards[0]
        card.toggleOption(questionID: "choice", value: "One")
        let refresh = Task { await viewModel.refreshQuestions() }
        await gate.waitUntilWaiting()
        viewModel.detachTransport()
        await gate.resume(with: [chatQuestionRecord(id: "late-owner")])
        await refresh.value
        #expect(viewModel.pendingQuestionAttentionRequests.isEmpty)
        #expect(viewModel.questionExpiryTasks.isEmpty)
        #expect(viewModel.questionRefreshRetryTask == nil)
        #expect(card.selectedOptions.isEmpty)
    }

    @Test @MainActor func `retiring question authority keeps attachment cleanup while rejecting retained actions`() async {
        let transport = TestChatTransport(
            historyResponses: [],
            resolveQuestionHook: { _, _, _ in
                Issue.record("A retired question must not submit")
                return QuestionAnswers(answers: [:])
            },
            cancelQuestionHook: { _ in Issue.record("A retired question must not cancel") })
        let viewModel = OpenClawChatViewModel(sessionKey: "main", transport: transport)
        let attachment = OpenClawPendingAttachment(
            url: nil, data: Data("fixture".utf8), fileName: "fixture.txt", mimeType: "text/plain", preview: nil)
        viewModel.attachments = [attachment]
        viewModel.input = "Keep this attachment draft"
        viewModel.upsertQuestion(chatQuestionRecord(id: "retired-account"))
        let card = viewModel.questionCards[0]
        card.toggleOption(questionID: "choice", value: "One")
        viewModel.retireQuestionAuthority()
        viewModel.upsertQuestion(chatQuestionRecord(id: "late-event"))
        await viewModel.submitQuestion(card)
        await viewModel.skipQuestion(card)
        #expect(viewModel.questionCards.isEmpty)
        #expect(card.selectedOptions.isEmpty)
        #expect(viewModel.isAttachmentOwnerPinned)
        #expect(viewModel.input == "Keep this attachment draft")
        viewModel.removeAttachment(attachment.id)
        #expect(!viewModel.isAttachmentOwnerPinned)
    }

    @Test @MainActor func `multi question records contribute every question once to sidebar totals`() {
        let viewModel = OpenClawChatViewModel(
            sessionKey: "main", transport: TestChatTransport(historyResponses: []))
        let sessionKey = "agent:main:inactive"
        for (id, count) in [("older", 3), ("newer", 2)] {
            viewModel.upsertQuestion(QuestionRecord(
                id: id,
                questions: (0..<count).map { index in
                    Question(
                        questionid: "question-\(index)", header: "Review",
                        question: "Review item \(index)", options: [QuestionOption(label: "Ready")])
                },
                agentid: "main", sessionkey: sessionKey,
                createdatms: id == "older" ? 1 : 2,
                expiresatms: 4_000_000_000_000, status: .pending))
        }
        let requests = viewModel.pendingQuestionAttentionRequests
        let summary = ChatSessionSidebarModel.attentionSummary(
            requests: requests + [requests[0]],
            sessions: [.init(key: sessionKey)], mainSessionKey: "agent:main:main",
            activeAgentID: "main", sessionRoutingContract: nil)
        #expect(summary?.oldest.id == "older")
        #expect(summary?.count == 5)
        #expect(summary?.additionalRequestsText == "4 more questions")
    }

    @Test(arguments: [0.0, 15.0]) @MainActor
    func `local question expiry invalidates controls and keeps its transcript summary`(lateness: TimeInterval) {
        let viewModel = OpenClawChatViewModel(
            sessionKey: "main",
            transport: TestChatTransport(historyResponses: []))
        defer { viewModel.detachTransport() }
        let expiresAt = Date(timeIntervalSince1970: 4_000_000_000)
        viewModel.upsertQuestion(chatQuestionRecord(id: "ask_local"))
        let model = viewModel.questionCards[0]
        model.toggleOption(questionID: "choice", value: "One")
        let invalidations = Mutex(0)
        withObservationTracking { _ = model.status() } onChange: { invalidations.withLock { $0 += 1 } }

        viewModel.expireQuestionIfNeeded(model, at: expiresAt.addingTimeInterval(-0.001))
        #expect(model.canSubmit)
        #expect(invalidations.withLock { $0 } == 0)
        #expect(viewModel.questionExpiryTasks[model.id] != nil)

        viewModel.expireQuestionIfNeeded(model, at: expiresAt.addingTimeInterval(lateness))
        #expect(invalidations.withLock { $0 } == 1)
        #expect(model.status() == .expired)
        #expect(!model.canSubmit)
        #expect(model.beginSubmission() == nil)
        #expect(!model.beginSkip())
        #expect(!model.toggleOption(questionID: "choice", optionNumber: 1))
        #expect(model.selectedOptions.isEmpty)
        #expect(viewModel.pendingQuestionAttentionRequests.isEmpty)
        #expect(viewModel.questionExpiryTasks.isEmpty)
        #expect(viewModel.questionExpiryDeadlines.isEmpty)
        #expect(model.terminalSummaryText(for: model.record.questions[0]) == "Expired")

        let timelineRevision = viewModel.timelineRevision
        let questionRevision = viewModel.questionStateRevision
        // The label crossing and scheduled task may both report expiry; settlement remains idempotent.
        viewModel.expireQuestionIfNeeded(model, at: expiresAt.addingTimeInterval(15))
        #expect(viewModel.questionCards.map(\.id) == ["ask_local"])
        #expect(viewModel.timelineRevision == timelineRevision)
        #expect(viewModel.questionStateRevision == questionRevision)
    }

    @Test @MainActor func `foreground return expires overdue question drafts before async refresh`() async {
        let viewModel = OpenClawChatViewModel(
            sessionKey: "main",
            transport: TestChatTransport(historyResponses: [historyPayload()]))
        defer { viewModel.detachTransport() }
        viewModel.upsertQuestion(chatQuestionRecord(id: "ask_overdue"))
        let model = viewModel.questionCards[0]
        model.toggleOption(questionID: "choice", value: "One")
        viewModel.upsertQuestion(chatQuestionRecord(id: model.id, expiresAtMs: 1_500_000))
        viewModel.upsertQuestion(chatQuestionRecord(id: "ask_future"))
        let future = viewModel.questionCards[1]
        future.toggleOption(questionID: "choice", value: "Two")
        #expect(!model.isLocallyExpired)
        #expect(!model.selectedOptions.isEmpty)

        // No suspension: foreground reconciliation must not wait for the expiry task or network.
        let refresh = viewModel.resumeFromForeground()
        #expect(model.isLocallyExpired)
        #expect(model.selectedOptions.isEmpty)
        #expect(model.terminalSummaryText(for: model.record.questions[0]) == "Expired")
        #expect(viewModel.questionExpiryTasks[model.id] == nil)
        #expect(viewModel.questionExpiryDeadlines[model.id] == nil)
        #expect(future.status() == .pending)
        #expect(viewModel.liveTurn.questionID == future.id)
        #expect(future.selectedOptions["choice"] == ["Two"])
        #expect(viewModel.pendingQuestionAttentionRequests.map(\.id) == [future.id])
        await refresh.value
    }

    @Test @MainActor func `stale question list cannot overwrite a newer event`() async {
        let gate = QuestionListGate()
        let transport = TestChatTransport(
            historyResponses: [],
            listQuestionsHook: { await gate.wait() })
        let viewModel = OpenClawChatViewModel(sessionKey: "main", transport: transport)
        let refresh = Task { await viewModel.refreshQuestions() }
        await gate.waitUntilWaiting()

        viewModel.upsertQuestion(chatQuestionRecord(id: "ask_new"))
        await gate.resume(with: [chatQuestionRecord(id: "ask_old")])
        await refresh.value

        #expect(viewModel.questionCards.map(\.id) == ["ask_new"])
    }

    @Test @MainActor func `definitive question list rejection clears stale cards`() async {
        let transport = TestChatTransport(
            historyResponses: [],
            listQuestionsHook: {
                throw GatewayResponseError(
                    method: "question.list",
                    code: "INVALID_REQUEST",
                    message: "unknown method: question.list",
                    details: nil)
            })
        let viewModel = OpenClawChatViewModel(sessionKey: "main", transport: transport)
        viewModel.upsertQuestion(chatQuestionRecord(id: "ask_stale"))

        await viewModel.refreshQuestions()

        #expect(viewModel.questionCards.isEmpty)
    }

    @Test @MainActor func `unadvertised question.list clears stale pending cards without requesting`() async throws {
        let listCalls = AsyncCounter()
        let (_, viewModel) = await makeViewModel(
            advertisedMethodHook: { $0 == "question.list" ? false : nil },
            listQuestionsHook: {
                _ = await listCalls.increment()
                throw GatewayResponseError(
                    method: "question.list",
                    code: "INVALID_REQUEST",
                    message: "missing scope: operator.admin",
                    details: nil)
            })
        try await loadAndWaitBootstrap(vm: viewModel)
        viewModel.upsertQuestion(chatQuestionRecord(id: "ask_stale"))

        await viewModel.refreshQuestions()

        #expect(viewModel.visibleQuestionCards.isEmpty)
        #expect(viewModel.questionCards.isEmpty)
        #expect(await listCalls.current() == 0)
    }

    @Test @MainActor func `structured missing question scope clears stale cards`() async {
        let transport = TestChatTransport(
            historyResponses: [],
            listQuestionsHook: {
                throw GatewayResponseError(
                    method: "question.list",
                    code: "FORBIDDEN",
                    message: "permission denied",
                    details: [
                        "code": AnyCodable("MISSING_SCOPE"),
                        "missingScope": AnyCodable("operator.questions"),
                        "requiredScopes": AnyCodable(["operator.questions"]),
                    ])
            })
        let viewModel = OpenClawChatViewModel(sessionKey: "main", transport: transport)
        viewModel.upsertQuestion(chatQuestionRecord(id: "ask_stale"))

        await viewModel.refreshQuestions()

        #expect(viewModel.questionCards.isEmpty)
    }

    @Test @MainActor func `transient question list rejection preserves event cards`() async {
        let transport = TestChatTransport(
            historyResponses: [],
            listQuestionsHook: {
                throw GatewayResponseError(
                    method: "question.list",
                    code: "UNAVAILABLE",
                    message: "try again",
                    details: nil)
            })
        let viewModel = OpenClawChatViewModel(sessionKey: "main", transport: transport)
        viewModel.upsertQuestion(chatQuestionRecord(id: "ask_live"))

        await viewModel.refreshQuestions()

        #expect(viewModel.questionCards.map(\.id) == ["ask_live"])
    }

    @Test @MainActor func `question recovery does not block bootstrap history`() async {
        let questionGate = QuestionListGate()
        let historyCalls = AsyncCounter()
        let transport = TestChatTransport(
            historyResponses: [historyPayload()],
            requestHistoryHook: { _ in _ = await historyCalls.increment() },
            listQuestionsHook: { await questionGate.wait() })
        let viewModel = OpenClawChatViewModel(sessionKey: "main", transport: transport)

        viewModel.load()
        await questionGate.waitUntilWaiting()
        await viewModel.bootstrapTask?.value
        #expect(await historyCalls.current() == 1)
        await questionGate.resume(with: [])
    }

    @Test @MainActor func `resolved event reconciles after discarding older question list`() async {
        let race = QuestionListEventRace(currentRecords: [chatQuestionRecord(id: "ask_other")])
        let transport = TestChatTransport(
            historyResponses: [],
            listQuestionsHook: { await race.request() })
        let viewModel = OpenClawChatViewModel(sessionKey: "main", transport: transport)
        let initialRefresh = Task { await viewModel.refreshQuestions() }
        await race.waitUntilFirstWaiting()

        await viewModel.handleTransportEvent(.questionResolved(.init(id: "ask_done", status: .answered)))?.value
        #expect(await race.calls == 2)
        #expect(viewModel.questionCards.map(\.id) == ["ask_other"])
        await race.resumeFirst(with: [chatQuestionRecord(id: "ask_done")])
        await initialRefresh.value
        #expect(viewModel.questionCards.map(\.id) == ["ask_other"])
    }

    @Test @MainActor func `question list retains resolved card persistently`() async {
        let transport = TestChatTransport(
            historyResponses: [],
            listQuestionsHook: { [] })
        let viewModel = OpenClawChatViewModel(sessionKey: "main", transport: transport)
        viewModel.upsertQuestion(chatQuestionRecord(id: "ask_done"))
        viewModel.resolveQuestionEvent(.init(id: "ask_done", status: .answered))

        await viewModel.refreshQuestions()

        #expect(viewModel.questionCards.map(\.id) == ["ask_done"])
        #expect(viewModel.questionCards.first?.status() == .answeredElsewhere)
    }

    @Test @MainActor func `missing pending question uses question get fallback`() async {
        let answers = QuestionAnswers(answers: [
            "choice": AnyCodable(["Two"]),
        ])
        let transport = TestChatTransport(
            historyResponses: [],
            listQuestionsHook: { [] },
            getQuestionHook: { id in
                chatQuestionRecord(id: id, status: .answered, answers: answers)
            })
        let viewModel = OpenClawChatViewModel(sessionKey: "main", transport: transport)
        viewModel.upsertQuestion(chatQuestionRecord(id: "ask_missing"))

        await viewModel.refreshQuestions()

        #expect(viewModel.questionCards[0].status() == .answeredElsewhere)
        #expect(viewModel.questionCards[0].terminalSummaryText(
            for: viewModel.questionCards[0].record.questions[0]) == "Two")
    }

    @Test @MainActor func `missing question tombstone has unknown terminal outcome`() async {
        let getCalls = AsyncCounter()
        let transport = TestChatTransport(
            historyResponses: [],
            listQuestionsHook: { [] },
            getQuestionHook: { id in
                _ = await getCalls.increment()
                throw GatewayResponseError(
                    method: "question.get",
                    code: "INVALID_REQUEST",
                    message: "question '\(id)' was not found",
                    details: ["reason": AnyCodable("QUESTION_NOT_FOUND")])
            })
        let viewModel = OpenClawChatViewModel(sessionKey: "main", transport: transport)
        viewModel.upsertQuestion(chatQuestionRecord(id: "ask_missing"))
        #expect(viewModel.liveTurn.questionID == "ask_missing")

        await viewModel.refreshQuestions()

        #expect(viewModel.questionCards[0].status() == .unavailable)
        let turn = viewModel.liveTurn
        #expect(turn.question == nil)
        #expect(turn.questionID == nil)
        #expect(turn.questionOptions.isEmpty)
        #expect(await viewModel.answerLiveQuestion(id: "ask_missing", optionNumber: 1) == false)
        #expect(viewModel.questionCards[0].terminalSummaryText(
            for: viewModel.questionCards[0].record.questions[0]) == "Unavailable")

        await viewModel.refreshQuestions()

        #expect(await getCalls.current() == 1)
    }

    @Test @MainActor func `question refresh retries transport failure`() async {
        let listCalls = AsyncCounter()
        let getCalls = AsyncCounter()
        let transport = TestChatTransport(
            historyResponses: [],
            listQuestionsHook: {
                let call = await listCalls.increment()
                if call == 1 {
                    throw GatewayResponseError(
                        method: "question.list",
                        code: "UNAVAILABLE",
                        message: "retry",
                        details: nil)
                }
                return []
            },
            getQuestionHook: { id in
                _ = await getCalls.increment()
                return chatQuestionRecord(id: id, status: .cancelled)
            })
        let viewModel = OpenClawChatViewModel(sessionKey: "main", transport: transport)
        viewModel.questionRefreshRetryDelaysMs = [0]
        viewModel.upsertQuestion(chatQuestionRecord(id: "ask_retry"))

        await viewModel.refreshQuestions()
        await viewModel.questionRefreshRetryTask?.value
        #expect(await getCalls.current() == 1)

        #expect(await listCalls.current() == 2)
        #expect(viewModel.questionCards[0].status() == .cancelled)
    }

    @Test @MainActor func `question refresh resets exhausted retry budget after overlapping skip`() async throws {
        let listCalls = AsyncCounter()
        let getCalls = AsyncCounter()
        let firstGetGate = SessionSubscribeGate()
        let recovering = chatQuestionRecord(id: "ask_recovering")
        let unrelated = chatQuestionRecord(id: "ask_unrelated")
        let transport = TestChatTransport(
            historyResponses: [],
            listQuestionsHook: {
                let call = await listCalls.increment()
                if call == 1 {
                    throw GatewayResponseError(
                        method: "question.list",
                        code: "UNAVAILABLE",
                        message: "consume retry budget",
                        details: nil)
                }
                return [unrelated]
            },
            getQuestionHook: { id in
                if await getCalls.increment() == 1 {
                    await firstGetGate.wait()
                }
                return chatQuestionRecord(id: id, status: .answered)
            },
            cancelQuestionHook: { _ in })
        let viewModel = OpenClawChatViewModel(sessionKey: "main", transport: transport)
        viewModel.questionRefreshRetryDelaysMs = [0]
        viewModel.upsertQuestion(recovering)
        viewModel.upsertQuestion(unrelated)

        let refresh = Task { await viewModel.refreshQuestions() }
        await firstGetGate.waitUntilBlocked()
        let unrelatedModel = try #require(viewModel.questionCards.first { $0.id == unrelated.id })
        await viewModel.skipQuestion(unrelatedModel)
        await firstGetGate.release()
        await refresh.value
        // The skip restarts the retry budget; each retry schedules its successor before returning.
        while let retry = viewModel.questionRefreshRetryTask {
            await retry.value
            if viewModel.questionRefreshRetryTask == retry { break }
        }

        #expect(viewModel.questionCards.first { $0.id == recovering.id }?.status() == .answeredElsewhere)
        #expect(await getCalls.current() == 2)
        #expect(await listCalls.current() == 3)
    }

    @Test @MainActor func `question refresh resets exhausted retry budget after partial progress`() async {
        let listCalls = AsyncCounter()
        let recoveringCalls = AsyncCounter()
        let progressed = chatQuestionRecord(id: "ask_progressed")
        let recovering = chatQuestionRecord(id: "ask_recovering")
        let transport = TestChatTransport(
            historyResponses: [],
            listQuestionsHook: {
                let call = await listCalls.increment()
                if call == 1 {
                    throw GatewayResponseError(
                        method: "question.list",
                        code: "UNAVAILABLE",
                        message: "consume retry budget",
                        details: nil)
                }
                return []
            },
            getQuestionHook: { id in
                if id == progressed.id {
                    return chatQuestionRecord(id: id, status: .answered)
                }
                let call = await recoveringCalls.increment()
                if call == 1 {
                    throw GatewayResponseError(
                        method: "question.get",
                        code: "UNAVAILABLE",
                        message: "partial failure",
                        details: nil)
                }
                return chatQuestionRecord(id: id, status: .cancelled)
            })
        let viewModel = OpenClawChatViewModel(sessionKey: "main", transport: transport)
        viewModel.questionRefreshRetryDelaysMs = [0]
        viewModel.upsertQuestion(progressed)
        viewModel.upsertQuestion(recovering)

        await viewModel.refreshQuestions()
        for _ in 0..<2 {
            await viewModel.questionRefreshRetryTask?.value
        }
        #expect(viewModel.questionCards.first { $0.id == recovering.id }?.status() == .cancelled)

        #expect(await listCalls.current() == 3)
        #expect(await recoveringCalls.current() == 2)
        #expect(viewModel.questionCards.first { $0.id == progressed.id }?.status() == .answeredElsewhere)
    }

    @Test @MainActor func `question refresh resets retry budget after state change during backoff`() async {
        let listCalls = AsyncCounter()
        let transport = TestChatTransport(
            historyResponses: [],
            listQuestionsHook: {
                let call = await listCalls.increment()
                if call < 3 {
                    throw GatewayResponseError(
                        method: "question.list",
                        code: "UNAVAILABLE",
                        message: "retry",
                        details: nil)
                }
                return []
            })
        let viewModel = OpenClawChatViewModel(sessionKey: "main", transport: transport)
        viewModel.questionRefreshRetryDelaysMs = [25]
        let question = chatQuestionRecord(id: "ask_backoff")
        viewModel.upsertQuestion(question)

        await viewModel.refreshQuestions()
        viewModel.resolveQuestionEvent(.init(id: question.id, status: .cancelled))
        for _ in 0..<2 {
            await viewModel.questionRefreshRetryTask?.value
        }
        #expect(await listCalls.current() == 3)

        #expect(viewModel.questionCards[0].status() == .cancelled)
    }

    @Test @MainActor func `question refresh stops after bounded retries`() async {
        let listCalls = AsyncCounter()
        let transport = TestChatTransport(
            historyResponses: [],
            listQuestionsHook: {
                _ = await listCalls.increment()
                throw GatewayResponseError(
                    method: "question.list",
                    code: "UNAVAILABLE",
                    message: "retry",
                    details: nil)
            })
        let viewModel = OpenClawChatViewModel(sessionKey: "main", transport: transport)
        viewModel.questionRefreshRetryDelaysMs = [0, 0, 0]

        await viewModel.refreshQuestions()
        for _ in viewModel.questionRefreshRetryDelaysMs {
            await viewModel.questionRefreshRetryTask?.value
        }

        #expect(await listCalls.current() == 4)
        #expect(viewModel.questionRefreshRetryTask == nil)
    }

    @Test @MainActor func `live question expiry advances to valid answer`() async throws {
        let sent = Mutex<[String]>([])
        let transport = TestChatTransport(
            historyResponses: [],
            listQuestionsHook: { [chatQuestionRecord(id: "next")] },
            resolveQuestionHook: { id, answers, _ in
                sent.withLock { $0.append(id) }
                #expect(answers == ["choice": ["Two"]])
                return QuestionAnswers(answers: ["choice": AnyCodable(["Two"])])
            })
        let model = OpenClawChatViewModel(sessionKey: "main", transport: transport)
        defer { model.detachTransport() }
        model.upsertQuestion(chatQuestionRecord(id: "old", expiresAtMs: 3_000_000_000_000))
        model.upsertQuestion(chatQuestionRecord(id: "next"))
        let card = try #require(model.questionCards.first)
        card.toggleOption(questionID: "choice", value: "One")
        let changed = Mutex(false)
        let initial = withObservationTracking { model.liveTurn } onChange: { changed.withLock { $0 = true } }
        try #require(initial.questionID == "old")
        model.expireQuestionIfNeeded(card, at: Date(timeIntervalSince1970: 3_000_000_000))
        try #require(card.status() == .expired)
        #expect(changed.withLock { $0 })
        #expect(model.liveTurn.questionID == "next")
        let stale = await model.answerLiveQuestion(id: "old", optionNumber: 1)
        #expect(!stale)
        #expect(sent.withLock { $0.isEmpty })
        let valid = await model.answerLiveQuestion(id: "next", optionNumber: 2)
        #expect(valid)
        #expect(sent.withLock { $0 } == ["next"])
        #expect(model.liveTurn.questionID == nil)
    }

    @Test @MainActor func `live question stays visible during submission without accepting another tap`() async throws {
        let model = OpenClawChatViewModel(sessionKey: "main", transport: TestChatTransport(historyResponses: []))
        defer { model.detachTransport() }
        model.upsertQuestion(chatQuestionRecord(id: "other", sessionKey: "another"))
        model.upsertQuestion(chatQuestionRecord(id: "sending"))
        let card = try #require(model.visibleQuestionCards.first)
        card.toggleOption(questionID: "choice", value: "One")
        let initial = model.liveTurn
        try #require(initial.questionID == card.id)
        let unrelated = await model.answerLiveQuestion(id: "other", optionNumber: 1)
        #expect(!unrelated)
        try #require(card.beginSubmission() != nil)
        #expect(model.liveTurn.questionID == initial.questionID)
        #expect(model.liveTurn.questionOptions == initial.questionOptions)
        let duplicate = await model.answerLiveQuestion(id: card.id, optionNumber: 1)
        #expect(!duplicate)
        card.failSubmission("Try again")
        #expect(model.liveTurn.questionID == card.id)
        #expect(card.status() == .pending)
    }

    @Test @MainActor func `visible questions filter by current session`() {
        let viewModel = OpenClawChatViewModel(
            sessionKey: "main",
            transport: TestChatTransport(historyResponses: []))
        viewModel.upsertQuestion(chatQuestionRecord(id: "ask_main"))
        viewModel.upsertQuestion(chatQuestionRecord(id: "ask_other", sessionKey: "other"))
        viewModel.upsertQuestion(chatQuestionRecord(id: "ask_unscoped", sessionKey: nil))

        #expect(viewModel.visibleQuestionCards.map(\.id) == ["ask_main", "ask_unscoped"])
    }

    @Test @MainActor func `credential submission retains only gateway answers and sends host consent`() async throws {
        let response = Data(#"{"status":"answered","answers":{"answers":{"credential":["stored"]}}}"#.utf8)
        let transport = TestChatTransport(
            historyResponses: [],
            resolveQuestionHook: { id, answers, hosts in
                #expect(id == "ask_secret")
                #expect(answers == ["credential": ["  synthetic-value  "]])
                #expect(hosts == ["uploads.example.test", "api.example.test"])
                return try OpenClawChatGatewayPayloadCodec.decodeQuestionAnswer(response)
            })
        let viewModel = OpenClawChatViewModel(sessionKey: "main", transport: transport)
        viewModel.upsertQuestion(QuestionRecord(
            id: "ask_secret",
            questions: [.init(
                questionid: "credential",
                header: "Credential",
                question: "Provide a key",
                options: [],
                issecret: true,
                secretstore: .init(name: "TASK_TOKEN", kind: AnyCodable("secret")))],
            createdatms: 1000, expiresatms: Int.max, status: .pending))
        let model = try #require(viewModel.questionCards.first)
        model.secretStoreAllowedHostsText = "uploads.example.test,\napi.example.test"
        model.setOtherText(questionID: "credential", value: "  synthetic-value  ")
        await viewModel.submitQuestion(model)
        #expect(model.status() == .answered)
        #expect(model.otherText.isEmpty)
        let encoded = try JSONEncoder().encode(model.record.answers)
        let object = try JSONSerialization.jsonObject(with: encoded) as? [String: [String: [String]]]
        #expect(object == ["answers": ["credential": ["stored"]]])
        #expect(model.terminalSummaryText(for: model.record.questions[0]) == "Answered")
        #expect(viewModel.messages.isEmpty)
    }

    @Test @MainActor func `skip sends question cancellation and retains summary`() async {
        let cancelledIDs = AsyncStringRecorder()
        let transport = TestChatTransport(
            historyResponses: [],
            cancelQuestionHook: { id in
                await cancelledIDs.append(id)
            })
        let viewModel = OpenClawChatViewModel(sessionKey: "main", transport: transport)
        viewModel.upsertQuestion(chatQuestionRecord(id: "ask_skip"))

        await viewModel.skipQuestion(viewModel.questionCards[0])

        #expect(await cancelledIDs.current() == ["ask_skip"])
        #expect(viewModel.questionCards[0].status() == .cancelled)
        #expect(viewModel.questionCards[0].terminalSummaryText(
            for: viewModel.questionCards[0].record.questions[0]) == "Skipped")
    }

    @Test func `context usage fraction validates freshness and token bounds`() {
        func fraction(total: Int?, fresh: Bool? = true, context: Int?) -> Double? {
            OpenClawChatViewModel.chatContextUsageFraction(
                for: sessionEntry(
                    totalTokens: total,
                    totalTokensFresh: fresh,
                    contextTokens: context))
        }

        #expect(fraction(total: nil, context: 100) == nil)
        #expect(fraction(total: 25, context: nil) == nil)
        #expect(fraction(total: 25, context: 0) == nil)
        #expect(fraction(total: 25, context: -100) == nil)
        #expect(fraction(total: -1, context: 100) == nil)
        #expect(fraction(total: 25, fresh: false, context: 100) == nil)
        #expect(fraction(total: 150, context: 100) == 1)
        #expect(fraction(total: 25, fresh: nil, context: 100) == 0.25)
    }

    @Test @MainActor func `live usage is ordered monotonic and telemetry-only for advertised runs`() {
        let viewModel = OpenClawChatViewModel(
            sessionKey: "main",
            transport: TestChatTransport(historyResponses: []))
        var session = sessionEntry()
        session.hasActiveRun = true
        session.activeRunIds = ["remote-z", "remote-a"]
        viewModel.sessions = [session]
        viewModel.pendingRuns.insert("local-run")

        viewModel.handleTransportEvent(.agent(usageEvent(
            runId: "remote-a",
            outputTokens: 0,
            seq: 1)))
        #expect(viewModel.liveRunStateByRunID["remote-a"] == nil)
        viewModel.handleTransportEvent(.agent(usageEvent(
            runId: "remote-z",
            outputTokens: 12,
            seq: 1)))
        viewModel.handleTransportEvent(.agent(usageEvent(
            runId: "local-run",
            outputTokens: 4,
            seq: 1)))
        #expect(viewModel.liveUsageRunID == "local-run")
        #expect(viewModel.liveRunOutputTokens == 4)

        viewModel.handleTransportEvent(.agent(usageEvent(
            runId: "local-run",
            outputTokens: 3,
            seq: 2)))
        viewModel.handleTransportEvent(.agent(usageEvent(
            runId: "local-run",
            outputTokens: 9,
            seq: 1)))
        #expect(viewModel.liveRunOutputTokens == 4)

        viewModel.handleTransportEvent(.agent(OpenClawAgentEventPayload(
            runId: "remote-z",
            seq: 2,
            stream: "assistant",
            ts: 2,
            data: ["text": AnyCodable("must stay remote")])))
        viewModel.handleTransportEvent(.agent(OpenClawAgentEventPayload(
            runId: "remote-z",
            seq: 3,
            stream: "tool",
            ts: 3,
            data: [
                "phase": AnyCodable("start"),
                "name": AnyCodable("demo"),
                "toolCallId": AnyCodable("remote-tool"),
            ])))
        #expect(viewModel.streamingAssistantText == nil)
        #expect(viewModel.pendingToolCalls.isEmpty)
    }

    @Test @MainActor func `sequence gap invalidates incomplete advertised usage`() {
        let viewModel = OpenClawChatViewModel(
            sessionKey: "main",
            transport: TestChatTransport(historyResponses: []))
        var running = sessionEntry()
        running.hasActiveRun = true
        running.activeRunIds = ["remote-run"]
        viewModel.sessions = [running]
        viewModel.handleTransportEvent(.agent(usageEvent(
            runId: "remote-run",
            outputTokens: 12,
            seq: 1)))
        #expect(viewModel.liveRunOutputTokens == 12)

        viewModel.handleTransportEvent(.seqGap)

        #expect(viewModel.liveRunStateByRunID["remote-run"]?.sequence == 1)
        #expect(viewModel.liveRunOutputTokens == nil)
    }

    @Test @MainActor func `session switch clears advertised runs when the row is missing`() {
        let viewModel = OpenClawChatViewModel(
            sessionKey: "main",
            transport: TestChatTransport(historyResponses: []))
        var running = sessionEntry()
        running.hasActiveRun = true
        running.activeRunIds = ["remote-run"]
        viewModel.sessions = [running]
        #expect(viewModel.activeSessionRunIDs == ["remote-run"])

        viewModel.switchSession(to: "missing")

        #expect(viewModel.activeSessionRunIDs.isEmpty)
        #expect(!viewModel.hasAdvertisedLiveRun)
    }

    @Test @MainActor func `snapshot row omission clears stale exact run projection`() {
        let viewModel = OpenClawChatViewModel(
            sessionKey: "main",
            transport: TestChatTransport(historyResponses: []))
        var running = sessionEntry()
        running.hasActiveRun = true
        running.activeRunIds = ["run-stale"]
        viewModel.sessions = [running]
        #expect(viewModel.activeSessionRunIDs == ["run-stale"])

        var unavailable = sessionEntry(key: "main", updatedAt: 2)
        unavailable.hasActiveRun = true
        unavailable.activeRunIds = nil
        viewModel.sessions = [unavailable]

        #expect(viewModel.activeSessionRunIDs.isEmpty)
    }

    @Test @MainActor func `history snapshot omission clears stale exact run ids`() {
        let viewModel = OpenClawChatViewModel(
            sessionKey: "main",
            transport: TestChatTransport(historyResponses: []))
        var running = sessionEntry()
        running.hasActiveRun = true
        running.activeRunIds = ["run-stale"]
        viewModel.sessions = [running]
        let request = viewModel.beginHistoryRequest()

        #expect(viewModel.applyHistoryPayload(
            historyPayload(hasActiveRun: true, activeRunIds: nil),
            for: request,
            preservingOptimisticLocalMessages: true,
            decodedMessages: []))

        #expect(viewModel.currentSessionEntry()?.activeRunIds == nil)
        #expect(viewModel.activeSessionRunIDs.isEmpty)
    }

    @Test @MainActor func `event tombstone clears stale exact run projection`() {
        let viewModel = OpenClawChatViewModel(
            sessionKey: "main",
            transport: TestChatTransport(historyResponses: []))
        var running = sessionEntry()
        running.hasActiveRun = true
        running.activeRunIds = ["run-stale"]
        viewModel.sessions = [running]

        viewModel.handleTransportEvent(.sessionsChanged(.init(
            sessionKey: "main",
            reason: "run-progress",
            updatedAt: 2,
            hasActiveRun: true,
            activeRunIds: nil,
            activeRunIdsPresent: true)))

        #expect(viewModel.currentSessionEntry()?.activeRunIds == nil)
        #expect(viewModel.activeSessionRunIDs.isEmpty)
    }

    @Test @MainActor func `project continuation shows activity without claiming a run id`() {
        let key = "agent:main:dashboard:billing"
        let vm = OpenClawChatViewModel(sessionKey: key, transport: TestChatTransport(historyResponses: []))
        defer { vm.detachTransport() }
        vm.replaceMessages([cacheMessage(role: "user", text: "Move to Billing and review the files", timestamp: 1)])
        vm.sessions = [sessionEntry(key: key, updatedAt: 1, hasActiveRun: true, activeRunIds: ["original"])]
        vm.pendingRuns = ["original"]
        vm.handleTransportEvent(.sessionsChanged(.init(
            sessionKey: key,
            phase: "end",
            runId: "original",
            session: sessionEntry(key: key, updatedAt: 2, hasActiveRun: false, activeRunIds: []))))
        #expect(!vm.hasBlockingRunActivity)

        vm.handleTransportEvent(.sessionsChanged(.init(
            sessionKey: key,
            phase: "start",
            runId: "continuation",
            session: sessionEntry(key: key, updatedAt: 3, hasActiveRun: true),
            activeRunIdsPresent: true)))
        #expect(vm.hasBlockingRunActivity)
        #expect(vm.abortableRunIDs.isEmpty)
        #expect(vm.liveUsageRunID == nil)

        vm.handleTransportEvent(.sessionsChanged(.init(
            sessionKey: key,
            phase: "end",
            session: sessionEntry(key: key, updatedAt: 4, hasActiveRun: false, activeRunIds: []))))
        #expect(!vm.hasBlockingRunActivity)
    }

    @Test @MainActor func `lifecycle tombstone clears instead of inferring an exact run id`() {
        let viewModel = OpenClawChatViewModel(
            sessionKey: "main",
            transport: TestChatTransport(historyResponses: []))
        var running = sessionEntry()
        running.color = "red"
        running.status = "running"
        running.hasActiveRun = true
        running.activeRunIds = ["run-stale"]
        viewModel.sessions = [running]

        viewModel.handleTransportEvent(.sessionsChanged(.init(
            sessionKey: "main",
            reason: "run-progress",
            phase: "start",
            runId: "run-hidden",
            session: OpenClawChatSessionEntry(
                key: "main",
                updatedAt: 2,
                status: "running",
                hasActiveRun: true,
                activeRunIds: nil))))
        #expect(viewModel.currentSessionEntry()?.activeRunIds == ["run-stale"])
        #expect(viewModel.currentSessionEntry()?.color == "red")

        viewModel.handleTransportEvent(.sessionsChanged(.init(
            sessionKey: "main",
            reason: "run-progress",
            phase: "start",
            runId: "run-hidden",
            session: OpenClawChatSessionEntry(
                key: "main",
                updatedAt: 3,
                status: "running",
                hasActiveRun: true,
                activeRunIds: nil),
            hasActiveRun: true,
            activeRunIds: nil,
            colorPresent: true,
            activeRunIdsPresent: true)))

        #expect(viewModel.currentSessionEntry()?.activeRunIds == nil)
        #expect(viewModel.currentSessionEntry()?.color == nil)
        #expect(viewModel.activeSessionRunIDs.isEmpty)
    }

    @Test @MainActor func `session message tombstone clears stale exact run ids`() throws {
        let viewModel = OpenClawChatViewModel(
            sessionKey: "main",
            transport: TestChatTransport(historyResponses: []))
        var running = sessionEntry()
        running.hasActiveRun = true
        running.activeRunIds = ["run-stale"]
        viewModel.sessions = [running]
        let omitted = try JSONDecoder().decode(
            OpenClawSessionMessageEventPayload.self,
            from: Data(
                #"{"sessionKey":"main","hasActiveRun":true,"messageId":"message-1","message":{"role":"assistant","content":[{"type":"text","text":"working"}],"timestamp":2}}"#
                    .utf8))
        viewModel.handleTransportEvent(.sessionMessage(omitted))
        #expect(viewModel.currentSessionEntry()?.activeRunIds == ["run-stale"])

        let payload = try JSONDecoder().decode(
            OpenClawSessionMessageEventPayload.self,
            from: Data(
                #"{"sessionKey":"main","hasActiveRun":true,"activeRunIds":null,"messageId":"message-2","message":{"role":"assistant","content":[{"type":"text","text":"still working"}],"timestamp":3}}"#
                    .utf8))

        viewModel.handleTransportEvent(.sessionMessage(payload))

        #expect(viewModel.currentSessionEntry()?.activeRunIds == nil)
        #expect(viewModel.activeSessionRunIDs.isEmpty)
    }

    @Test @MainActor func `remote lifecycle merges terminal recap metadata`() {
        let viewModel = OpenClawChatViewModel(
            sessionKey: "main",
            transport: TestChatTransport(historyResponses: []))
        defer { viewModel.detachTransport() }
        var running = sessionEntry()
        running.status = "running"
        running.lastRunError = "previous failure"
        running.hasActiveRun = true
        running.activeRunIds = ["remote-run"]
        viewModel.sessions = [running]
        viewModel.handleTransportEvent(.agent(usageEvent(
            runId: "remote-run",
            outputTokens: 8,
            seq: 1)))
        viewModel.input = "next message"
        let request = viewModel.beginHistoryRequest()
        let activeHistory = historyPayload(
            inFlightRun: OpenClawChatInFlightRun(runId: "remote-run", text: "older working text"))

        viewModel.handleTransportEvent(.sessionsChanged(.init(
            sessionKey: "main",
            phase: "end",
            runId: "remote-run",
            session: OpenClawChatSessionEntry(
                key: "main",
                updatedAt: 2,
                outputTokens: 42,
                status: "done",
                hasActiveRun: false,
                activeRunIds: [],
                endedAt: 2000,
                runtimeMs: 1000))))

        let merged = viewModel.currentSessionEntry()
        #expect(merged?.status == "done")
        #expect(merged?.lastRunError == nil)
        #expect(merged?.endedAt == 2000)
        #expect(merged?.runtimeMs == 1000)
        #expect(merged?.outputTokens == 42)
        #expect(merged?.activeRunIds == [])
        #expect(viewModel.liveRunOutputTokens == nil)
        #expect(!viewModel.hasBlockingRunActivity)

        _ = viewModel.applyHistoryPayload(
            activeHistory,
            for: request,
            preservingOptimisticLocalMessages: true,
            decodedMessages: [])

        #expect(viewModel.pendingRunCount == 0)
        #expect(viewModel.streamingAssistantText == nil)
        #expect(viewModel.canSend)
    }

    @Test @MainActor func `terminal lifecycle retires matching pending run despite stale snapshot`() {
        let viewModel = OpenClawChatViewModel(
            sessionKey: "main",
            transport: TestChatTransport(historyResponses: []))
        var running = sessionEntry(key: "main", updatedAt: 20)
        running.status = "running"
        running.hasActiveRun = true
        running.activeRunIds = ["run-a", "run-b"]
        viewModel.sessions = [running]
        viewModel.pendingRuns = ["run-a", "run-b"]
        viewModel.handleTransportEvent(.agent(usageEvent(
            runId: "run-a",
            outputTokens: 5,
            seq: 1)))

        viewModel.handleTransportEvent(.sessionsChanged(.init(
            sessionKey: "main",
            phase: "end",
            runId: "run-a",
            session: OpenClawChatSessionEntry(
                key: "main",
                updatedAt: 10,
                outputTokens: 5,
                status: "done",
                hasActiveRun: false,
                activeRunIds: [],
                endedAt: 10,
                runtimeMs: 5))))

        #expect(viewModel.pendingRuns == ["run-b"])
        #expect(viewModel.liveRunStateByRunID["run-a"]?.terminal == true)
        #expect(viewModel.currentSessionEntry()?.updatedAt == 20)
        #expect(viewModel.activeSessionRunIDs == ["run-a", "run-b"])
        #expect(viewModel.liveUsageRunID == "run-b")
    }

    @Test @MainActor func `unsequenced lifecycle terminal retires a pending run`() {
        let viewModel = OpenClawChatViewModel(
            sessionKey: "main",
            transport: TestChatTransport(historyResponses: []))
        viewModel.pendingRuns.insert("legacy-run")

        viewModel.handleTransportEvent(.agent(OpenClawAgentEventPayload(
            runId: "legacy-run",
            seq: nil,
            stream: "lifecycle",
            ts: 1,
            data: ["phase": AnyCodable("end")])))

        #expect(viewModel.pendingRuns.isEmpty)
        #expect(viewModel.liveRunStateByRunID["legacy-run"]?.terminal == true)
    }

    @Test @MainActor func `unsequenced lifecycle terminal retires a nonselected advertised run`() {
        let viewModel = OpenClawChatViewModel(
            sessionKey: "main",
            transport: TestChatTransport(historyResponses: []))
        var running = sessionEntry()
        running.hasActiveRun = true
        running.activeRunIds = ["remote-a", "remote-b"]
        viewModel.sessions = [running]
        #expect(viewModel.liveUsageRunID == "remote-a")

        viewModel.handleTransportEvent(.agent(OpenClawAgentEventPayload(
            runId: "remote-b",
            seq: nil,
            stream: "lifecycle",
            ts: 1,
            data: ["phase": AnyCodable("end")])))

        #expect(viewModel.liveRunStateByRunID["remote-b"]?.terminal == true)
        #expect(viewModel.liveUsageRunID == "remote-a")
    }

    @Test @MainActor func `advertised terminal chat retires the run without clearing local work`() {
        let viewModel = OpenClawChatViewModel(
            sessionKey: "main",
            transport: TestChatTransport(historyResponses: []))
        var running = sessionEntry()
        running.hasActiveRun = true
        running.activeRunIds = ["remote-run"]
        viewModel.sessions = [running]

        viewModel.handleTransportEvent(finalChatEvent(runId: "remote-run"))

        #expect(viewModel.liveRunStateByRunID["remote-run"]?.terminal == true)
        #expect(!viewModel.hasBlockingRunActivity)
    }

    @Test @MainActor func `idless terminal chat clears boolean-only current activity`() {
        let viewModel = OpenClawChatViewModel(
            sessionKey: "main",
            transport: TestChatTransport(historyResponses: []))
        viewModel.updateActiveSessionRunWithoutChatSnapshot(true)
        #expect(viewModel.hasBlockingRunActivity)

        viewModel.handleTransportEvent(finalChatEvent(runId: nil))

        #expect(!viewModel.hasBlockingRunActivity)
    }

    @Test @MainActor func `terminal chat without run ID requires one current local owner`() {
        let viewModel = OpenClawChatViewModel(
            sessionKey: "main",
            transport: TestChatTransport(historyResponses: []))
        viewModel.pendingRuns = ["run-a", "run-b"]
        let terminal = OpenClawChatEventPayload(
            runId: nil,
            sessionKey: nil,
            state: "final",
            message: nil,
            errorMessage: nil)

        viewModel.handleTransportEvent(.chat(terminal))
        #expect(viewModel.pendingRuns == ["run-a", "run-b"])

        viewModel.clearPendingRun("run-b")
        viewModel.handleTransportEvent(.chat(terminal))
        #expect(viewModel.pendingRuns.isEmpty)
        #expect(viewModel.liveRunStateByRunID["run-a"]?.terminal == true)
    }

    @Test @MainActor func `event listener does not retain discarded view model`() async throws {
        let transport = TestChatTransport(historyResponses: [historyPayload()])
        var viewModel: OpenClawChatViewModel? = OpenClawChatViewModel(
            sessionKey: "main",
            transport: transport)
        let discardedViewModel = try weakReference(to: viewModel)
        // A disconnect proves delivery without the reconnect fan-out, whose tasks retain the model while they run.
        viewModel?.healthOK = true
        transport.emit(.health(ok: false))
        await waitForObservedState { discardedViewModel.value?.healthOK == false }

        viewModel = nil

        #expect(discardedViewModel.value == nil)
    }

    @Test func `decodes in-flight run from chat history`() throws {
        let data = #"{"sessionKey":"main","messages":[],"inFlightRun":{"runId":"run-active","text":"partial"}}"#
            .data(using: .utf8)!

        let payload = try JSONDecoder().decode(OpenClawChatHistoryPayload.self, from: data)

        #expect(payload.inFlightRun?.runId == "run-active")
        #expect(payload.inFlightRun?.text == "partial")
    }

    @Test func `decodes agent scope from chat event`() throws {
        let data = #"{"runId":"run-global","sessionKey":"global","agentId":"work","state":"delta"}"#
            .data(using: .utf8)!

        let payload = try JSONDecoder().decode(OpenClawChatEventPayload.self, from: data)

        #expect(payload.agentId == "work")
    }

    @Test @MainActor func `bootstrap adopts active history run and consumes live events`() async throws {
        let completion = AsyncCounter()
        let activeHistory = historyPayload(
            messages: [userText("keep working", at: 1)],
            inFlightRun: OpenClawChatInFlightRun(runId: "run-active", text: "partial reply"))
        let completedHistory = textHistory(userText("keep working", at: 1), assistantText("finished reply", at: 2))
        let (transport, vm) = await makeViewModel(
            historyResponses: [activeHistory],
            historyResponseHook: { _, _, _ in
                await completion.current() == 0 ? activeHistory : completedHistory
            })

        // Explicit foreground/events own these scripted replies, not eager fallback polling.
        await MainActor.run { vm.pendingRunRefreshDelaysMs = [] }
        try await loadAndWaitBootstrap(vm: vm)

        #expect(await MainActor.run { vm.pendingRunCount } == 1)
        #expect(await MainActor.run { vm.streamingAssistantText } == "partial reply")

        emitAssistantText(transport: transport, runId: "run-active", text: "newer partial")
        await waitForObservedState { vm.streamingAssistantText == "newer partial" }

        _ = await completion.increment()
        await vm.handleTransportEvent(finalChatEvent(runId: "run-active"))?.value
        #expect(vm.pendingRunCount == 0 &&
            vm.streamingAssistantText == nil &&
            vm.messages.contains { $0.content.contains { $0.text == "finished reply" } })
    }

    @Test func `adopts Codex history run without buffered text`() async throws {
        let history = historyPayload(
            inFlightRun: OpenClawChatInFlightRun(runId: "run-codex", text: ""))
        let (_, vm) = try await bootstrapped(makeViewModel(historyResponses: [history]))

        #expect(await MainActor.run { vm.pendingRunCount } == 1)
        #expect(await MainActor.run { vm.streamingAssistantText } == nil)
        #expect(await MainActor.run { !vm.canSend })
    }

    @Test @MainActor func `empty live snapshot clears the previous chat text`() {
        let viewModel = OpenClawChatViewModel(
            sessionKey: "main",
            transport: TestChatTransport(historyResponses: []))
        defer { viewModel.detachTransport() }
        for text in ["before rewrite", ""] {
            viewModel.handleTransportEvent(deltaChatEvent(
                runId: "run-rewrite",
                sessionKey: "main",
                message: assistantText(text, at: 1)))
            #expect(viewModel.streamingAssistantText == (text.isEmpty ? nil : text))
        }
        #expect(viewModel.pendingRunCount == 1)
    }

    @Test @MainActor func `foreground history refreshes adopted run snapshot`() async throws {
        let firstHistory = historyPayload(
            inFlightRun: OpenClawChatInFlightRun(runId: "run-active", text: "first partial"))
        let resumedHistory = historyPayload(
            inFlightRun: OpenClawChatInFlightRun(runId: "run-active", text: "resumed partial"))
        let historyCalls = AsyncCounter()
        let (_, vm) = await makeViewModel(
            historyResponses: [firstHistory, resumedHistory],
            requestHistoryHook: { _ in _ = await historyCalls.increment() })

        vm.load()
        await waitForObservedState { vm.pendingRunOwnerArmIDs["run-active"] != nil }
        // Isolate the foreground/event flow from periodic fallback history refreshes.
        let pendingOwner = try #require(vm.pendingRunOwnerTasks["run-active"])
        pendingOwner.cancel()
        await pendingOwner.value
        await vm.bootstrapTask?.value
        #expect(!vm.isLoading)
        #expect(vm.healthOK)
        #expect(vm.pendingRunCount == 1 && vm.streamingAssistantText == "first partial")
        await vm.resumeFromForeground().value
        #expect(await historyCalls.current() == 2)

        #expect(vm.pendingRunCount == 1 && vm.streamingAssistantText == "resumed partial")
    }

    @Test @MainActor func `a reply still running after a gap stays on screen and catches up`() async {
        let (transport, vm) = await makeViewModel(historyResponses: ["first partial", "text missed in the gap"].map {
            historyPayload(inFlightRun: OpenClawChatInFlightRun(runId: "run-active", text: $0))
        })
        vm.load()
        await vm.bootstrapTask?.value
        emitAssistantText(transport: transport, runId: "run-active", text: "live partial")
        await waitForObservedState { vm.streamingAssistantText == "live partial" }

        let cleared = Mutex(false)
        withObservationTracking { _ = vm.pendingRunCount } onChange: { cleared.withLock { $0 = true } }
        await vm.handleTransportEvent(.seqGap)?.value
        #expect(vm.streamingAssistantText == "text missed in the gap")
        #expect(vm.pendingRunCount == 1)
        #expect(!cleared.withLock { $0 })
    }

    @Test(arguments: [(true, true), (true, false), (false, true)])
    @MainActor func `recovery keeps only live updates newer than the gap`(
        arrivesDuringRecovery: Bool, carriesText: Bool) async
    {
        let gapHistory = SessionSubscribeGate()
        let gaps = AsyncCounter()
        let (transport, vm) = await makeViewModel(
            historyResponses: ["first partial", "buffered text"].map {
                historyPayload(inFlightRun: OpenClawChatInFlightRun(runId: "run-active", text: $0))
            },
            requestHistoryHook: { _ in if await gaps.current() == 1 { await gapHistory.wait() } })
        vm.pendingRunRefreshDelaysMs = []
        vm.load()
        await vm.bootstrapTask?.value
        func emitLiveUpdates() async {
            if carriesText { emitAssistantText(transport: transport, runId: "run-active", text: "live text") }
            emitToolStart(transport: transport, runId: "run-active")
            await waitForObservedState {
                !vm.pendingToolCalls.isEmpty && (!carriesText || vm.streamingAssistantText == "live text")
            }
        }
        if !arrivesDuringRecovery { await emitLiveUpdates() }

        _ = await gaps.increment()
        let recovery = vm.handleTransportEvent(.seqGap)
        await gapHistory.waitUntilBlocked()
        if arrivesDuringRecovery { await emitLiveUpdates() }
        await gapHistory.release()
        await recovery?.value

        #expect(vm.pendingRuns == ["run-active"])
        #expect(vm.streamingAssistantText == (arrivesDuringRecovery && carriesText ? "live text" : "buffered text"))
        #expect(vm.pendingToolCalls.isEmpty == !arrivesDuringRecovery)
    }

    @Test(arguments: [("run-a", false), ("run-a", true), ("run-b", false)])
    @MainActor func `a reply that writes during recovery outlives a snapshot without it`(
        liveRunID: String, historyFails: Bool) async
    {
        let gapHistory = SessionSubscribeGate()
        let gaps = AsyncCounter()
        let (transport, vm) = await makeViewModel(
            historyResponses: [
                historyPayload(inFlightRun: OpenClawChatInFlightRun(runId: "run-a", text: "before the gap")),
                historyPayload(),
            ],
            requestHistoryHook: { _ in
                guard await gaps.current() == 1 else { return }
                await gapHistory.wait()
                if historyFails { throw URLError(.badServerResponse) }
            })
        vm.pendingRunRefreshDelaysMs = []
        vm.load()
        await vm.bootstrapTask?.value
        #expect(vm.pendingRuns == ["run-a"])

        _ = await gaps.increment()
        let recovery = vm.handleTransportEvent(.seqGap)
        await gapHistory.waitUntilBlocked()
        transport.emit(deltaChatEvent(
            runId: liveRunID,
            sessionKey: "main",
            message: AnyCodable(["role": "assistant", "content": [["type": "text", "text": "still writing"]]])))
        await waitForObservedState { vm.streamingAssistantText == "still writing" }
        await gapHistory.release()
        await recovery?.value

        #expect(vm.pendingRuns == [liveRunID])
        #expect(vm.streamingAssistantText == "still writing")
        #expect(vm.errorText == (historyFails ? "Couldn’t load newer messages." : nil))
        #expect((vm.catchUpRetry(for: vm.errorText) != nil) == historyFails)
    }

    @Test(arguments: [
        ("run-a", "before before the gap", "before", "before the gap"),
        ("run-a", "before before the gap", "before before the gap and after it", nil),
        ("run-a", "Again. Again.", "Again.", "Again."),
        ("run-b", "before before the gap", "before", "before before the gap"),
        (nil, "before before the gap", "before", "before before the gap"),
    ] as [(String?, String, String, String?)], [false, true])
    @MainActor func `a snapshot without text keeps the reply until history saves it`(
        missed: (runID: String?, reply: String, text: String, expected: String?), hasQueuedMessage: Bool) async
    {
        let (missedRunID, reply, missedText, expected) = missed
        var missedRow: [String: Any] = [
            "role": "assistant",
            "content": [["type": "text", "text": missedText]],
            "timestamp": 2,
        ]
        if let missedRunID { missedRow["__openclaw"] = ["runId": missedRunID] }
        let (_, vm) = await makeViewModel(historyResponses: [
            historyPayload(inFlightRun: OpenClawChatInFlightRun(runId: "run-a", text: reply)),
            historyPayload(
                messages: [AnyCodable(missedRow)],
                inFlightRun: OpenClawChatInFlightRun(runId: "run-a", text: "")),
        ])
        vm.load()
        await vm.bootstrapTask?.value
        #expect(vm.streamingAssistantText == reply)
        if hasQueuedMessage { vm.pendingRuns.insert("queued-message") }

        for _ in 1...2 {
            await vm.handleTransportEvent(.seqGap)?.value
            #expect(vm.pendingRuns == ["run-a"])
            #expect(vm.streamingAssistantText == expected)
            #expect(vm.liveText(vm.streamingAssistantText) == expected)
        }
    }

    @Test @MainActor func `an older message with the same words does not hide the rest of a held reply`() async {
        let older = AnyCodable([
            "role": "assistant", "content": [["type": "text", "text": "Again."]], "timestamp": 1,
        ] as [String: Any])
        let saved = AnyCodable([
            "role": "assistant", "content": [["type": "text", "text": "Again."]], "timestamp": 2,
            "__openclaw": ["runId": "run-a"],
        ] as [String: Any])
        let (_, vm) = await makeViewModel(historyResponses: [
            historyPayload(
                messages: [older],
                inFlightRun: OpenClawChatInFlightRun(runId: "run-a", text: "Again. Again.")),
            historyPayload(
                messages: [older, saved],
                inFlightRun: OpenClawChatInFlightRun(runId: "run-a", text: "")),
        ])
        vm.load()
        await vm.bootstrapTask?.value

        await vm.handleTransportEvent(.seqGap)?.value

        #expect(vm.messages.map(\.workRunID) == [nil, "run-a"])
        #expect(vm.liveText(vm.streamingAssistantText) == "Again.")
    }

    @Test(arguments: [true, false])
    @MainActor func `stop during recovery reaches the reply that replaced the one on screen`(advertised: Bool) async {
        let gapHistory = SessionSubscribeGate()
        let gaps = AsyncCounter()
        let (transport, vm) = await makeViewModel(
            historyResponses: [
                historyPayload(inFlightRun: OpenClawChatInFlightRun(runId: "run-a", text: "before the gap")),
                historyPayload(inFlightRun: OpenClawChatInFlightRun(runId: "run-b", text: "")),
            ],
            requestHistoryHook: { _ in if await gaps.current() == 1 { await gapHistory.wait() } })
        vm.load()
        await vm.bootstrapTask?.value

        _ = await gaps.increment()
        let recovery = vm.handleTransportEvent(.seqGap)
        await gapHistory.waitUntilBlocked()
        _ = await gaps.increment()
        if advertised { vm.updateActiveSessionRunIDs(["run-b", "run-c"]) }
        vm.abort()
        await waitForObservedState { !vm.isAborting }
        #expect(await transport.calls.abortedRunIds == ["run-b"])
        #expect(vm.streamingAssistantText == "before the gap")
        await gapHistory.release()
        await recovery?.value
    }

    @Test @MainActor func `text that streams under the session ID during recovery stays on screen`() async {
        let gapHistory = SessionSubscribeGate()
        let gaps = AsyncCounter()
        let (transport, vm) = await makeViewModel(
            historyResponses: [historyPayload()],
            requestHistoryHook: { _ in if await gaps.current() == 1 { await gapHistory.wait() } })
        vm.load()
        await vm.bootstrapTask?.value
        emitAssistantText(transport: transport, runId: "sess-main", text: "before the gap")
        await waitForObservedState { vm.streamingAssistantText == "before the gap" }

        _ = await gaps.increment()
        let recovery = vm.handleTransportEvent(.seqGap)
        await gapHistory.waitUntilBlocked()
        emitAssistantText(transport: transport, runId: "sess-main", text: "still writing", seq: 5)
        await waitForObservedState { vm.streamingAssistantText == "still writing" }
        await gapHistory.release()
        await recovery?.value
        #expect(vm.pendingRuns.isEmpty)
        #expect(vm.streamingAssistantText == "still writing")
    }

    @Test(arguments: [true, false])
    @MainActor func `a failed catch-up in an open chat can be tried again`(hasMessages: Bool) async {
        let reads = AsyncCounter()
        let saved = AnyCodable([
            "role": "assistant", "content": [["type": "text", "text": "Saved"]], "timestamp": 1,
        ] as [String: Any])
        let (_, vm) = await makeViewModel(
            historyResponses: [historyPayload(messages: hasMessages ? [saved] : [])],
            requestHistoryHook: { _ in if await reads.increment() == 2 { throw URLError(.timedOut) } })
        vm.load()
        await vm.bootstrapTask?.value
        await vm.handleTransportEvent(.seqGap)?.value
        #expect(vm.errorText == (hasMessages ? "Couldn’t load newer messages." : "Couldn’t load this chat."))
        #expect(vm.chatLoadFailure?.reason == .timedOut)

        let retry = vm.catchUpRetry(for: vm.errorText)
        #expect((retry != nil) == hasMessages)
        guard let retry else { return }
        retry()
        await waitForObservedState { vm.chatLoadFailure == nil }
        #expect(await reads.current() == 3)
        #expect(vm.errorText == nil)
    }

    @Test(arguments: [true, false])
    @MainActor func `an open chat catches up by itself after a failed load`(hasMessages: Bool) async {
        let reads = AsyncCounter()
        let (transport, vm) = await makeViewModel(
            historyResponses: [
                hasMessages ? textHistory(assistantText("Saved reply", at: 1)) : historyPayload(),
                textHistory(assistantText("Newer reply", at: 2)),
            ],
            requestHistoryHook: { _ in
                if await (2...3).contains(reads.increment()) { throw URLError(.timedOut) }
            })
        vm.chatLoadRecoveryDelay = .milliseconds(20)
        vm.load()
        await vm.bootstrapTask?.value
        await vm.handleTransportEvent(.seqGap)?.value
        #expect(vm.chatLoadFailure != nil)
        vm.errorText = nil
        try? await Task.sleep(for: .milliseconds(100))
        #expect(await reads.current() == 2)

        transport.liveConnection.withLock { $0 = false }
        vm.setComposerPresentationActive(true)
        try? await Task.sleep(for: .milliseconds(300))
        #expect(await reads.current() == 2)

        transport.liveConnection.withLock { $0 = true }
        for _ in 0..<200 where vm.chatLoadFailure != nil {
            try? await Task.sleep(for: .milliseconds(10))
        }
        #expect(vm.chatLoadFailure == nil)
        #expect(await reads.current() == 4)
        #expect(vm.errorText == nil)
        #expect(vm.messages.last?.content.first?.text == "Newer reply")
    }

    @Test @MainActor func `catching up goes on when only live updates came back`() async {
        let phase = AsyncCounter()
        let lateReads = AsyncCounter()
        let saved = textHistory(assistantText("Saved reply", at: 1))
        let (transport, vm) = await makeViewModel(
            historyResponses: [saved, saved, textHistory(assistantText("Newer reply", at: 2))],
            requestHistoryHook: { _ in
                if await phase.current() == 2, await lateReads.increment() == 1 { throw URLError(.timedOut) }
            },
            setActiveSessionHook: { _ in if await phase.current() == 1 { throw URLError(.timedOut) } })
        vm.load()
        await vm.bootstrapTask?.value
        transport.subscriptionPage.withLock { $0 = historyPayload() }
        _ = await phase.increment()
        vm.chatLoadRecoveryDelay = .milliseconds(20)
        await vm.handleTransportEvent(.seqGap)?.value
        #expect(vm.chatLoadFailure != nil)
        #expect(vm.liveUpdatesError != nil)

        _ = await phase.increment()
        vm.setComposerPresentationActive(true)
        for _ in 0..<200 where vm.chatLoadRecovery != nil {
            try? await Task.sleep(for: .milliseconds(10))
        }
        #expect(await lateReads.current() == 2)
        #expect(vm.messages.last?.content.first?.text == "Newer reply")
    }

    @Test @MainActor func `an empty chat says why it was refused after live updates came back`() async {
        let phase = AsyncCounter()
        let (transport, vm) = await makeViewModel(
            historyResponses: [historyPayload()],
            requestHistoryHook: { _ in
                guard await phase.current() == 2 else { return }
                throw GatewayResponseError(method: "chat.history", code: "FORBIDDEN", message: "No", details: [:])
            },
            setActiveSessionHook: { _ in if await phase.current() == 1 { throw URLError(.timedOut) } })
        vm.load()
        await vm.bootstrapTask?.value
        transport.subscriptionPage.withLock { $0 = historyPayload() }
        _ = await phase.increment()
        vm.chatLoadRecoveryDelay = .milliseconds(20)
        await vm.handleTransportEvent(.seqGap)?.value
        #expect(vm.liveUpdatesError != nil)

        _ = await phase.increment()
        vm.setComposerPresentationActive(true)
        for _ in 0..<200 where vm.chatLoadRecovery != nil {
            try? await Task.sleep(for: .milliseconds(10))
        }
        #expect(vm.chatLoadRecovery == nil)
        #expect(vm.liveUpdatesError == nil)
        #expect(vm.chatLoadFailure?.reason == .unrecognized)
        #expect(vm.errorText == "Couldn’t load this chat.")
    }

    @Test(arguments: [("FORBIDDEN", false), ("UNAVAILABLE", false), ("FORBIDDEN", true)])
    @MainActor func `a refused chat is not asked for again`(code: String, afterTimeout: Bool) async throws {
        let reads = AsyncCounter()
        let (_, vm) = await makeViewModel(
            historyResponses: [textHistory(assistantText("Saved reply", at: 1))],
            requestHistoryHook: { _ in
                let read = await reads.increment()
                if read == 2, afterTimeout { throw URLError(.timedOut) }
                guard read > 1 else { return }
                throw GatewayResponseError(
                    method: "chat.history",
                    code: code,
                    message: "No",
                    details: code == "UNAVAILABLE" ? ["retryable": AnyCodable(false)] : [:])
            })
        vm.chatLoadRecoveryDelay = .milliseconds(200)
        vm.setComposerPresentationActive(true)
        vm.load()
        await vm.bootstrapTask?.value
        await vm.handleTransportEvent(.seqGap)?.value
        if afterTimeout {
            let failure = vm.chatLoadFailure
            let retry = try #require(vm.catchUpRetry(for: vm.errorText))
            retry()
            for _ in 0..<100 where vm.chatLoadFailure == failure {
                try? await Task.sleep(for: .milliseconds(1))
            }
        }
        let asked = await reads.current()
        #expect(asked == (afterTimeout ? 3 : 2))
        #expect(vm.chatLoadFailure != nil)
        #expect(vm.chatLoadRecovery == nil)
        try? await Task.sleep(for: .milliseconds(400))
        #expect(await reads.current() == asked)
    }

    @Test @MainActor func `trying again keeps a reply that started after the failure`() async throws {
        let reads = AsyncCounter()
        let (transport, vm) = await makeViewModel(
            historyResponses: [textHistory(assistantText("Saved reply", at: 1))],
            requestHistoryHook: { _ in if await reads.increment() > 1 { throw URLError(.timedOut) } })
        vm.load()
        await vm.bootstrapTask?.value
        await vm.handleTransportEvent(.seqGap)?.value
        let retry = try #require(vm.catchUpRetry(for: vm.errorText))
        var status = OpenClawChatEventPayload(
            runId: "run-b", sessionKey: "main", state: "status", message: nil, errorMessage: nil)
        status.phase = "starting_model"
        transport.emit(.chat(status))
        emitAssistantText(transport: transport, runId: "run-b", text: "new reply")
        await waitForObservedState { vm.streamingAssistantText == "new reply" }
        #expect(vm.pendingRuns == ["run-b"])

        vm.errorText = nil
        retry()
        await waitForObservedState { vm.errorText != nil }
        #expect(vm.errorText == "Couldn’t load newer messages.")
        #expect(vm.pendingRuns == ["run-b"])
        #expect(vm.streamingAssistantText == "new reply")
    }

    @Test(arguments: [true, false])
    @MainActor func `trying again reads history only once live updates are back`(attaches: Bool) async throws {
        let attach = SessionSubscribeGate()
        let failed = AsyncCounter()
        let reads = AsyncCounter()
        let (_, vm) = await makeViewModel(
            historyResponses: [textHistory(assistantText("Saved reply", at: 1))],
            requestHistoryHook: { _ in if await reads.increment() == 2 { throw URLError(.timedOut) } },
            setActiveSessionHook: { _ in
                guard await failed.current() == 1 else { return }
                await attach.wait()
                if !attaches { throw URLError(.timedOut) }
            })
        vm.load()
        await vm.bootstrapTask?.value
        await vm.handleTransportEvent(.seqGap)?.value
        #expect(await reads.current() == 2)
        let retry = try #require(vm.catchUpRetry(for: vm.errorText))

        _ = await failed.increment()
        vm.errorText = nil
        retry()
        await attach.waitUntilBlocked()
        try? await Task.sleep(for: .milliseconds(50))
        #expect(await reads.current() == 2)
        await attach.release()
        if attaches {
            await waitForObservedState { vm.chatLoadFailure == nil }
            #expect(await reads.current() == 3)
        } else {
            await waitForObservedState { vm.errorText != nil }
            #expect(vm.errorText == "Couldn’t load newer messages.")
            #expect(await reads.current() == 2)
        }
    }

    @Test @MainActor func `catching up while a sent message is unconfirmed waits for live updates`() async throws {
        let attach = SessionSubscribeGate()
        let gaps = AsyncCounter()
        let reads = AsyncCounter()
        let (transport, vm) = await makeViewModel(
            historyResponses: [textHistory(userText("Written offline", at: 1))],
            requestHistoryHook: { _ in _ = await reads.increment() },
            setActiveSessionHook: { _ in if await gaps.current() == 1 { await attach.wait() } })
        vm.load()
        await vm.bootstrapTask?.value
        #expect(await reads.current() == 1)
        let message = try #require(vm.messages.first)
        vm.outboxCommandIDsByMessageID[message.id] = "sent-offline"
        vm.outboxStatesByMessageID[message.id] = .confirming
        transport.subscriptionPage.withLock { $0 = historyPayload() }

        _ = await gaps.increment()
        let recovery = vm.handleTransportEvent(.seqGap)
        await attach.waitUntilBlocked()
        try? await Task.sleep(for: .milliseconds(50))
        #expect(await reads.current() == 1)
        await attach.release()
        await recovery?.value
        #expect(await reads.current() == 2)
    }

    @Test(arguments: [true, false])
    @MainActor func `history without live updates still offers another try`(unconfirmedSend: Bool) async throws {
        let refusing = Mutex(false)
        let (transport, vm) = await makeViewModel(
            historyResponses: [textHistory(userText("Written offline", at: 1))],
            setActiveSessionHook: { _ in if refusing.withLock({ $0 }) { throw URLError(.timedOut) } })
        vm.load()
        await vm.bootstrapTask?.value
        let message = try #require(vm.messages.first)
        if unconfirmedSend {
            vm.outboxCommandIDsByMessageID[message.id] = "sent-offline"
            vm.outboxStatesByMessageID[message.id] = .confirming
        }
        transport.subscriptionPage.withLock { $0 = textHistory(userText("Written offline", at: 1)) }

        refusing.withLock { $0 = true }
        await vm.handleTransportEvent(.seqGap)?.value
        #expect(vm.errorText == "Couldn’t load newer messages.")
        #expect(vm.messages.count == 1)

        await vm.resumeFromForeground().value
        #expect(vm.errorText == "Couldn’t load newer messages.")

        refusing.withLock { $0 = false }
        let retry = try #require(vm.catchUpRetry(for: vm.errorText))
        retry()
        await waitForObservedState { vm.chatLoadFailure == nil }
        #expect(vm.errorText == nil)
    }

    @Test @MainActor func `another try does not wait for slow questions`() async {
        let refusing = Mutex(false)
        let questions = SessionSubscribeGate()
        let (transport, vm) = await makeViewModel(
            historyResponses: [textHistory(assistantText("Saved reply", at: 1))],
            setActiveSessionHook: { _ in if refusing.withLock({ $0 }) { throw URLError(.timedOut) } },
            listQuestionsHook: {
                if refusing.withLock({ $0 }) { await questions.wait() }
                return []
            })
        vm.load()
        await vm.bootstrapTask?.value
        transport.subscriptionPage.withLock { $0 = textHistory(assistantText("Saved reply", at: 1)) }

        refusing.withLock { $0 = true }
        let recovery = vm.handleTransportEvent(.seqGap)
        await questions.waitUntilBlocked()
        for _ in 0..<200 where vm.chatLoadFailure == nil {
            try? await Task.sleep(for: .milliseconds(5))
        }
        #expect(vm.catchUpRetry(for: vm.errorText) != nil)
        await questions.release()
        await recovery?.value
        #expect(vm.catchUpRetry(for: vm.errorText) != nil)
    }

    @Test @MainActor func `an empty chat without live updates offers another try`() async {
        let refusing = Mutex(false)
        let (transport, vm) = await makeViewModel(
            historyResponses: [historyPayload()],
            setActiveSessionHook: { _ in if refusing.withLock({ $0 }) { throw URLError(.timedOut) } })
        vm.load()
        await vm.bootstrapTask?.value
        transport.subscriptionPage.withLock { $0 = historyPayload() }

        refusing.withLock { $0 = true }
        await vm.handleTransportEvent(.seqGap)?.value
        #expect(vm.chatLoadFailure?.reason == .timedOut)
        #expect(vm.errorText == "Couldn’t load this chat.")

        vm.refresh()
        await vm.bootstrapTask?.value
        #expect(vm.chatLoadFailure?.reason == .timedOut)
        #expect(vm.errorText == "Couldn’t load this chat.")

        refusing.withLock { $0 = false }
        vm.refresh()
        await vm.bootstrapTask?.value
        #expect(vm.chatLoadFailure == nil)
        #expect(vm.errorText == nil)
    }

    @Test @MainActor func `a gap drops confirmed tool edits so another device's change shows`() async throws {
        let (transport, vm) = await makeViewModel(
            historyResponses: [historyPayload()],
            sessionsResponses: composerSessions(sessionId: "sess-main"),
            composerCapabilityCatalog: OpenClawChatComposerCapabilityCatalog(
                sessionSettingsAvailable: true,
                webSearchBaseEnabled: true,
                webSearchAvailable: true,
                permissionMutationAvailable: true,
                sessionSettingsCASAvailable: true,
                toolOverrideMutationAvailable: true))
        try await loadAndWaitBootstrap(vm: vm, sessionId: "sess-main")
        await vm.loadComposerCapabilities()
        vm.toggleComposerWebSearch()
        await vm.waitForPendingSessionSettings(for: vm.currentModelPatchTarget())
        #expect(await transport.calls.sessionSettingsPatches.count == 1)
        #expect(vm.composerToolOverrides.webSearch == false)

        await vm.handleTransportEvent(.seqGap)?.value
        let index = try #require(vm.sessions.firstIndex { $0.key == "main" })
        vm.sessions[index].toolOverrides = OpenClawChatSessionToolOverrides(webSearch: true)
        #expect(vm.composerToolOverrides.webSearch == true)
    }

    @Test(arguments: [true, false])
    @MainActor func `reconnecting refreshes model access without opening the add sheet`(writableBefore: Bool) async {
        let loads = AsyncCounter()
        let refresh = SessionSubscribeGate()
        let (_, vm) = await makeViewModel(
            historyResponses: [textHistory(assistantText("Saved reply", at: 1))],
            composerCapabilityCatalogHook: { _, _ in
                let refreshing = await loads.increment() > 1
                if refreshing { await refresh.wait() }
                let writable = refreshing != writableBefore
                return OpenClawChatComposerCapabilityCatalog(
                    sessionSettingsAvailable: true,
                    modelMutationAvailable: writable,
                    effortMutationAvailable: writable,
                    verboseMutationAvailable: writable,
                    permissionMutationAvailable: true)
            })
        vm.load()
        await vm.bootstrapTask?.value
        await vm.loadComposerCapabilities()
        #expect(await loads.current() == 1)
        #expect(vm.composerModelMutationAvailable == writableBefore)
        let level = vm.thinkingLevel
        let lockReason = vm.composerPhoneEffortLockReason
        #expect((lockReason == nil) == writableBefore)

        let recovery = vm.handleTransportEvent(.seqGap)
        await refresh.waitUntilBlocked()
        #expect(vm.composerCapabilityControlsAvailable)
        #expect(vm.composerCapabilityMutationDisabled)
        #expect(!vm.composerModelMutationAvailable)
        #expect(!vm.composerVerboseMutationAvailable)
        vm.selectThinkingLevel("high")
        #expect(vm.thinkingLevel == level)
        #expect(vm.composerPhoneEffortLockReason == lockReason)
        await refresh.release()
        await recovery?.value
        #expect(await loads.current() == 2)
        #expect(!vm.composerCapabilityMutationDisabled)
        #expect(vm.composerModelMutationAvailable != writableBefore)
        #expect(vm.composerEffortMutationAvailable != writableBefore)
        #expect(vm.composerVerboseMutationAvailable != writableBefore)
    }

    @Test(arguments: [true, false])
    @MainActor func `an empty chat drops its failed catch-up once history loads`(unrelatedError: Bool) async {
        let reads = AsyncCounter()
        let (_, vm) = await makeViewModel(
            historyResponses: [historyPayload()],
            requestHistoryHook: { _ in if await reads.increment() == 2 { throw URLError(.badServerResponse) } })
        vm.load()
        await vm.bootstrapTask?.value
        await vm.handleTransportEvent(.seqGap)?.value
        #expect(vm.chatLoadFailure != nil)
        #expect(vm.errorText != nil)
        if unrelatedError { vm.errorText = "Sign in to use this model" }

        await vm.handleTransportEvent(.seqGap)?.value
        #expect(vm.chatLoadFailure == nil)
        #expect(vm.errorText == (unrelatedError ? "Sign in to use this model" : nil))
    }

    @Test @MainActor func `a read from before the gap does not end the reply on screen`() async {
        let oldRead = SessionSubscribeGate()
        let gapRead = SessionSubscribeGate()
        let reads = AsyncCounter()
        let (_, vm) = await makeViewModel(
            historyResponses: [
                historyPayload(inFlightRun: OpenClawChatInFlightRun(runId: "run-a", text: "before the gap")),
                historyPayload(),
                historyPayload(inFlightRun: OpenClawChatInFlightRun(runId: "run-a", text: "caught up")),
            ],
            requestHistoryHook: { _ in
                switch await reads.increment() {
                case 2: await oldRead.wait()
                case 3: await gapRead.wait()
                default: break
                }
            })
        vm.load()
        await vm.bootstrapTask?.value
        let refresh = Task { await vm.refreshHistoryAfterRun() }
        await oldRead.waitUntilBlocked()

        let recovery = vm.handleTransportEvent(.seqGap)
        await oldRead.release()
        await gapRead.waitUntilBlocked()
        #expect(vm.pendingRuns == ["run-a"])
        #expect(vm.streamingAssistantText == "before the gap")
        await gapRead.release()
        await recovery?.value
        _ = await refresh.value
        #expect(vm.streamingAssistantText == "caught up")
    }

    @Test @MainActor func `opening the app joins the history its subscription is already bringing`() async {
        let subscription = SessionSubscribeGate()
        let gaps = AsyncCounter()
        let reads = AsyncCounter()
        let (transport, vm) = await makeViewModel(
            historyResponses: [textHistory(assistantText("Saved reply", at: 1))],
            requestHistoryHook: { _ in _ = await reads.increment() },
            setActiveSessionHook: { _ in if await gaps.current() == 1 { await subscription.wait() } })
        vm.load()
        await vm.bootstrapTask?.value
        #expect(await reads.current() == 1)

        _ = await gaps.increment()
        transport.subscriptionPage.withLock { $0 = textHistory(assistantText("Missed reply", at: 2)) }
        let recovery = vm.handleTransportEvent(.seqGap)
        await subscription.waitUntilBlocked()
        let opening = vm.resumeFromForeground()
        try? await Task.sleep(for: .milliseconds(100))
        #expect(await reads.current() == 1)
        await subscription.release()
        await recovery?.value
        await opening.value
        #expect(await reads.current() == 1)
        #expect(vm.messages.flatMap { $0.content.compactMap(\.text) } == ["Missed reply"])
    }

    @Test @MainActor func `the next run shows its status while recovery still holds the one that ended`() async {
        let gapHistory = SessionSubscribeGate()
        let gaps = AsyncCounter()
        let (transport, vm) = await makeViewModel(
            historyResponses: [
                historyPayload(inFlightRun: OpenClawChatInFlightRun(runId: "run-a", text: "before the gap")),
                historyPayload(),
            ],
            requestHistoryHook: { _ in if await gaps.current() == 1 { await gapHistory.wait() } })
        vm.load()
        await vm.bootstrapTask?.value

        _ = await gaps.increment()
        vm.recoverAfterReconnect()
        await gapHistory.waitUntilBlocked()
        #expect(vm.streamingAssistantText == "before the gap")
        var status = OpenClawChatEventPayload(
            runId: "run-b", sessionKey: "main", state: "status", message: nil, errorMessage: nil)
        status.phase = "starting_model"
        transport.emit(.chat(status))
        await waitForObservedState { vm.pendingRuns == ["run-b"] }
        #expect(vm.runStartup?.runID == "run-b")
        await gapHistory.release()
    }

    @Test(arguments: [true, false])
    @MainActor func `a chat whose first load was cut off loads or reports after reconnecting`(succeeds: Bool) async {
        let reads = AsyncCounter()
        let (_, vm) = await makeViewModel(
            historyResponses: [textHistory(assistantText("Saved reply", at: 1))],
            requestHistoryHook: { _ in
                if await reads.increment() == 1 { throw CancellationError() }
                if !succeeds { throw URLError(.badServerResponse) }
            })
        vm.load()
        await vm.bootstrapTask?.value
        #expect(vm.messages.isEmpty)

        await vm.handleTransportEvent(.reconnected)?.value
        #expect(vm.messages.isEmpty == !succeeds)
        #expect((vm.chatLoadFailure == nil) == succeeds)
    }

    @Test(arguments: [true, false])
    @MainActor func `a reconnect that cannot catch up says so and keeps the chat`(retryable: Bool) async {
        let reads = AsyncCounter()
        let (_, vm) = await makeViewModel(
            historyResponses: [textHistory(assistantText("Saved reply", at: 1))],
            requestHistoryHook: { _ in
                let read = await reads.increment()
                guard read > 1, !retryable || read == 2 else { return }
                throw GatewayResponseError(
                    method: "chat.history",
                    code: retryable ? "UNAVAILABLE" : "INVALID_REQUEST",
                    message: "Rejected",
                    details: ["retryable": AnyCodable(retryable), "retryAfterMs": AnyCodable(1)])
            })
        vm.load()
        await vm.bootstrapTask?.value
        let rows = vm.messages.map(\.id)
        #expect(!rows.isEmpty)

        await vm.handleTransportEvent(.reconnected)?.value
        #expect((vm.chatLoadFailure == nil) == retryable)
        #expect((vm.errorText == nil) == retryable)
        #expect(vm.messages.map(\.id) == rows)
        #expect(await reads.current() == (retryable ? 3 : 2))
    }

    @Test @MainActor func `a reply that started during a gap replaces the one that ended`() async {
        let (_, vm) = await makeViewModel(historyResponses: [("run-a", "first reply"), ("run-b", "next reply")].map {
            historyPayload(inFlightRun: OpenClawChatInFlightRun(runId: $0.0, text: $0.1))
        })
        vm.load()
        await vm.bootstrapTask?.value
        #expect(vm.pendingRuns == ["run-a"])

        await vm.handleTransportEvent(.seqGap)?.value
        #expect(vm.pendingRuns == ["run-b"])
        #expect(vm.streamingAssistantText == "next reply")
    }

    @Test @MainActor func `active history retains repeated optimistic user when new row is absent`() async throws {
        let sendGate = SessionSubscribeGate()
        let now = Date().timeIntervalSince1970 * 1000
        let olderUser = userText("repeat request", at: now - 10000, idempotencyKey: "older:prompt")
        let olderAssistant = assistantText("older reply", at: now - 9000, idempotencyKey: "older:assistant")
        let existingHistory = historyPayload(messages: [olderUser, olderAssistant])
        let (_, vm) = try await bootstrapped(makeViewModel(
            historyResponses: [existingHistory],
            historyResponseHook: { _, index, sentRunIds in
                guard index > 0, let runId = sentRunIds.last else { return nil }
                return historyPayload(
                    messages: [olderUser, olderAssistant],
                    inFlightRun: OpenClawChatInFlightRun(runId: runId, text: "working"))
            },
            sendMessageHook: { runId in
                await sendGate.wait()
                return OpenClawChatSendResponse(runId: runId, status: "pending")
            }))

        let send = await sendUserMessage(vm, text: "repeat request")
        await sendGate.waitUntilBlocked()
        let optimisticID = try await MainActor.run {
            try #require(vm.messages.last(where: { $0.role == "user" })?.id)
        }

        await sendGate.release()
        await send?.value
        #expect(vm.pendingRunCount == 1 &&
            vm.messages.count(where: {
                $0.role == "user" && $0.content.first?.text == "repeat request"
            }) == 2 &&
            vm.messages.contains(where: { $0.id == optimisticID }))
    }

    @Test @MainActor func `foreground discovers run started without local ownership`() async throws {
        let idleHistory = historyPayload()
        let activeHistory = historyPayload(
            inFlightRun: OpenClawChatInFlightRun(runId: "run-external", text: "external partial"))
        let (_, vm) = try await bootstrapped(makeViewModel(historyResponses: [idleHistory, activeHistory]))
        #expect(await MainActor.run { vm.pendingRunCount } == 0)
        await vm.resumeFromForeground().value

        #expect(vm.pendingRunCount == 1 && vm.streamingAssistantText == "external partial")
    }

    @Test @MainActor func `foreground keeps active run with intermediate assistant history`() async throws {
        let idleHistory = historyPayload()
        let activeHistory = historyPayload(
            messages: [
                userText("use a tool", at: 1),
                assistantText("intermediate output", at: 2),
            ],
            inFlightRun: OpenClawChatInFlightRun(runId: "run-tool", text: "still working"))
        let (_, vm) = try await bootstrapped(makeViewModel(historyResponses: [idleHistory, activeHistory]))
        await vm.resumeFromForeground().value

        #expect(vm.pendingRunCount == 1 && vm.streamingAssistantText == "still working")
        #expect(await MainActor.run { !vm.canSend })
    }

    @Test func `active session history preserves the known pending run`() async throws {
        let now = Date().timeIntervalSince1970 * 1000
        let historyCalls = AsyncCounter()
        let userOnlyHistory = historyPayload(
            messages: [userText("quiet task", at: now)],
            hasActiveRun: true)
        let (transport, vm) = await makeViewModel(
            historyResponses: [historyPayload(), userOnlyHistory, userOnlyHistory, userOnlyHistory],
            requestHistoryHook: { _ in _ = await historyCalls.increment() },
            sendMessageStatus: "pending")
        await MainActor.run { vm.pendingRunRefreshDelaysMs = [20, 60000] }

        try await loadAndWaitBootstrap(vm: vm)
        let send = try #require(await sendUserMessage(vm, text: "quiet task"))
        await send.value
        #expect(await historyCalls.current() >= 2)
        #expect(await MainActor.run { vm.pendingRunCount == 1 })
        await historyCalls.wait { $0 >= 3 }
        #expect(await historyCalls.current() >= 3)
        #expect(await MainActor.run { vm.pendingRunCount == 1 })
        await MainActor.run { _ = vm.resumeFromForeground() }
        await historyCalls.wait { $0 >= 4 }
        #expect(await historyCalls.current() >= 4)
        #expect(await MainActor.run { vm.pendingRunCount == 1 })
        #expect(await MainActor.run { !vm.hasActiveSessionRunWithoutChatSnapshot })
        #expect(await transport.sentMessages() == ["quiet task"])

        let runId = try await waitForLastSentRunId(transport)
        let lifecycleRefresh = await vm.handleTransportEvent(.agent(OpenClawAgentEventPayload(
            runId: runId,
            seq: 3,
            stream: "lifecycle",
            ts: Int(Date().timeIntervalSince1970 * 1000),
            data: ["phase": AnyCodable("end")])))
        await lifecycleRefresh?.value
        #expect(await MainActor.run {
            vm.pendingRunCount == 0 && !vm.hasActiveSessionRunWithoutChatSnapshot
        })
    }

    @Test @MainActor func `foreground synthesizes activity when no run snapshot or local run exists`() async throws {
        let now = Date().timeIntervalSince1970 * 1000
        let historyCalls = AsyncCounter()
        let userOnlyHistory = historyPayload(
            messages: [userText("quiet task", at: now)],
            hasActiveRun: true)
        let (_, vm) = try await bootstrapped(makeViewModel(
            historyResponses: [userOnlyHistory, userOnlyHistory],
            requestHistoryHook: { _ in _ = await historyCalls.increment() }))
        #expect(await MainActor.run { vm.pendingRunCount == 0 })
        await vm.resumeFromForeground().value
        #expect(await historyCalls.current() == 2)
        #expect(await MainActor.run { vm.hasActiveSessionRunWithoutChatSnapshot })

        await vm.handleTransportEvent(sessionMessageEvent(
            sessionKey: "main",
            role: "assistant",
            text: "done",
            timestamp: now + 1,
            messageId: "msg-done",
            messageSeq: 2))?.value
        #expect(!vm.hasActiveSessionRunWithoutChatSnapshot)
    }

    @Test @MainActor func `session switch clears active session activity indicator`() async throws {
        let now = Date().timeIntervalSince1970 * 1000
        let historyCalls = AsyncCounter()
        let userOnlyHistory = historyPayload(
            messages: [userText("quiet task", at: now)],
            hasActiveRun: true)
        let (_, vm) = try await bootstrapped(makeViewModel(
            historyResponses: [userOnlyHistory, userOnlyHistory, historyPayload(sessionKey: "other")],
            requestHistoryHook: { _ in _ = await historyCalls.increment() }))
        await vm.resumeFromForeground().value
        #expect(await historyCalls.current() == 2)
        #expect(await MainActor.run { vm.hasActiveSessionRunWithoutChatSnapshot })

        await MainActor.run { vm.switchSession(to: "other") }
        await vm.bootstrapTask?.value
        #expect(await historyCalls.current() == 3)
        await MainActor.run { vm.input = "new task" }
        #expect(await MainActor.run { !vm.hasActiveSessionRunWithoutChatSnapshot })
        #expect(await MainActor.run { vm.canSend })
    }

    @Test @MainActor func `foreground clears completed run without assistant output`() async throws {
        let activeHistory = historyPayload(
            messages: [userText("quiet task", at: 1)],
            inFlightRun: OpenClawChatInFlightRun(
                runId: "run-quiet",
                text: ""))
        let completedHistory = historyPayload(
            messages: [userText("quiet task", at: 1)],
            hasActiveRun: false)
        let (_, vm) = try await bootstrapped(makeViewModel(historyResponses: [activeHistory, completedHistory]))
        #expect(await MainActor.run { vm.pendingRunCount == 1 })
        await vm.resumeFromForeground().value
        #expect(vm.pendingRunCount == 0)
        #expect(await MainActor.run { !vm.hasActiveSessionRunWithoutChatSnapshot })
    }

    @Test @MainActor func `foreground active session with answered chat does not show activity indicator`() async throws {
        let answeredHistory = historyPayload(
            messages: [
                userText("done", at: 1),
                assistantText("finished", at: 2),
            ],
            hasActiveRun: true)
        let (_, vm) = try await bootstrapped(makeViewModel(historyResponses: [historyPayload(), answeredHistory]))
        await vm.resumeFromForeground().value
        #expect(vm.messages.count == 2)

        #expect(await MainActor.run { vm.pendingRunCount == 0 })
        #expect(await MainActor.run { !vm.hasActiveSessionRunWithoutChatSnapshot })
    }

    @Test @MainActor func `foreground missing snapshot does not clear an in-flight send`() async throws {
        let sendGate = SessionSubscribeGate()
        let historyCalls = AsyncCounter()
        let activeHistory = historyPayload(
            inFlightRun: OpenClawChatInFlightRun(runId: "run-active", text: "accepted"))
        let (_, vm) = try await bootstrapped(makeViewModel(
            historyResponses: [historyPayload(), historyPayload(), activeHistory],
            requestHistoryHook: { _ in _ = await historyCalls.increment() },
            sendMessageHook: { _ in
                await sendGate.wait()
                return OpenClawChatSendResponse(runId: "run-active", status: "pending")
            }))
        let send = await sendUserMessage(vm, text: "send while resuming")
        await sendGate.waitUntilBlocked()
        #expect(vm.isSending && vm.pendingRunCount == 1)
        await vm.resumeFromForeground().value
        #expect(await historyCalls.current() == 2)
        #expect(await MainActor.run { vm.pendingRunCount == 1 })

        await sendGate.release()
        await send?.value
        #expect(!vm.isSending && vm.pendingRunCount == 1 && vm.streamingAssistantText == "accepted")
    }

    @Test @MainActor func `post-send history keeps active run with intermediate assistant output`() async throws {
        let activeHistory = historyPayload(
            messages: [assistantText("intermediate", at: 2)],
            inFlightRun: OpenClawChatInFlightRun(runId: "run-active", text: "working"))
        let (_, vm) = try await bootstrapped(makeViewModel(
            historyResponses: [historyPayload(), activeHistory],
            sendMessageHook: { _ in
                OpenClawChatSendResponse(runId: "run-active", status: "pending")
            }))
        let send = await sendUserMessage(vm, text: "do work")
        await send?.value
        #expect(vm.pendingRunCount == 1 && vm.streamingAssistantText == "working")
    }

    @Test @MainActor func `legacy history omission does not clear pending run`() async throws {
        let legacyHistory = historyPayload(supportsActiveRunState: false)
        let fallbackHistory = historyPayload(
            sessionId: "sess-main-fallback",
            supportsActiveRunState: false)
        let (_, vm) = await makeViewModel(
            historyResponses: [legacyHistory, legacyHistory, fallbackHistory],
            sendMessageStatus: "pending")
        await MainActor.run { vm.pendingRunRefreshDelaysMs = [20, 60000] }

        try await loadAndWaitBootstrap(vm: vm)
        let send = await sendUserMessage(vm, text: "legacy gateway")
        await send?.value
        #expect(!vm.isSending && vm.pendingRunCount == 1)
        await waitForObservedState { vm.sessionId == "sess-main-fallback" }
        #expect(await MainActor.run { vm.pendingRunCount == 1 })
    }

    @Test func `external delta does not replace owned run`() async throws {
        let (transport, vm) = try await bootstrapped(makeViewModel(
            sendMessageStatus: "pending"))
        let send = try #require(await sendUserMessage(vm, text: "local work"))
        await send.value
        let runId = try await waitForLastSentRunId(transport)
        #expect(await MainActor.run { vm.pendingRunCount == 1 })

        transport.emit(
            deltaChatEvent(runId: "other-run", sessionKey: "main", message: assistantText("other output", at: 2)))
        try await Task.sleep(for: .milliseconds(50))
        #expect(await MainActor.run { vm.streamingAssistantText == nil })

        emitAssistantText(transport: transport, runId: runId, text: "local output")
        await waitForObservedState { vm.streamingAssistantText == "local output" }
    }

    @Test @MainActor func `live chat delta owns run while bootstrap history is pending`() async throws {
        let historyGate = AsyncGate()
        let historyCalls = AsyncCounter()
        let staleHistory = historyPayload(
            messages: [
                userText("older", at: 1),
                assistantText("same reply", at: 2),
                userText("current", at: 3),
            ],
            inFlightRun: OpenClawChatInFlightRun(runId: "run-stale", text: "stale partial"))
        let (_, vm) = await makeViewModel(
            historyResponses: [staleHistory],
            requestHistoryHook: { _ in
                _ = await historyCalls.increment()
                await historyGate.wait()
            })

        await MainActor.run { vm.load() }
        await historyCalls.wait { $0 >= 1 }
        #expect(await historyCalls.current() == 1)
        await vm.handleTransportEvent(
            deltaChatEvent(runId: "run-live", sessionKey: "main", message: assistantText("live partial", at: 1)))?.value

        #expect(vm.pendingRunCount == 1 && vm.streamingAssistantText == "live partial")
        // Isolate the bootstrap/event flow from periodic fallback history refreshes.
        let pendingOwner = try #require(vm.pendingRunOwnerTasks["run-live"])
        pendingOwner.cancel()
        await pendingOwner.value
        await historyGate.open()
        await vm.bootstrapTask?.value
        #expect(vm.healthOK)
        #expect(await MainActor.run { vm.pendingRunCount } == 1)
        #expect(await MainActor.run { vm.streamingAssistantText } == "live partial")

        await vm.handleTransportEvent(
            finalChatEvent(
                runId: "run-live",
                message: assistantText("same reply", at: 4)))?.value
        #expect(vm.messages.count { $0.content.first?.text == "same reply" } == 2)
    }

    @Test @MainActor func `opening history says what woke a reply whose text arrived first`() async throws {
        let historyGate = AsyncGate()
        let historyCalls = AsyncCounter()
        let start = OpenClawAgentEventPayload(
            runId: "run-live",
            seq: 1,
            stream: "lifecycle",
            ts: 1000,
            data: ["phase": AnyCodable("start"), "continuation": AnyCodable(["source": "exec"])])
        let (_, vm) = await makeViewModel(
            historyResponses: [historyPayload(
                messages: [userText("current", at: 1)],
                inFlightRun: OpenClawChatInFlightRun(runId: "run-live", text: "live", events: [start]))],
            requestHistoryHook: { _ in
                _ = await historyCalls.increment()
                await historyGate.wait()
            })

        vm.load()
        await historyCalls.wait { $0 >= 1 }
        await vm.handleTransportEvent(
            deltaChatEvent(runId: "run-live", sessionKey: "main", message: assistantText("live partial", at: 1)))?.value
        let pendingOwner = try #require(vm.pendingRunOwnerTasks["run-live"])
        pendingOwner.cancel()
        await pendingOwner.value
        await historyGate.open()
        await vm.bootstrapTask?.value
        #expect(vm.liveWake?.source == "exec")
        #expect(vm.streamingAssistantText == "live partial")
    }

    @Test @MainActor func `global chat delta adopts only selected agent run`() async throws {
        let bareGlobalMatches = await MainActor.run {
            (
                OpenClawChatViewModel.matchesCurrentSessionKey(
                    incoming: "global",
                    agentId: "work",
                    current: "global",
                    mainSessionKey: "main",
                    activeAgentId: "main"),
                OpenClawChatViewModel.matchesCurrentSessionKey(
                    incoming: "global",
                    agentId: "main",
                    current: "global",
                    mainSessionKey: "main",
                    activeAgentId: "main"))
        }
        #expect(!bareGlobalMatches.0)
        #expect(bareGlobalMatches.1)
        #expect(await MainActor.run {
            !OpenClawChatViewModel.matchesCurrentSessionKey(
                incoming: "global",
                agentId: "work",
                current: "global",
                mainSessionKey: "main")
        })
        #expect(await MainActor.run {
            OpenClawChatViewModel.matchesCurrentSessionKey(
                incoming: "global",
                current: "global",
                mainSessionKey: "main",
                activeAgentId: "main")
        })
        #expect(await MainActor.run {
            OpenClawChatViewModel.matchesCurrentSessionKey(
                incoming: "global",
                current: "global",
                mainSessionKey: "main",
                activeAgentId: "work")
        })
        let globalAliasMatches = await MainActor.run {
            (
                OpenClawChatViewModel.matchesCurrentSessionKey(
                    incoming: "global",
                    agentId: "work",
                    current: "main",
                    mainSessionKey: "global",
                    activeAgentId: "main"),
                OpenClawChatViewModel.matchesCurrentSessionKey(
                    incoming: "global",
                    agentId: "main",
                    current: "main",
                    mainSessionKey: "global",
                    activeAgentId: "main"))
        }
        #expect(!globalAliasMatches.0)
        #expect(globalAliasMatches.1)
        #expect(await MainActor.run {
            !OpenClawChatViewModel.matchesCurrentSessionKey(
                incoming: "main",
                agentId: "work",
                current: "global",
                mainSessionKey: "global",
                activeAgentId: "main")
        })
        #expect(await MainActor.run {
            !OpenClawChatViewModel.matchesCurrentSessionKey(
                incoming: "global",
                current: "global",
                mainSessionKey: "main")
        })

        let (_, vm) = try await bootstrapped(makeViewModel(
            sessionKey: "global",
            activeAgentId: "work",
            historyResponses: [historyPayload(sessionKey: "global")]))

        await vm.handleTransportEvent(
            deltaChatEvent(
                runId: "run-other",
                sessionKey: "global",
                agentId: "main",
                message: assistantText("wrong agent", at: 1)))?.value
        #expect(await MainActor.run { vm.pendingRunCount } == 0)

        await vm.handleTransportEvent(
            deltaChatEvent(
                runId: "run-work",
                sessionKey: "global",
                agentId: "work",
                message: assistantText("selected agent", at: 2)))?.value
        #expect(vm.pendingRunCount == 1 && vm.streamingAssistantText == "selected agent")

        let (_, lateVM) = await makeViewModel(
            sessionKey: "global",
            historyResponses: [historyPayload(sessionKey: "global")])
        try await loadAndWaitBootstrap(vm: lateVM)
        await lateVM.handleTransportEvent(
            deltaChatEvent(
                runId: "run-late",
                sessionKey: "global",
                agentId: "work",
                message: assistantText("late identity", at: 3)))?.value
        #expect(await MainActor.run { lateVM.pendingRunCount == 0 })
        await MainActor.run { lateVM.syncActiveAgentId("work") }
        await lateVM.handleTransportEvent(
            deltaChatEvent(
                runId: "run-late",
                sessionKey: "global",
                agentId: "work",
                message: assistantText("late identity", at: 3)))?.value
        #expect(lateVM.pendingRunCount == 1)
    }

    @Test @MainActor func `global session changes reconcile nested digest ownership`() async {
        let (_, vm) = await makeViewModel(
            sessionKey: "global",
            activeAgentId: "work",
            historyResponses: [])
        var selected = sessionEntry(key: "global", updatedAt: 100)
        selected.status = "running"
        selected.hasActiveRun = true
        selected.activeRunIds = ["run-work"]
        selected.observerDigest = OpenClawChatSessionObserverDigest(
            agentId: "work",
            runId: "run-work",
            revision: 2,
            updatedAt: 200,
            headline: "Selected owner",
            health: "on-track")
        vm.sessions = [selected]

        vm.handleTransportEvent(.sessionsChanged(.init(
            sessionKey: "global",
            agentId: "work",
            updatedAt: 900,
            observerDigest: OpenClawChatSessionObserverDigest(
                agentId: "main",
                runId: "run-work",
                revision: 9,
                updatedAt: 900,
                headline: "Foreign owner",
                health: "stuck"),
            status: "running",
            hasActiveRun: true,
            activeRunIds: ["run-work"])))

        #expect(vm.sessions[0].observerDigest?.agentId == "work")
        #expect(vm.sessions[0].observerDigest?.headline == "Selected owner")
        #expect(vm.sessions[0].activeRunIds == ["run-work"])
        #expect(vm.sessions[0].updatedAt == 900)

        vm.handleTransportEvent(.sessionsChanged(.init(
            sessionKey: "global",
            agentId: "work",
            updatedAt: 1000,
            observerDigest: OpenClawChatSessionObserverDigest(
                runId: "run-work",
                revision: 10,
                updatedAt: 1000,
                headline: "Legacy selected owner",
                health: "on-track"),
            status: "running",
            hasActiveRun: true,
            activeRunIds: ["run-work"])))

        #expect(vm.sessions[0].observerDigest?.agentId == "work")
        #expect(vm.sessions[0].observerDigest?.headline == "Legacy selected owner")
        #expect(vm.sessions[0].updatedAt == 1000)
    }

    @Test @MainActor func `global agent switch clears previous run ownership`() async throws {
        let (_, vm) = try await bootstrapped(makeViewModel(
            sessionKey: "global",
            activeAgentId: "main",
            historyResponses: [
                historyPayload(sessionKey: "global"),
                historyPayload(sessionKey: "global"),
            ]))

        await vm.handleTransportEvent(
            deltaChatEvent(
                runId: "run-main",
                sessionKey: "global",
                agentId: "main",
                message: assistantText("old partial", at: 1)))?.value
        #expect(vm.pendingRunCount == 1 && vm.streamingAssistantText == "old partial")

        await MainActor.run { vm.syncActiveAgentId("work") }

        #expect(await MainActor.run { vm.pendingRunCount } == 0)
        #expect(await MainActor.run { vm.streamingAssistantText } == nil)
        #expect(await MainActor.run { vm.messages.isEmpty })
    }

    @Test func `live send binds the captured agent and routing contract`() async throws {
        let contract = "per-sender|main|reviewer"
        let (transport, vm) = try await bootstrapped(makeViewModel(
            activeAgentId: "reviewer",
            historyResponses: [historyPayload(), historyPayload()],
            sessionRoutingContract: contract))

        #expect(await vm.localSendRevision == 0)
        await sendUserMessage(vm, text: "route safely")
        _ = try await waitForLastSentRunId(transport)
        #expect(await vm.localSendRevision == 1)

        #expect(await transport.calls.sentAgentIDs == ["reviewer"])
        #expect(await transport.calls.sentRoutingContracts == [contract])
    }

    @Test @MainActor func `alias routing contract change restarts bootstrap`() async throws {
        let historyCalls = AsyncCounter()
        let oldHistory = textHistory(assistantText("old route", at: 1))
        let newHistory = textHistory(assistantText("new route", at: 2))
        let (_, vm) = try await bootstrapped(makeViewModel(
            activeAgentId: "main",
            historyResponses: [oldHistory, newHistory],
            requestHistoryHook: { _ in _ = await historyCalls.increment() }))
        #expect(vm.messages.first?.content.first?.text == "old route")

        await MainActor.run {
            vm.syncDeliveryIdentity(
                activeAgentId: "work",
                sessionRoutingContract: "per-sender|work-main|work")
        }

        await vm.bootstrapTask?.value
        #expect(await historyCalls.current() == 2)
        #expect(vm.messages.first?.content.first?.text == "new route")
    }

    @Test @MainActor func `custom main routing contract change restarts bootstrap`() async throws {
        let historyCalls = AsyncCounter()
        let oldHistory = historyPayload(
            sessionKey: "agent:ops:work",
            messages: [assistantText("old scope", at: 1)])
        let newHistory = historyPayload(
            sessionKey: "agent:ops:work",
            messages: [assistantText("new scope", at: 2)])
        let (_, vm) = try await bootstrapped(makeViewModel(
            sessionKey: "agent:ops:work",
            activeAgentId: "ops",
            historyResponses: [oldHistory, newHistory],
            sessionRoutingContract: "global|work|ops",
            requestHistoryHook: { _ in _ = await historyCalls.increment() }))
        #expect(vm.messages.first?.content.first?.text == "old scope")

        await MainActor.run {
            vm.syncSessionRoutingContract("per-sender|work|ops")
        }

        await vm.bootstrapTask?.value
        #expect(await historyCalls.current() == 2)
        #expect(vm.messages.first?.content.first?.text == "new scope")
    }

    @Test @MainActor func `unscoped agent update replaces an active bootstrap`() async {
        let firstHistoryGate = SessionSubscribeGate()
        let historyCalls = AsyncCounter()
        let firstHistory = historyPayload(
            sessionKey: "Matrix:!Room:example.org",
            messages: [assistantText("old agent", at: 1)])
        let replacementHistory = historyPayload(
            sessionKey: "Matrix:!Room:example.org",
            messages: [assistantText("new agent", at: 2)])
        let (_, vm) = await makeViewModel(
            sessionKey: "Matrix:!Room:example.org",
            historyResponses: [firstHistory, replacementHistory],
            requestHistoryHook: { _ in
                let call = await historyCalls.increment()
                if call == 1 {
                    await firstHistoryGate.wait()
                }
            })

        vm.load()
        let firstBootstrap = vm.bootstrapTask
        await firstHistoryGate.waitUntilBlocked()
        #expect(await historyCalls.current() == 1)
        await MainActor.run { vm.syncActiveAgentId("work") }
        await vm.bootstrapTask?.value
        #expect(await historyCalls.current() == 2)
        #expect(!vm.isLoading && vm.messages.first?.content.first?.text == "new agent")
        await firstHistoryGate.release()
        await firstBootstrap?.value
        #expect(await MainActor.run { vm.messages.first?.content.first?.text } == "new agent")
    }

    @Test @MainActor func `intermediate session message preserves pending recovery snapshot`() async {
        let historyGate = AsyncGate()
        let historyCalls = AsyncCounter()
        let activeHistory = historyPayload(
            inFlightRun: OpenClawChatInFlightRun(runId: "run-active", text: "active partial"))
        let (_, vm) = await makeViewModel(
            historyResponses: [activeHistory],
            requestHistoryHook: { _ in
                _ = await historyCalls.increment()
                await historyGate.wait()
            })

        await MainActor.run { vm.load() }
        await historyCalls.wait { $0 >= 1 }
        #expect(await historyCalls.current() == 1)
        await vm.handleTransportEvent(sessionMessageEvent(
            sessionKey: "main",
            role: "assistant",
            text: "intermediate output",
            timestamp: 1,
            messageId: "msg-intermediate",
            messageSeq: 1))?.value
        #expect(vm.messages.contains { $0.content.first?.text == "intermediate output" })

        await historyGate.open()
        await vm.bootstrapTask?.value
        #expect(vm.pendingRunCount == 1 &&
            vm.streamingAssistantText == "active partial" &&
            vm.messages.contains { $0.content.first?.text == "intermediate output" })
    }

    @Test @MainActor func `manual refresh re-adopts active run after clearing local ownership`() async throws {
        let firstHistory = historyPayload(
            inFlightRun: OpenClawChatInFlightRun(runId: "run-active", text: "first partial"))
        let refreshedHistory = historyPayload(
            inFlightRun: OpenClawChatInFlightRun(runId: "run-active", text: "refreshed partial"))
        let (_, vm) = try await bootstrapped(makeViewModel(historyResponses: [firstHistory, refreshedHistory]))
        await MainActor.run { vm.refresh() }

        await vm.bootstrapTask?.value
        #expect(vm.pendingRunCount == 1 && vm.streamingAssistantText == "refreshed partial")
    }

    @Test @MainActor func `older history cannot replace newer run snapshot`() async throws {
        let initialHistory = historyPayload(
            inFlightRun: OpenClawChatInFlightRun(runId: "run-initial", text: "initial"))
        let (_, vm) = await makeViewModel(historyResponses: [initialHistory])
        defer { vm.detachTransport() }
        vm.pendingRunRefreshDelaysMs = []
        try await loadAndWaitBootstrap(vm: vm)

        // Equivalent foreground reads now share one transaction. Exercise the response-order
        // fence directly without requiring a duplicate wire read to bypass a blocked owner.
        let older = vm.beginHistoryRequest()
        let newer = vm.beginHistoryRequest()
        #expect(vm.applyHistoryPayload(
            historyPayload(inFlightRun: OpenClawChatInFlightRun(runId: "run-newer", text: "newer")),
            for: newer,
            preservingOptimisticLocalMessages: true,
            decodedMessages: []))
        #expect(vm.streamingAssistantText == "newer")
        #expect(!vm.applyHistoryPayload(
            historyPayload(inFlightRun: OpenClawChatInFlightRun(runId: "run-older", text: "older")),
            for: older,
            preservingOptimisticLocalMessages: true,
            decodedMessages: []))
        #expect(vm.pendingRunCount == 1)
        #expect(vm.streamingAssistantText == "newer")
    }

    @Test @MainActor func `delayed history cannot overwrite newer live run text`() async throws {
        let staleGate = SessionSubscribeGate()
        let historyCalls = AsyncCounter()
        let staleCompletions = AsyncCounter()
        let activeHistory = historyPayload(
            inFlightRun: OpenClawChatInFlightRun(runId: "run-active", text: "initial"))
        let (transport, vm) = await makeViewModel(
            historyResponses: [activeHistory],
            requestHistoryHook: { _ in _ = await historyCalls.increment() },
            historyResponseHook: { _, index, _ in
                guard index == 1 else { return nil }
                await staleGate.wait()
                _ = await staleCompletions.increment()
                return historyPayload(
                    inFlightRun: OpenClawChatInFlightRun(runId: "run-active", text: "stale"))
            })

        await MainActor.run { vm.pendingRunRefreshDelaysMs = [] }
        try await loadAndWaitBootstrap(vm: vm)
        let staleRefresh = vm.resumeFromForeground()
        await staleGate.waitUntilBlocked()
        #expect(await historyCalls.current() == 2)

        emitAssistantText(transport: transport, runId: "run-active", text: "live newer")
        await waitForObservedState { vm.streamingAssistantText == "live newer" }

        await staleGate.release()
        await staleRefresh.value
        #expect(await staleCompletions.current() == 1)
        #expect(await MainActor.run { vm.pendingRunCount } == 1)
        #expect(await MainActor.run { vm.streamingAssistantText } == "live newer")
    }

    @Test @MainActor func `stale foreground completion cannot clear newer live run`() async throws {
        let staleGate = SessionSubscribeGate()
        let historyCalls = AsyncCounter()
        let activeHistory = historyPayload(
            messages: [userText("keep going", at: 1)],
            inFlightRun: OpenClawChatInFlightRun(runId: "run-active", text: "initial"))
        let staleCompletedHistory = textHistory(userText("keep going", at: 1), assistantText("stale completion", at: 2))
        let (transport, vm) = await makeViewModel(
            historyResponses: [activeHistory],
            requestHistoryHook: { _ in _ = await historyCalls.increment() },
            historyResponseHook: { _, index, _ in
                guard index == 1 else { return nil }
                await staleGate.wait()
                return staleCompletedHistory
            })

        vm.load()
        await waitForObservedState { vm.pendingRunOwnerArmIDs["run-active"] != nil }
        // Isolate the foreground/event flow from periodic fallback history refreshes.
        let pendingOwner = try #require(vm.pendingRunOwnerTasks["run-active"])
        pendingOwner.cancel()
        await pendingOwner.value
        await vm.bootstrapTask?.value
        #expect(!vm.isLoading)
        #expect(vm.healthOK)
        let staleRefresh = vm.resumeFromForeground()
        await staleGate.waitUntilBlocked()
        #expect(await historyCalls.current() == 2)
        emitAssistantText(transport: transport, runId: "run-active", text: "live newer")
        await waitForObservedState { vm.streamingAssistantText == "live newer" }

        await staleGate.release()
        await staleRefresh.value
        #expect(vm.messages.contains { $0.content.first?.text == "stale completion" })
        #expect(await MainActor.run { vm.pendingRunCount } == 1)
        #expect(await MainActor.run { vm.streamingAssistantText } == "live newer")
    }

    @Test @MainActor func `terminal event invalidates delayed active run snapshot`() async throws {
        let staleGate = SessionSubscribeGate()
        let historyCalls = AsyncCounter()
        let staleCompletions = AsyncCounter()
        let activeHistory = historyPayload(
            inFlightRun: OpenClawChatInFlightRun(runId: "run-active", text: "working"))
        let completedHistory = textHistory(assistantText("done", at: 2))
        let (_, vm) = await makeViewModel(
            historyResponses: [activeHistory],
            requestHistoryHook: { _ in _ = await historyCalls.increment() },
            historyResponseHook: { _, index, _ in
                if index == 1 {
                    await staleGate.wait()
                    _ = await staleCompletions.increment()
                    return activeHistory
                }
                return index == 2 ? completedHistory : nil
            })

        await MainActor.run { vm.pendingRunRefreshDelaysMs = [] }
        try await loadAndWaitBootstrap(vm: vm)
        let staleRefresh = vm.resumeFromForeground()
        await staleGate.waitUntilBlocked()
        #expect(await historyCalls.current() == 2)

        let terminalRefresh = vm.handleTransportEvent(finalChatEvent(runId: "run-active"))

        // History reads share one transaction, so the terminal refresh queues behind the
        // delayed read. Release that read before awaiting the refresh.
        await staleGate.release()
        await staleRefresh.value
        await terminalRefresh?.value
        #expect(await staleCompletions.current() == 1)
        #expect(vm.messages.contains { $0.content.contains { $0.text == "done" } })
        #expect(await MainActor.run { vm.pendingRunCount } == 0)
        #expect(await MainActor.run { vm.streamingAssistantText } == nil)
    }

    @Test @MainActor func `delayed history cannot erase terminal event message`() async throws {
        let staleGate = SessionSubscribeGate()
        let historyCalls = AsyncCounter()
        let staleCompletions = AsyncCounter()
        let activeHistory = historyPayload(
            messages: [
                userText("older turn", at: 0),
                assistantText("live final", at: 0.5),
                userText("finish this", at: 1),
            ],
            inFlightRun: OpenClawChatInFlightRun(runId: "run-active", text: "working"))
        let (_, vm) = await makeViewModel(
            historyResponses: [activeHistory],
            requestHistoryHook: { _ in _ = await historyCalls.increment() },
            historyResponseHook: { _, index, _ in
                if index == 1 {
                    await staleGate.wait()
                    _ = await staleCompletions.increment()
                    return historyPayload(
                        messages: [
                            userText("older turn", at: 0),
                            assistantText("live final", at: 0.5),
                            userText("finish this", at: 1),
                        ],
                        inFlightRun: OpenClawChatInFlightRun(runId: "run-active", text: "stale"))
                }
                if index == 2 {
                    throw NSError(domain: "test", code: 1)
                }
                return nil
            })

        vm.load()
        await waitForObservedState { vm.pendingRunOwnerArmIDs["run-active"] != nil }
        // Isolate the foreground/event flow from periodic fallback history refreshes.
        let pendingOwner = try #require(vm.pendingRunOwnerTasks["run-active"])
        pendingOwner.cancel()
        await pendingOwner.value
        await vm.bootstrapTask?.value
        #expect(!vm.isLoading)
        #expect(vm.healthOK)
        let staleRefresh = vm.resumeFromForeground()
        await staleGate.waitUntilBlocked()
        #expect(await historyCalls.current() == 2)

        let terminalRefresh = vm.handleTransportEvent(
            finalChatEvent(
                runId: "run-active",
                message: assistantText("live final", at: 2)))
        #expect(vm.messages.count { $0.content.first?.text == "live final" } == 2)

        // History reads share one transaction, so the terminal refresh queues behind the
        // delayed read. Release that read before awaiting the refresh.
        await staleGate.release()
        await staleRefresh.value
        await terminalRefresh?.value
        #expect(await staleCompletions.current() == 1)
        #expect(await historyCalls.current() == 3)
        #expect(await MainActor.run { vm.messages.count { $0.content.first?.text == "live final" } == 2 })
        #expect(await MainActor.run { vm.pendingRunCount } == 0)
    }

    @Test @MainActor func `external terminal event protects current run from delayed snapshot`() async throws {
        let staleGate = SessionSubscribeGate()
        let historyCalls = AsyncCounter()
        let staleCompletions = AsyncCounter()
        let currentHistory = historyPayload(
            inFlightRun: OpenClawChatInFlightRun(runId: "run-current", text: "current"))
        let (transport, vm) = await makeViewModel(
            historyResponses: [currentHistory],
            requestHistoryHook: { _ in _ = await historyCalls.increment() },
            historyResponseHook: { _, index, _ in
                if index == 1 {
                    await staleGate.wait()
                    _ = await staleCompletions.increment()
                    return historyPayload(
                        inFlightRun: OpenClawChatInFlightRun(runId: "run-finished", text: "stale"))
                }
                if index == 2 {
                    throw NSError(domain: "test", code: 1)
                }
                return nil
            })

        vm.load()
        await waitForObservedState { vm.pendingRunOwnerArmIDs["run-current"] != nil }
        // Isolate the foreground/event flow from periodic fallback history refreshes.
        let pendingOwner = try #require(vm.pendingRunOwnerTasks["run-current"])
        pendingOwner.cancel()
        await pendingOwner.value
        await vm.bootstrapTask?.value
        #expect(!vm.isLoading)
        #expect(vm.healthOK)
        let staleRefresh = vm.resumeFromForeground()
        await staleGate.waitUntilBlocked()
        #expect(await historyCalls.current() == 2)

        let terminalRefresh = vm.handleTransportEvent(finalChatEvent(runId: "run-finished"))
        // History reads share one transaction, so the terminal refresh queues behind the
        // delayed read. Release that read before awaiting the refresh.
        await staleGate.release()
        await staleRefresh.value
        await terminalRefresh?.value
        #expect(await staleCompletions.current() == 1)
        #expect(await historyCalls.current() == 3)

        emitAssistantText(transport: transport, runId: "run-current", text: "current live")
        await waitForObservedState { vm.streamingAssistantText == "current live" }
        #expect(await MainActor.run { vm.pendingRunCount } == 1)
    }

    @Test @MainActor func `sequence gap keeps a settled run failure visible until reconnect`() async throws {
        let (_, vm) = try await bootstrapped(
            makeViewModel(historyResponses: [historyPayload(), historyPayload(), historyPayload()]))
        vm.errorText = "Couldn’t finish the reply."
        await vm.handleTransportEvent(.seqGap)?.value
        #expect(vm.errorText == "Couldn’t finish the reply.")
        await vm.handleTransportEvent(.reconnected)?.value
        #expect(vm.errorText == nil)
    }

    @Test @MainActor func `sequence gap re-adopts active run from history`() async throws {
        let initialHistory = historyPayload()
        let recoveredHistory = historyPayload(
            inFlightRun: OpenClawChatInFlightRun(runId: "run-recovered", text: "recovered partial"))
        let (_, vm) = try await bootstrapped(makeViewModel(historyResponses: [initialHistory, recoveredHistory]))
        await vm.handleTransportEvent(.seqGap)?.value

        #expect(vm.pendingRunCount == 1 && vm.streamingAssistantText == "recovered partial")
    }

    @Test func `keeps distinct idempotent user turns with identical timestamps and content`() async throws {
        let history = textHistory(
            userText("same words", at: 1, idempotencyKey: "client-a:user"),
            userText("same words", at: 1, idempotencyKey: "client-b:user"))
        let (_, vm) = try await bootstrapped(makeViewModel(historyResponses: [history]))

        #expect(await MainActor.run { vm.messages.count } == 2)
    }

    @Test func `timeline revision advances when visible history changes`() async throws {
        let history = textHistory(sessionId: "revision-session", userText("hello", at: 1))
        let (_, vm) = await makeViewModel(historyResponses: [history])
        let before = await MainActor.run { vm.timelineRevision }

        try await loadAndWaitBootstrap(vm: vm, sessionId: "revision-session")

        let after = await MainActor.run { vm.timelineRevision }
        #expect(after > before)
    }

    @Test @MainActor func `timeline revision ignores identical history refresh`() async throws {
        let message = userText("hello", at: 1)
        let firstHistory = historyPayload(sessionId: "revision-session-1", messages: [message])
        let secondHistory = historyPayload(sessionId: "revision-session-2", messages: [message])
        let (_, vm) = try await bootstrapped(
            makeViewModel(historyResponses: [firstHistory, secondHistory]),
            sessionId: "revision-session-1")
        let before = await MainActor.run { vm.timelineRevision }

        await MainActor.run { vm.refresh() }
        await vm.bootstrapTask?.value
        #expect(vm.sessionId == "revision-session-2")

        let after = await MainActor.run { vm.timelineRevision }
        #expect(after == before)
    }

    @Test func `displays error message fallback only for assistant error turns`() throws {
        func decodeMessage(role: String, stopReason: String, contentText: String? = nil) throws -> OpenClawChatMessage {
            let contentJSON = contentText.map { #"[{"type":"text","text":"\#($0)"}]"# } ?? "[]"
            let data = """
            {
              "role": "\(role)",
              "content": \(contentJSON),
              "timestamp": 1,
              "stopReason": "\(stopReason)",
              "errorMessage": "stale provider failure"
            }
            """.data(using: .utf8)!
            return try JSONDecoder().decode(OpenClawChatMessage.self, from: data)
        }

        let assistantError = try decodeMessage(role: "assistant", stopReason: "error")
        #expect(assistantError.content.isEmpty)
        #expect(
            OpenClawChatMessage.errorDisplayText(
                role: assistantError.role,
                stopReason: assistantError.stopReason,
                errorMessage: assistantError.errorMessage) == "stale provider failure")
        #expect(
            OpenClawChatMessage.displayText(
                contentText: "",
                role: assistantError.role,
                stopReason: assistantError.stopReason,
                errorMessage: assistantError.errorMessage) == "stale provider failure")

        let sentinelAssistant = try decodeMessage(
            role: "assistant",
            stopReason: "error",
            contentText: "[assistant turn failed before producing content]")
        #expect(
            OpenClawChatMessage.displayText(
                contentText: sentinelAssistant.content.compactMap(\.text).joined(separator: "\n"),
                role: sentinelAssistant.role,
                stopReason: sentinelAssistant.stopReason,
                errorMessage: sentinelAssistant.errorMessage) == "stale provider failure")

        let partialAssistant = try decodeMessage(
            role: "assistant",
            stopReason: "error",
            contentText: "partial answer")
        #expect(
            OpenClawChatMessage.displayText(
                contentText: partialAssistant.content.compactMap(\.text).joined(separator: "\n"),
                role: partialAssistant.role,
                stopReason: partialAssistant.stopReason,
                errorMessage: partialAssistant.errorMessage) == "partial answer")

        let stoppedAssistant = try decodeMessage(role: "assistant", stopReason: "stop")
        #expect(stoppedAssistant.errorMessage == "stale provider failure")
        #expect(stoppedAssistant.content.isEmpty)
        #expect(
            OpenClawChatMessage.errorDisplayText(
                role: stoppedAssistant.role,
                stopReason: stoppedAssistant.stopReason,
                errorMessage: stoppedAssistant.errorMessage) == nil)

        let toolUseAssistant = try decodeMessage(role: "assistant", stopReason: "toolUse")
        #expect(toolUseAssistant.errorMessage == "stale provider failure")
        #expect(toolUseAssistant.content.isEmpty)
        #expect(
            OpenClawChatMessage.errorDisplayText(
                role: toolUseAssistant.role,
                stopReason: toolUseAssistant.stopReason,
                errorMessage: toolUseAssistant.errorMessage) == nil)
    }

    @Test func `streams assistant and clears on final`() async throws {
        let sessionId = "sess-main"
        let history1 = historyPayload(sessionId: sessionId)
        let history2 = textHistory(
            sessionId: sessionId,
            assistantText("final answer", at: Date().timeIntervalSince1970 * 1000))

        let (transport, vm) = try await bootstrapped(makeViewModel(
            historyResponses: [history1, history2],
            sendMessageStatus: "pending"), sessionId: sessionId)
        let send = try #require(await sendUserMessage(vm))
        await send.value
        #expect(await MainActor.run { vm.pendingRunCount == 1 })
        let runId = try await waitForLastSentRunId(transport)

        emitAssistantText(transport: transport, runId: runId, text: "streaming…")

        await waitForObservedState { vm.streamingAssistantText == "streaming…" }

        emitToolStart(transport: transport, runId: runId)

        await waitForObservedState { vm.pendingToolCalls.count >= 1 }
        #expect(await MainActor.run { vm.pendingToolCalls.count == 1 })

        let finalRefresh = await vm.handleTransportEvent(
            finalChatEvent(runId: runId))

        await finalRefresh?.value
        #expect(await MainActor.run { vm.pendingRunCount == 0 })
        #expect(await MainActor.run { vm.messages.contains(where: { $0.role == "assistant" }) })
        #expect(await MainActor.run { vm.streamingAssistantText } == nil)
        #expect(await MainActor.run { vm.pendingToolCalls.isEmpty })
    }

    @Test func `dictation completion only updates its originating session`() async {
        let (_, vm) = await makeViewModel(
            historyResponses: [historyPayload(sessionKey: "other", sessionId: "sess-other")])
        await MainActor.run {
            let startingSession = vm.currentSessionSnapshot()
            vm.switchSession(to: "other")
            vm.appendDictationTranscript("belongs to main", for: startingSession)
            #expect(vm.input.isEmpty)
            vm.appendDictationTranscript("belongs to other", for: vm.currentSessionSnapshot())
            #expect(vm.input == "belongs to other")
        }
    }

    @Test func `dictation completion cannot cross a same-session agent change`() async {
        let (_, vm) = await makeViewModel(
            activeAgentId: "alpha",
            historyResponses: [historyPayload(), historyPayload()])
        await MainActor.run {
            let alphaSession = vm.currentSessionSnapshot()
            vm.syncActiveAgentId("beta")
            vm.appendDictationTranscript("belongs to alpha", for: alphaSession)
            #expect(vm.input.isEmpty)
            vm.appendDictationTranscript("belongs to beta", for: vm.currentSessionSnapshot())
            #expect(vm.input == "belongs to beta")
        }
    }

    @Test func `dictation failure only updates its originating session`() async {
        let (_, vm) = await makeViewModel(
            historyResponses: [historyPayload(sessionKey: "other", sessionId: "sess-other")])
        await MainActor.run {
            let startingSession = vm.currentSessionSnapshot()
            vm.switchSession(to: "other")
            vm.setDictationError(
                NSError(domain: "Dictation", code: 1, userInfo: [
                    NSLocalizedDescriptionKey: "stale dictation failure",
                ]),
                for: startingSession)
            #expect(vm.errorText == nil)
        }
    }

    @Test func `composer presentation owner changes when the model is replaced for the same session`() async {
        let (_, first) = await makeViewModel()
        let (_, replacement) = await makeViewModel()

        let firstOwner = await MainActor.run {
            OpenClawChatComposerPresentationOwner(viewModel: first)
        }
        let replacementOwner = await MainActor.run {
            OpenClawChatComposerPresentationOwner(viewModel: replacement)
        }

        #expect(firstOwner.session.key == replacementOwner.session.key)
        #expect(firstOwner != replacementOwner)
    }

    @Test func `composer presentation owner changes with same-session agent routing`() async {
        let (_, vm) = await makeViewModel(
            activeAgentId: "alpha",
            historyResponses: [historyPayload(), historyPayload()])

        let alphaOwner = await MainActor.run {
            OpenClawChatComposerPresentationOwner(viewModel: vm)
        }
        let betaOwner = await MainActor.run {
            vm.syncActiveAgentId("beta")
            return OpenClawChatComposerPresentationOwner(viewModel: vm)
        }

        #expect(alphaOwner.session.key == betaOwner.session.key)
        #expect(alphaOwner != betaOwner)
    }

    @Test func `camera attachment completion only updates its originating session`() async {
        let (_, vm) = await makeViewModel(
            historyResponses: [historyPayload(sessionKey: "other", sessionId: "sess-other")])
        let originalSession = await MainActor.run {
            let session = vm.currentSessionSnapshot()
            vm.switchSession(to: "other")
            return session
        }

        await vm.addImageAttachment(
            data: Data([0]),
            fileName: "stale-camera.jpg",
            mimeType: "image/jpeg",
            for: originalSession)

        #expect(await MainActor.run { vm.attachments.isEmpty })
        #expect(await MainActor.run { vm.errorText == nil })
    }

    @Test func `camera attachment completion cannot cross a same-session agent change`() async {
        let (_, vm) = await makeViewModel(
            activeAgentId: "alpha",
            historyResponses: [historyPayload(), historyPayload()])
        let alphaSession = await MainActor.run {
            let session = vm.currentSessionSnapshot()
            vm.syncActiveAgentId("beta")
            return session
        }

        await vm.addImageAttachment(
            data: Data([0]),
            fileName: "stale-camera.jpg",
            mimeType: "image/jpeg",
            for: alphaSession)

        #expect(await MainActor.run { vm.attachments.isEmpty })
        #expect(await MainActor.run { vm.errorText == nil })
    }

    @Test func `file attachment completion cannot cross a same-session agent change`() async {
        let (_, vm) = await makeViewModel(
            activeAgentId: "alpha",
            historyResponses: [historyPayload(), historyPayload()])
        let alphaSession = await MainActor.run {
            let session = vm.currentSessionSnapshot()
            vm.syncActiveAgentId("beta")
            return session
        }

        await vm.loadAttachments(
            urls: [URL(fileURLWithPath: "/does-not-exist/stale-file.jpg")],
            expectedSession: alphaSession)

        #expect(await MainActor.run { vm.attachments.isEmpty })
        #expect(await MainActor.run { vm.errorText == nil })
    }

    @Test func `attachment staging defers a same-session agent change`() async {
        let (_, vm) = await makeViewModel(
            activeAgentId: "alpha",
            historyResponses: [historyPayload(), historyPayload()])

        await MainActor.run {
            let alphaSession = vm.currentSessionSnapshot()
            vm.beginAttachmentStaging()
            vm.syncActiveAgentId("beta")
            #expect(vm.activeAgentId == "alpha")
            #expect(vm.isCurrentSession(alphaSession))

            vm.endAttachmentStaging()
            #expect(vm.activeAgentId == "beta")
            #expect(!vm.isCurrentSession(alphaSession))
        }
    }

    @Test func `balances tool activity when a terminal event clears pending calls`() async throws {
        let sessionId = "sess-main"
        let history = historyPayload(sessionId: sessionId)
        let recorder = await MainActor.run { ToolActivityRecorder() }
        let (transport, vm) = try await bootstrapped(makeViewModel(
            historyResponses: [history, history],
            sendMessageStatus: "pending",
            onToolActivity: { id, name, isActive, sessionKey in
                recorder.record(id: id, name: name, isActive: isActive, sessionKey: sessionKey)
            }), sessionId: sessionId)
        let send = try #require(await sendUserMessage(vm))
        await send.value
        let runId = try await waitForLastSentRunId(transport)

        emitToolStart(transport: transport, runId: runId)
        await recorder.waitForEventCount(1)
        #expect(await MainActor.run { recorder.events.count == 1 })

        transport.emit(finalChatEvent(runId: runId))

        await recorder.waitForEventCount(2)
        #expect(await MainActor.run { recorder.events.count == 2 })
        #expect(await MainActor.run { recorder.events } == [
            ToolActivityEvent(id: "t1", name: "demo", isActive: true, sessionKey: "main"),
            ToolActivityEvent(id: "t1", name: "demo", isActive: false, sessionKey: "main"),
        ])
    }

    @Test func `prepared item-only completion settles notifications before the run ends`() async throws {
        let sessionId = "sess-main"
        let recorder = await MainActor.run { ToolActivityRecorder() }
        let (transport, vm) = try await bootstrapped(makeViewModel(
            historyResponses: [historyPayload(sessionId: sessionId)],
            sendMessageStatus: "pending",
            onToolActivity: { id, name, isActive, sessionKey in
                recorder.record(id: id, name: name, isActive: isActive, sessionKey: sessionKey)
            }), sessionId: sessionId)
        let send = try #require(await sendUserMessage(vm))
        await send.value
        let runId = try await waitForLastSentRunId(transport)
        for (seq, id, phase, status, hidden) in [
            (2, "wait", "start", "running", true),
            (3, "work", "start", "running", false),
            (4, "work", "end", "completed", false),
        ] {
            transport.emit(.agent(OpenClawAgentEventPayload(
                runId: runId, seq: seq, stream: "item", ts: 10,
                data: [
                    "itemId": AnyCodable(id), "kind": AnyCodable("tool"),
                    "phase": AnyCodable(phase), "status": AnyCodable(status),
                    "title": AnyCodable("Check samples"),
                    "hideFromChannelProgress": AnyCodable(hidden),
                ])))
        }
        await recorder.waitForEventCount(2)
        #expect(await MainActor.run { recorder.events.count == 2 })
        #expect(await MainActor.run { recorder.events } == [
            ToolActivityEvent(id: "work", name: "Check samples", isActive: true, sessionKey: "main"),
            ToolActivityEvent(id: "work", name: "Check samples", isActive: false, sessionKey: "main"),
        ])
        #expect(await MainActor.run { vm.pendingRunCount } == 1)
        #expect(await MainActor.run { vm.pendingToolCalls.map(\.toolCallId) } == ["wait"])
        #expect(await MainActor.run { vm.toolActivities.map(\.toolCallId) } == ["wait", "work"])
    }

    @Test func `session switch ends tool activity under its original session`() async throws {
        let recorder = await MainActor.run { ToolActivityRecorder() }
        let (transport, vm) = try await bootstrapped(makeViewModel(
            historyResponses: mainAndOtherHistory(),
            sendMessageStatus: "pending",
            onToolActivity: { id, name, isActive, sessionKey in
                recorder.record(id: id, name: name, isActive: isActive, sessionKey: sessionKey)
            }), sessionId: "sess-main")
        let send = try #require(await sendUserMessage(vm))
        await send.value
        let runId = try await waitForLastSentRunId(transport)

        emitToolStart(transport: transport, runId: runId)
        await recorder.waitForEventCount(1)
        #expect(await MainActor.run { recorder.events.count == 1 })
        await MainActor.run { vm.switchSession(to: "other") }
        await recorder.waitForEventCount(2)
        #expect(await MainActor.run { recorder.events.count == 2 })

        #expect(await MainActor.run { recorder.events } == [
            ToolActivityEvent(id: "t1", name: "demo", isActive: true, sessionKey: "main"),
            ToolActivityEvent(id: "t1", name: "demo", isActive: false, sessionKey: "main"),
        ])
    }

    @Test func `renders final chat event message when history is stale`() async throws {
        let sessionId = "sess-main"
        let history = historyPayload(sessionId: sessionId)
        let (transport, vm) = try await bootstrapped(makeViewModel(
            historyResponses: [history, history],
            sendMessageStatus: "pending"), sessionId: sessionId)

        let send = try #require(await sendUserMessage(vm, text: "hello"))
        await send.value
        #expect(await MainActor.run { vm.pendingRunCount == 1 })
        let runId = try await waitForLastSentRunId(transport)

        let finalRefresh = await vm.handleTransportEvent(
            finalChatEvent(
                runId: runId,
                message: assistantText("reply from final event", at: Date().timeIntervalSince1970 * 1000)))

        await finalRefresh?.value
        #expect(await MainActor.run {
            vm.pendingRunCount == 0 &&
                vm.messages.contains { message in
                    message.role == "assistant" &&
                        message.content.contains { $0.text == "reply from final event" }
                }
        })
    }

    @Test func `duplicate final events append one provisional reply`() async throws {
        let sessionId = "sess-main"
        let history = historyPayload(sessionId: sessionId)
        let (transport, vm) = try await bootstrapped(makeViewModel(
            historyResponses: [history, history],
            sendMessageStatus: "pending"), sessionId: sessionId)
        let send = try #require(await sendUserMessage(vm, text: "hello"))
        await send.value
        let runId = try await waitForLastSentRunId(transport)
        let final = OpenClawChatEventPayload(
            runId: runId,
            sessionKey: "main",
            state: "final",
            message: assistantText("one reply", at: Date().timeIntervalSince1970 * 1000),
            errorMessage: nil)

        transport.emit(.chat(final))
        transport.emit(.chat(final))
        transport.emit(.health(ok: false))
        await waitForObservedState { !vm.healthOK }

        #expect(await MainActor.run {
            vm.messages.count(where: { message in
                message.role == "assistant" && message.content.first?.text == "one reply"
            }) == 1
        })
    }

    @Test func `provider canonical history adopts provisional final reply`() async throws {
        let sessionId = "sess-main"
        let now = Date().timeIntervalSince1970 * 1000
        let (transport, vm) = try await bootstrapped(makeViewModel(
            historyResponses: [historyPayload(sessionId: sessionId)],
            historyResponseHook: { _, index, sentRunIds in
                guard index > 0, let runId = sentRunIds.last else { return nil }
                if index == 1 {
                    return historyPayload(
                        sessionId: sessionId,
                        messages: [
                            userText("provider-bound request", at: now + 1, idempotencyKey: "\(runId):user"),
                        ],
                        inFlightRun: OpenClawChatInFlightRun(runId: runId, text: "working"))
                }
                return textHistory(
                    sessionId: sessionId,
                    userText("provider-bound request", at: now + 1, idempotencyKey: "\(runId):user"),
                    assistantText("provider-bound reply", at: now + 2, idempotencyKey: "provider-session:assistant"))
            },
            sendMessageStatus: "pending"), sessionId: sessionId)
        let send = try #require(await sendUserMessage(vm, text: "provider-bound request"))
        await send.value
        let runId = try await waitForLastSentRunId(transport)

        let finalRefresh = await vm.handleTransportEvent(
            finalChatEvent(
                runId: runId,
                message: assistantText("provider-bound reply", at: now)))

        await finalRefresh?.value
        #expect(await MainActor.run {
            vm.pendingRunCount == 0 &&
                vm.messages.count(where: { message in
                    message.role == "assistant" && message.content.first?.text == "provider-bound reply"
                }) == 1 &&
                vm.messages.contains(where: { $0.idempotencyKey == "provider-session:assistant" })
        })
    }

    @Test func `incomplete history cannot adopt older identical reply as provisional final`() async throws {
        let sessionId = "sess-main"
        let now = Date().timeIntervalSince1970 * 1000
        let olderHistory = textHistory(
            sessionId: sessionId,
            userText("older request", at: now - 2000, idempotencyKey: "older:user"),
            assistantText("same reply", at: now - 1000, idempotencyKey: "older:assistant"))
        let (transport, vm) = try await bootstrapped(makeViewModel(
            historyResponses: [olderHistory],
            historyResponseHook: { _, index, _ in index > 0 ? olderHistory : nil },
            sendMessageStatus: "pending"), sessionId: sessionId)
        let send = try #require(await sendUserMessage(vm, text: "current request"))
        await send.value
        let runId = try await waitForLastSentRunId(transport)

        let finalRefresh = await vm.handleTransportEvent(
            finalChatEvent(
                runId: runId,
                message: assistantText("same reply", at: now)))

        await finalRefresh?.value
        #expect(await MainActor.run {
            vm.pendingRunCount == 0 &&
                vm.messages.count(where: {
                    $0.role == "assistant" && $0.content.first?.text == "same reply"
                }) == 2 &&
                vm.messages.contains(where: {
                    $0.role == "user" && $0.content.first?.text == "current request"
                })
        })
    }

    @Test(arguments: [false, true])
    func `lagging history keeps a held question before its provisional final reply`(
        snapshotHasOlderHistory: Bool) async throws
    {
        let refreshGate = AsyncGate()
        let historyCount = AsyncCounter()
        let (transport, vm) = try await bootstrapped(makeViewModel(
            historyResponses: [historyPayload(), historyPayload(), historyPayload()],
            requestHistoryHook: { _ in
                // Refreshes the send and the final event start must not apply before the lagging snapshot does.
                if await historyCount.increment() > 1 { await refreshGate.wait() }
            },
            sendMessageStatus: "pending"))

        // A snapshot requested now will contain neither the question nor the answer that follow.
        let laggingRequest = await MainActor.run { vm.beginHistoryRequest() }
        let send = try #require(await sendUserMessage(vm, text: "held question"))
        let runId = try await waitForLastSentRunId(transport)
        let refresh = await vm.handleTransportEvent(
            finalChatEvent(
                runId: runId,
                message: assistantText(
                    "held answer",
                    at: Date().timeIntervalSince1970 * 1000 + 1,
                    contentId: "held-final-content")))
        #expect(await MainActor.run { vm.messages.compactMap { $0.content.first?.text } } == [
            "held question", "held answer",
        ])

        // The snapshot predates the question and the answer; it may still hold older turns, which come first.
        let older = snapshotHasOlderHistory
            ? [userText("older question", at: 1)]
            : []
        let decoded = await OpenClawChatViewModel.decodeMessages(older)
        let applied = await MainActor.run {
            vm.applyHistoryPayload(
                historyPayload(messages: older),
                for: laggingRequest,
                preservingOptimisticLocalMessages: false,
                decodedMessages: decoded)
        }
        #expect(applied)
        #expect(await MainActor.run { vm.messages.compactMap { $0.content.first?.text } } == (
            snapshotHasOlderHistory ? ["older question"] : []) + ["held question", "held answer"])

        // The queued refreshes read one after another; the gate stays open for all of them.
        await refreshGate.open()
        await send.value
        await refresh?.value
    }

    @Test func `side reply stays once under its question and out of other clients`() async throws {
        let later = historyPayload(messages: [userText("next question", at: 9_000_000_000_000)])
        let (transport, vm) = try await bootstrapped(makeViewModel(
            historyResponses: [historyPayload(), historyPayload(), historyPayload(), later],
            sendMessageStatus: "pending"))
        let send = try #require(await sendUserMessage(vm, text: "/btw what is left?"))
        let runId = try await waitForLastSentRunId(transport)

        func sideResult(_ runID: String) throws -> OpenClawChatTransportEvent {
            let payload = AnyCodable([
                "kind": AnyCodable("btw"), "runId": AnyCodable(runID), "sessionKey": AnyCodable("main"),
                "question": AnyCodable("what is left?"), "text": AnyCodable("Side answer."),
                "isError": AnyCodable(true), "ts": AnyCodable(1), "seq": AnyCodable(1),
            ])
            let frame = EventFrame(type: "event", event: "chat.side_result", payload: payload)
            #expect(OpenClawChatGatewayPayloadCodec.acceptsEvent(frame))
            return try #require(OpenClawChatGatewayPayloadCodec.event(from: frame))
        }
        try await vm.handleTransportEvent(sideResult("another-client"))
        #expect(await MainActor.run { vm.messages.compactMap { $0.content.first?.text } } == ["/btw what is left?"])
        try await vm.handleTransportEvent(sideResult(runId))
        try await vm.handleTransportEvent(sideResult(runId))
        let refresh = await vm.handleTransportEvent(finalChatEvent(runId: runId, message: nil))
        await send.value
        await refresh?.value
        #expect(await MainActor.run { vm.pendingRunCount } == 0)
        #expect(await MainActor.run { vm.messages.compactMap { $0.content.first?.text } } == [
            "/btw what is left?", "Side answer.",
        ])

        // The Gateway never saves the exchange, so a later turn's history must not drop it.
        let request = await MainActor.run { vm.beginHistoryRequest() }
        let decoded = await OpenClawChatViewModel.decodeMessages(later.messages ?? [])
        _ = await MainActor.run {
            vm.applyHistoryPayload(
                later, for: request, preservingOptimisticLocalMessages: false, decodedMessages: decoded)
        }
        #expect(await MainActor.run { vm.messages.compactMap { $0.content.first?.text } } == [
            "/btw what is left?", "Side answer.", "next question",
        ])
    }

    @Test @MainActor func `side reply does not answer or complete the main turn`() async throws {
        let question = userText("main question", at: 1000)
        let answer = assistantText("Main answer.", at: 2000)
        let unanswered = historyPayload(messages: [question])
        let (transport, vm) = try await bootstrapped(makeViewModel(
            historyResponses: [unanswered],
            sendMessageStatus: "pending"))
        let send = try #require(await sendUserMessage(vm, text: "/btw what is left?"))
        let runId = try await waitForLastSentRunId(transport)
        await send.value
        vm.handleTransportEvent(.sideResult(OpenClawChatSideResultEvent(
            runId: runId, sessionKey: "main", agentId: nil, text: "Side answer.")))
        #expect(vm.messages.compactMap { $0.content.first?.text } == [
            "main question", "/btw what is left?", "Side answer.",
        ])
        // A side reply is not a final waiting for history, which would hold the main run's narration open.
        #expect(vm.provisionalFinalMessagesByID.isEmpty)
        #expect(OpenClawChatViewModel.hasUnansweredLatestUser(in: vm.conversationMessages))
        #expect(!vm.clearPendingRunIfAssistantMessagePresent(runId: "main-run", after: 0))

        // A page without the main answer must not reject an earlier request that has it.
        let earlier = vm.beginHistoryRequest()
        let later = vm.beginHistoryRequest()
        for (request, messages) in [(later, [question]), (earlier, [question, answer])] {
            _ = await vm.applyHistoryPayload(
                historyPayload(messages: messages), for: request, preservingOptimisticLocalMessages: true,
                decodedMessages: OpenClawChatViewModel.decodeMessages(messages))
        }
        #expect(vm.messages.contains { $0.content.first?.text == "Main answer." })
        #expect(vm.messages.contains { $0.content.first?.text == "Side answer." })
    }

    @Test(arguments: [true, false])
    @MainActor func `side exchange does not split a main answer from its saved copy`(repliesFirst: Bool) async throws {
        let (transport, vm) = try await bootstrapped(makeViewModel(
            historyResponses: [historyPayload(messages: [userText("main question", at: 1000)])],
            sendMessageStatus: "pending"))
        let send = try #require(await sendUserMessage(vm, text: "/btw what is left?"))
        let runId = try await waitForLastSentRunId(transport)
        await send.value
        let sideReply = OpenClawChatTransportEvent.sideResult(OpenClawChatSideResultEvent(
            runId: runId, sessionKey: "main", agentId: nil, text: "Side answer."))
        if repliesFirst { vm.handleTransportEvent(sideReply) }

        // The live answer and its saved copy carry different timestamps and only the first names its run.
        let live = finalChatEvent(runId: "main-run", message: assistantText("Main answer.", at: 2000))
        let saved = sessionMessageEvent(
            role: "assistant", text: "Main answer.", timestamp: 3000, messageId: "saved-answer", messageSeq: 2)
        vm.handleTransportEvent(live)
        vm.handleTransportEvent(saved)
        if !repliesFirst { vm.handleTransportEvent(sideReply) }
        #expect(vm.messages.filter { $0.content.first?.text == "Main answer." }.count == 1)
        #expect(vm.messages.contains { $0.content.first?.text == "Side answer." })
    }

    @Test func `run wait returns a side reply the live event missed`() throws {
        let data = Data(#"""
        {"runId":"run-1","status":"ok","endedAt":2,
         "payloads":[{"text":"Side answer.","btw":{"question":"what is left?"},"isError":true}]}
        """#.utf8)
        #expect(try OpenClawChatGatewayPayloadCodec.decodeAgentWaitObservation(data) == .sideReply("Side answer."))
    }

    @Test func `session message adopts provisional final event reply`() async throws {
        let sessionId = "sess-main"
        let now = Date().timeIntervalSince1970 * 1000
        let finalRefreshGate = SessionSubscribeGate()
        let historyCount = AsyncCounter()
        let history = historyPayload(sessionId: sessionId)
        let (transport, vm) = try await bootstrapped(makeViewModel(
            historyResponses: [history, history],
            requestHistoryHook: { _ in
                let count = await historyCount.increment()
                if count == 2 {
                    await finalRefreshGate.wait()
                }
            },
            sendMessageStatus: "pending"), sessionId: sessionId)

        let send = try #require(await sendUserMessage(vm, text: "hello"))
        await transport.waitForState { $0.sentRunIds.count >= 1 }
        #expect(await MainActor.run { vm.pendingRunCount == 1 })
        let runId = try await waitForLastSentRunId(transport)

        let finalRefresh = await vm.handleTransportEvent(
            finalChatEvent(
                runId: runId,
                message: assistantText("dedupe me", at: now + 1, contentId: "live-final-content")))

        #expect(await MainActor.run {
            vm.messages.count(where: { msg in
                msg.role == "assistant" && msg.content.first?.text == "dedupe me"
            }) == 1
        })

        await vm.handleTransportEvent(sessionMessageEvent(
            role: "assistant",
            text: "dedupe me",
            timestamp: now + 2,
            messageId: "msg-assistant-final",
            messageSeq: 2))

        #expect(await MainActor.run {
            let matches = vm.messages.filter { msg in
                msg.role == "assistant" && msg.content.first?.text == "dedupe me"
            }
            return matches.count == 1 && matches.first?.timestamp == now + 2
        })

        await finalRefreshGate.waitUntilBlocked()
        await finalRefreshGate.release()
        await send.value
        await finalRefresh?.value
    }

    @Test func `final event does not duplicate canonical assistant session message`() async throws {
        let sessionId = "sess-main"
        let now = Date().timeIntervalSince1970 * 1000
        let finalRefreshGate = SessionSubscribeGate()
        let historyCount = AsyncCounter()
        let history = historyPayload(sessionId: sessionId)
        let (transport, vm) = try await bootstrapped(makeViewModel(
            historyResponses: [history, history],
            requestHistoryHook: { _ in
                let count = await historyCount.increment()
                if count == 2 {
                    await finalRefreshGate.wait()
                }
            },
            sendMessageStatus: "pending"), sessionId: sessionId)

        let send = try #require(await sendUserMessage(vm, text: "hello"))
        await transport.waitForState { $0.sentRunIds.count >= 1 }
        #expect(await MainActor.run { vm.pendingRunCount == 1 })
        let runId = try await waitForLastSentRunId(transport)

        await vm.handleTransportEvent(sessionMessageEvent(
            role: "assistant",
            text: "canonical first",
            timestamp: now + 2,
            messageId: "msg-assistant-first",
            messageSeq: 2))

        #expect(await MainActor.run {
            vm.messages.count(where: { msg in
                msg.role == "assistant" && msg.content.first?.text == "canonical first"
            }) == 1
        })

        let finalRefresh = await vm.handleTransportEvent(
            finalChatEvent(
                runId: runId,
                message: assistantText("canonical first", at: now + 1)))

        try await Task.sleep(nanoseconds: 50_000_000)
        #expect(await MainActor.run {
            let matches = vm.messages.filter { msg in
                msg.role == "assistant" && msg.content.first?.text == "canonical first"
            }
            return matches.count == 1 && matches.first?.timestamp == now + 2 &&
                matches.first?.workRunID == runId &&
                matches.first?.transcriptMessageID == "msg-assistant-first"
        })

        await finalRefreshGate.waitUntilBlocked()
        await finalRefreshGate.release()
        await send.value
        await finalRefresh?.value
    }

    @Test func `later identical session reply does not adopt prior turn provisional final`() async throws {
        let sessionId = "sess-main"
        let now = Date().timeIntervalSince1970 * 1000
        let history = historyPayload(sessionId: sessionId)
        let (transport, vm) = try await bootstrapped(makeViewModel(
            historyResponses: [history, history],
            sendMessageHook: { runId in
                OpenClawChatSendResponse(runId: runId, status: "pending")
            }), sessionId: sessionId)

        let firstSend = try #require(await sendUserMessage(vm, text: "first turn"))
        await firstSend.value
        #expect(await MainActor.run { vm.pendingRunCount == 1 })
        let firstRunId = try await waitForLastSentRunId(transport)
        let finalRefresh = await vm.handleTransportEvent(
            finalChatEvent(
                runId: firstRunId,
                message: assistantText("OK", at: now + 1)))

        await finalRefresh?.value
        #expect(await MainActor.run {
            vm.messages.count(where: { msg in
                msg.role == "assistant" && msg.content.first?.text == "OK"
            }) == 1
        })

        let secondSend = try #require(await sendUserMessage(vm, text: "second turn"))
        await secondSend.value
        #expect(await MainActor.run { vm.pendingRunCount == 1 })

        await vm.handleTransportEvent(sessionMessageEvent(
            role: "assistant",
            text: "OK",
            timestamp: now + 4,
            messageId: "msg-second-assistant",
            messageSeq: 4))

        #expect(await MainActor.run {
            let okReplies = vm.messages.filter { msg in
                msg.role == "assistant" && msg.content.first?.text == "OK"
            }
            return okReplies.count == 2 && vm.messages.last?.timestamp == now + 4
        })
    }

    @Test(arguments: [1, 2])
    func `superseded pending refresh preserves an in-flight run`(refreshIndex: Int) async throws {
        let historyGate = AsyncGate()
        let historyStarted = AsyncCounter()
        let now = Date().timeIntervalSince1970 * 1000 + 10000
        let (transport, vm) = await makeViewModel(
            historyResponses: [historyPayload(), historyPayload()],
            historyResponseHook: { _, index, runIds in
                guard index >= refreshIndex, let runId = runIds.last else { return nil }
                _ = await historyStarted.increment()
                await historyGate.wait()
                return historyPayload(
                    messages: [
                        userText("inspect workspace", at: now, idempotencyKey: "\(runId):user"),
                        assistantText("Let me inspect it.", at: now + 1),
                    ],
                    inFlightRun: OpenClawChatInFlightRun(runId: runId, text: "Let me inspect it."))
            },
            sendMessageStatus: "pending")
        await MainActor.run { vm.pendingRunRefreshDelaysMs = [20, 60000] }
        try await loadAndWaitBootstrap(vm: vm)
        let send = try #require(await sendUserMessage(vm, text: "inspect workspace"))
        let runId = try await waitForLastSentRunId(transport)
        await historyStarted.wait { $0 >= 1 }
        #expect(await historyStarted.current() == 1)

        emitAssistantText(transport: transport, runId: runId, text: "Here is the result so far")
        await waitForObservedState { vm.streamingAssistantText == "Here is the result so far" }
        await historyGate.open()
        await send.value
        await waitForObservedState { vm.messages.contains { $0.content.first?.text == "Let me inspect it." } }

        #expect(await MainActor.run { vm.pendingRunCount } == 1)
        #expect(await MainActor.run { vm.streamingAssistantText } == "Here is the result so far")
        await MainActor.run { vm.clearPendingRuns() }
    }

    @Test(arguments: ["agent-first", "delta-first", "delta-only"])
    @MainActor
    func `agent assistant text owns the run instead of cumulative chat buffers`(delivery: String) async throws {
        let runId = "run-streaming"
        let history = historyPayload(
            inFlightRun: delivery == "delta-only" ? nil : OpenClawChatInFlightRun(runId: runId, text: "seed"))
        let (_, vm) = try await bootstrapped(makeViewModel(historyResponses: [history]))
        defer { vm.detachTransport() }
        let agent = OpenClawChatTransportEvent.agent(OpenClawAgentEventPayload(
            runId: runId, seq: 1, stream: "assistant", ts: 1,
            data: ["text": AnyCodable("Here is the result")]))
        let delta = deltaChatEvent(
            runId: runId,
            sessionKey: "main",
            message: assistantText("Let me look first.Here is the result", at: 1))

        if delivery == "agent-first" { vm.handleTransportEvent(agent) }
        vm.handleTransportEvent(delta)
        if delivery != "agent-first" {
            #expect(vm.streamingAssistantText == "Let me look first.Here is the result")
        }
        if delivery == "delta-only" {
            #expect(vm.pendingRunCount == 1)
            return
        }
        vm.handleTransportEvent(agent)
        vm.handleTransportEvent(.agent(usageEvent(runId: runId, outputTokens: 10, seq: 2)))
        vm.handleTransportEvent(delta)
        #expect(vm.streamingAssistantText == "Here is the result")
        await vm.refreshHistoryAfterRun()
        #expect(vm.streamingAssistantText == "Here is the result")

        vm.flushPendingStreamingAssistantDisplay()
        #expect(vm.liveAssistantTextShape == "Here is the result")
        let cleared = EventFrame(type: "event", event: "chat", payload: AnyCodable([
            "runId": AnyCodable(runId), "sessionKey": AnyCodable("main"), "state": AnyCodable("delta"),
            "replace": AnyCodable(true), "deltaText": AnyCodable(""), "message": assistantText("", at: 2),
        ]))
        let event = try #require(OpenClawChatGatewayPayloadCodec.event(from: cleared))
        vm.handleTransportEvent(event)
        #expect(vm.liveAssistantTextShape == nil)
        vm.handleTransportEvent(agent)
        #expect(vm.liveAssistantTextShape == "Here is the result")
    }

    @Test @MainActor func `detached transport ignores late events and in-flight history`() async throws {
        let historyGate = AsyncGate()
        let historyStarted = AsyncCounter()
        let (transport, vm) = try await bootstrapped(makeViewModel(
            historyResponseHook: { _, index, _ in
                guard index == 1 else { return nil }
                _ = await historyStarted.increment()
                await historyGate.wait()
                return historyPayload(inFlightRun: OpenClawChatInFlightRun(runId: "retired-run", text: "stale"))
            }))
        let refresh = Task { await vm.refreshHistoryAfterRun() }
        await historyStarted.wait { $0 >= 1 }
        #expect(await historyStarted.current() == 1)
        vm.detachTransport()
        vm.detachTransport()
        let lateEvent = deltaChatEvent(runId: "retired-run", sessionKey: "main", message: assistantText("late", at: 1))
        transport.emit(lateEvent)
        // Also cover an event already dequeued when the presentation retires.
        vm.handleTransportEvent(lateEvent)
        await historyGate.open()
        let result = await refresh.value
        #expect(!result.applied)
        #expect(vm.pendingRunCount == 0)
        #expect(vm.streamingAssistantText == nil)
        #expect(vm.messages.isEmpty)
    }

    @Test func `completion wait refreshes history and clears pending run`() async throws {
        let sessionId = "sess-main"
        let now = (Date().timeIntervalSince1970 * 1000) + 10000
        let history1 = historyPayload(sessionId: sessionId)
        let history2 = historyPayload(sessionId: sessionId, messages: [])
        let history3 = textHistory(sessionId: sessionId, assistantText("completed after wait", at: now + 60000))
        let (transport, vm) = try await bootstrapped(makeViewModel(
            historyResponses: [history1, history2, history3],
            sendMessageStatus: "pending",
            waitForRunCompletionHook: { _, _ in .terminal(.completed) }), sessionId: sessionId)

        let send = try #require(await sendUserMessage(vm, text: "hello"))
        await send.value
        let completion = await MainActor.run { vm.pendingRunOwnerTasks.values.first }
        await transport.waitForState { !$0.waitCompletionRunIds.isEmpty }
        #expect(await !(transport.calls.waitCompletionRunIds).isEmpty)

        let runId = try await waitForLastSentRunId(transport)
        #expect(await transport.calls.waitCompletionRunIds == [runId])
        await completion?.value
        #expect(await MainActor.run {
            vm.pendingRunCount == 0 &&
                vm.messages.contains { message in
                    message.role == "assistant" &&
                        message.content.contains { $0.text == "completed after wait" }
                }
        })
    }

    @Test func `terminal wait keeps ownership until history becomes available`() async throws {
        let historyCalls = AsyncCounter()
        let waitCalls = AsyncCounter()
        let sessionId = "sess-main"
        let now = (Date().timeIntervalSince1970 * 1000) + 10000
        let empty = historyPayload(sessionId: sessionId)
        let completed = textHistory(sessionId: sessionId, assistantText("recovered after history failure", at: now + 1))
        let (transport, vm) = await makeViewModel(
            historyResponses: [empty, empty, empty, completed],
            requestHistoryHook: { _ in
                let count = await historyCalls.increment()
                if count == 3 {
                    throw NSError(domain: "ChatViewModelTests", code: 1)
                }
            },
            sendMessageStatus: "pending",
            waitForRunCompletionHook: { _, _ in
                await waitCalls.increment() == 1 ? .terminal(.completed) : .unavailable
            })
        await MainActor.run {
            vm.pendingRunTerminalRetryMs = 10
            vm.pendingRunRefreshDelaysMs = [60000]
        }
        try await loadAndWaitBootstrap(vm: vm, sessionId: sessionId)

        await sendUserMessage(vm, text: "hello")?.value
        let runId = try #require(await transport.calls.sentRunIds.last)
        let owner = await MainActor.run { vm.pendingRunOwnerTasks[runId] }
        await owner?.value
        #expect(await transport.calls.waitCompletionRunIds.count >= 2)
        #expect(await MainActor.run {
            vm.pendingRunCount == 0 &&
                vm.messages.contains { message in
                    message.content.contains { $0.text == "recovered after history failure" }
                }
        })
        #expect(await MainActor.run { vm.errorText == nil })
    }

    @Test func `terminal wait surfaces a missed lifecycle failure`() async throws {
        let historyCalls = AsyncCounter()
        let sessionId = "sess-main"
        let empty = historyPayload(sessionId: sessionId)
        let (transport, vm) = try await bootstrapped(makeViewModel(
            historyResponses: [empty, empty, empty],
            requestHistoryHook: { _ in
                if await historyCalls.increment() >= 3 {
                    throw NSError(domain: "ChatViewModelTests", code: 2)
                }
            },
            sendMessageStatus: "pending",
            waitForRunCompletionHook: { _, _ in
                .terminal(.failed(message: "Provider rejected the request"))
            }), sessionId: sessionId)

        await sendUserMessage(vm, text: "hello")?.value
        let runId = try #require(await transport.calls.sentRunIds.last)
        let owner = await MainActor.run { vm.pendingRunOwnerTasks[runId] }
        await owner?.value
        #expect(await MainActor.run {
            vm.pendingRunCount == 0 &&
                vm.errorText == "Couldn’t finish the reply."
        })
        #expect(await !(transport.calls.waitCompletionRunIds).isEmpty)
    }

    @Test func `terminal wait retires a confirmed no-output completion`() async throws {
        let waitCalls = AsyncCounter()
        let secondWaitGate = AsyncGate()
        let sessionId = "sess-main"
        let empty = historyPayload(sessionId: sessionId)
        let (transport, vm) = await makeViewModel(
            historyResponses: [empty, empty, empty, empty],
            sendMessageStatus: "pending",
            waitForRunCompletionHook: { _, _ in
                if await waitCalls.increment() == 2 {
                    await secondWaitGate.wait()
                }
                return .terminal(.completed)
            })
        await MainActor.run {
            vm.pendingRunTerminalRetryMs = 10
            // Advance the grace boundary only after the first observation has reconciled.
            vm.pendingRunTerminalHistoryGraceMs = .max
            vm.pendingRunRefreshDelaysMs = [60000]
        }
        try await loadAndWaitBootstrap(vm: vm, sessionId: sessionId)

        await sendUserMessage(vm, text: "hello")?.value
        await waitCalls.wait { $0 >= 2 }
        #expect(await waitCalls.current() == 2)
        let runId = try #require(await transport.calls.sentRunIds.last)
        let owner = try #require(await MainActor.run { vm.pendingRunOwnerTasks[runId] })
        await MainActor.run {
            #expect(vm.pendingRunCount == 1)
            vm.pendingRunTerminalHistoryGraceMs = 0
        }
        await secondWaitGate.open()
        await owner.value
        #expect(await MainActor.run { vm.pendingRunCount == 0 && vm.errorText == nil })
        #expect(await transport.calls.waitCompletionRunIds == [runId, runId])
    }

    @Test func `agent lifecycle end refreshes history and clears pending run`() async throws {
        let sessionId = "sess-main"
        let now = (Date().timeIntervalSince1970 * 1000) + 10000
        let history1 = historyPayload(sessionId: sessionId)
        let history2 = historyPayload(sessionId: sessionId, messages: [])
        let history3 = textHistory(sessionId: sessionId, assistantText("completed from lifecycle", at: now + 60000))
        let (transport, vm) = try await bootstrapped(makeViewModel(
            historyResponses: [history1, history2, history3],
            sendMessageStatus: "pending"), sessionId: sessionId)

        let send = try #require(await sendUserMessage(vm, text: "hello"))
        await send.value
        #expect(await MainActor.run { vm.pendingRunCount == 1 })
        let runId = try await waitForLastSentRunId(transport)

        emitAssistantText(transport: transport, runId: runId, text: "streaming reply")
        emitToolStart(transport: transport, runId: runId)
        emitAgentLifecycleEnd(transport: transport, runId: runId)

        await waitForObservedState {
            vm.pendingRunCount == 0 &&
                vm.streamingAssistantText == nil &&
                vm.pendingToolCalls.isEmpty &&
                vm.messages.contains { message in
                    message.role == "assistant" &&
                        message.content.contains { $0.text == "completed from lifecycle" }
                }
        }
    }

    @Test(arguments: ["final", "aborted", "error"])
    @MainActor func `terminal event for another run preserves active streaming and tools`(state: String) async throws {
        let activeRunId = "active-run"
        let initialHistory = historyPayload()
        let activeHistory = historyPayload(
            inFlightRun: OpenClawChatInFlightRun(
                runId: activeRunId,
                text: "Still working"))
        let (transport, vm) = try await bootstrapped(makeViewModel(
            historyResponses: [initialHistory, activeHistory, activeHistory],
            sendMessageHook: { _ in
                OpenClawChatSendResponse(runId: activeRunId, status: "pending")
            }), sessionId: "sess-main")

        await sendUserMessage(vm, text: "keep active stream")?.value
        #expect(await MainActor.run { vm.pendingRunCount == 1 && !vm.isSending })
        emitAssistantText(transport: transport, runId: activeRunId, text: "Still working")
        emitToolStart(transport: transport, runId: activeRunId)
        await waitForObservedState {
            vm.streamingAssistantText == "Still working" &&
                vm.pendingToolCalls.count >= 1
        }
        #expect(await MainActor.run { vm.pendingToolCalls.count == 1 })

        let finalRefresh = vm.handleTransportEvent(
            .chat(
                OpenClawChatEventPayload(
                    runId: "older-run",
                    sessionKey: "main",
                    state: state,
                    message: nil,
                    errorMessage: state == "error" ? "Other run failed" : nil)))

        await finalRefresh?.value

        #expect(await MainActor.run { vm.pendingRunCount } == 1)
        #expect(await MainActor.run { vm.streamingAssistantText } == "Still working")
        #expect(await MainActor.run { vm.pendingToolCalls.count } == 1)
        #expect(await MainActor.run { vm.errorText } == nil)
    }

    @Test func `terminal ok send ack clears pending run without waiting for completion`() async throws {
        let sessionId = "sess-main"
        let history = historyPayload(sessionId: sessionId, messages: [])
        let (transport, vm) = try await bootstrapped(
            makeViewModel(historyResponses: [history, history]),
            sessionId: sessionId)

        await sendUserMessage(vm, text: "cached")?.value
        #expect(await MainActor.run { vm.pendingRunCount == 0 && !vm.isSending })

        #expect(await MainActor.run { vm.errorText } == nil)
        #expect(await transport.calls.waitCompletionRunIds.isEmpty)
        #expect(await MainActor.run { vm.messages.containsUserText("cached") })
    }

    @Test @MainActor func `rekeys optimistic user message when gateway reuses active run`() async throws {
        let sessionId = "sess-main"
        let remoteRunId = "existing-active-run"
        let now = Date().timeIntervalSince1970 * 1000
        let responseGate = SessionSubscribeGate()
        let (_, vm) = try await bootstrapped(makeViewModel(
            historyResponses: [historyPayload(sessionId: sessionId)],
            historyResponseHook: { _, index, _ in
                guard index == 1 else { return nil }
                return textHistory(
                    sessionId: sessionId,
                    userText("same active request", at: now + 5000, idempotencyKey: "\(remoteRunId):user"))
            },
            sendMessageHook: { _ in
                await responseGate.wait()
                return OpenClawChatSendResponse(runId: remoteRunId, status: "in_flight")
            }), sessionId: sessionId)

        let send = try #require(await sendUserMessage(vm, text: "same active request"))
        await responseGate.waitUntilBlocked()
        let optimisticID = try await MainActor.run {
            try #require(vm.messages.last(where: { $0.role == "user" })?.id)
        }
        await responseGate.release()
        await send.value

        #expect(await MainActor.run {
            vm.messages.count(where: { $0.role == "user" }) == 1 &&
                vm.messages.contains(where: { message in
                    message.id == optimisticID &&
                        message.timestamp == now + 5000 &&
                        message.idempotencyKey == "\(remoteRunId):user"
                })
        })
    }

    @Test @MainActor func `reused run preserves canonical event received before acknowledgement`() async throws {
        let sessionId = "sess-main"
        let remoteRunId = "existing-active-run"
        let now = Date().timeIntervalSince1970 * 1000
        let responseGate = SessionSubscribeGate()
        let (_, vm) = try await bootstrapped(makeViewModel(
            historyResponses: [
                historyPayload(sessionId: sessionId),
                historyPayload(sessionId: sessionId, messages: []),
            ],
            sendMessageHook: { _ in
                await responseGate.wait()
                return OpenClawChatSendResponse(runId: remoteRunId, status: "in_flight")
            }), sessionId: sessionId)

        let send = try #require(await sendUserMessage(vm, text: "same active request"))
        await responseGate.waitUntilBlocked()
        let optimisticID = try await MainActor.run {
            try #require(vm.messages.last(where: { $0.role == "user" })?.id)
        }
        let canonicalTimestamp = now + 5000
        vm.handleTransportEvent(sessionMessageEvent(
            role: "user",
            text: "canonical active request",
            timestamp: canonicalTimestamp,
            idempotencyKey: "\(remoteRunId):user",
            messageId: "srv-reused-run-user",
            messageSeq: 1))
        #expect(await MainActor.run { vm.messages.count(where: { $0.role == "user" }) == 2 })
        await responseGate.release()
        await send.value

        #expect(await MainActor.run {
            vm.messages.count(where: { $0.role == "user" }) == 1 &&
                vm.messages.contains(where: { message in
                    message.id == optimisticID &&
                        message.content.first?.text == "canonical active request" &&
                        message.timestamp == canonicalTimestamp &&
                        message.idempotencyKey == "\(remoteRunId):user"
                })
        })
    }

    @Test @MainActor func `reused run final stays scoped to surviving canonical user turn`() async throws {
        let sessionId = "sess-main"
        let remoteRunId = "existing-active-run"
        let now = Date().timeIntervalSince1970 * 1000
        let activeUser = userText("same active request", at: now + 1, idempotencyKey: "\(remoteRunId):user")
        let activeReply = assistantText("active reply", at: now + 2, idempotencyKey: remoteRunId)
        let newerUser = userText(
            "newer request from another client",
            at: now + 3,
            idempotencyKey: "other-client-run:user")
        let initialHistory = historyPayload(sessionId: sessionId, messages: [activeUser])
        let canonicalHistory = historyPayload(
            sessionId: sessionId,
            messages: [activeUser, activeReply, newerUser])
        let responseGate = SessionSubscribeGate()
        let (_, vm) = try await bootstrapped(makeViewModel(
            historyResponses: [initialHistory, canonicalHistory, canonicalHistory],
            sendMessageHook: { _ in
                await responseGate.wait()
                return OpenClawChatSendResponse(runId: remoteRunId, status: "in_flight")
            }), sessionId: sessionId)

        let send = try #require(await sendUserMessage(vm, text: "same active request"))
        await responseGate.waitUntilBlocked()
        vm.handleTransportEvent(sessionMessageEvent(
            role: "assistant",
            text: "active reply",
            timestamp: now + 2,
            idempotencyKey: remoteRunId,
            messageId: "srv-active-reply",
            messageSeq: 2))
        vm.handleTransportEvent(sessionMessageEvent(
            role: "user",
            text: "newer request from another client",
            timestamp: now + 3,
            idempotencyKey: "other-client-run:user",
            messageId: "srv-newer-user",
            messageSeq: 3))
        #expect(await MainActor.run { vm.messages.containsUserText("newer request from another client") })
        await responseGate.release()
        await send.value
        #expect(await MainActor.run {
            vm.messages.count(where: { $0.role == "user" && $0.content.first?.text == "same active request" }) == 1
        })

        let finalRefresh = vm.handleTransportEvent(
            finalChatEvent(runId: remoteRunId, message: activeReply))

        await finalRefresh?.value
        #expect(await MainActor.run {
            vm.pendingRunCount == 0 &&
                vm.messages
                .count(where: { $0.role == "assistant" && $0.content.first?.text == "active reply" }) == 1
        })
    }

    @Test @MainActor func `newer identical reply does not suppress reused run final`() async throws {
        let sessionId = "sess-main"
        let remoteRunId = "existing-active-run"
        let now = Date().timeIntervalSince1970 * 1000
        let responseGate = SessionSubscribeGate()
        let finalRefreshGate = SessionSubscribeGate()
        let historyCount = AsyncCounter()
        let history = textHistory(
            sessionId: sessionId,
            userText("same active request", at: now - 3000, idempotencyKey: "\(remoteRunId):user"),
            userText("newer request from another client", at: now - 2000, idempotencyKey: "other-client-run:user"),
            assistantText("OK", at: now - 1000))
        let (_, vm) = try await bootstrapped(makeViewModel(
            historyResponses: [history, history],
            requestHistoryHook: { _ in
                let count = await historyCount.increment()
                if count == 3 {
                    await finalRefreshGate.wait()
                }
            },
            sendMessageHook: { _ in
                await responseGate.wait()
                return OpenClawChatSendResponse(runId: remoteRunId, status: "in_flight")
            }), sessionId: sessionId)

        let send = try #require(await sendUserMessage(vm, text: "same active request"))
        await responseGate.waitUntilBlocked()
        #expect(await MainActor.run {
            vm.messages.count(where: { $0.role == "user" && $0.content.first?.text == "same active request" }) == 2
        })
        await responseGate.release()
        await send.value
        #expect(await historyCount.current() >= 2)
        #expect(await MainActor.run {
            vm.messages.count(where: {
                $0.role == "user" && $0.content.first?.text == "same active request"
            }) == 1
        })

        let finalRefresh = vm.handleTransportEvent(
            finalChatEvent(
                runId: remoteRunId,
                message: assistantText("OK", at: now + 4, idempotencyKey: remoteRunId)))

        await finalRefreshGate.waitUntilBlocked()
        #expect(await MainActor.run {
            vm.pendingRunCount == 0 &&
                vm.messages.count(where: { $0.role == "assistant" && $0.content.first?.text == "OK" }) == 2
        })
        await finalRefreshGate.release()
        await finalRefresh?.value
    }

    @Test @MainActor func `correlated reply after metadata free steering suppresses reused final duplicate`() async throws {
        let sessionId = "sess-main"
        let remoteRunId = "existing-active-run"
        let now = Date().timeIntervalSince1970 * 1000
        let responseGate = SessionSubscribeGate()
        let history = textHistory(
            sessionId: sessionId,
            userText("same active request", at: now - 3000, idempotencyKey: "\(remoteRunId):user"),
            userText("steer the active run", at: now - 2000),
            assistantText("steered reply", at: now - 1000, idempotencyKey: remoteRunId))
        let (_, vm) = try await bootstrapped(makeViewModel(
            historyResponses: [history, history],
            sendMessageHook: { _ in
                await responseGate.wait()
                return OpenClawChatSendResponse(runId: remoteRunId, status: "in_flight")
            }), sessionId: sessionId)

        let send = try #require(await sendUserMessage(vm, text: "same active request"))
        await responseGate.waitUntilBlocked()
        #expect(await MainActor.run {
            vm.messages.count(where: { $0.role == "user" && $0.content.first?.text == "same active request" }) == 2
        })
        await responseGate.release()
        await send.value
        #expect(await MainActor.run {
            vm.messages.count(where: {
                $0.role == "user" && $0.content.first?.text == "same active request"
            }) == 1
        })

        let finalRefresh = vm.handleTransportEvent(
            finalChatEvent(
                runId: remoteRunId,
                message: assistantText("steered reply", at: now + 1, idempotencyKey: remoteRunId)))

        await finalRefresh?.value
        #expect(await MainActor.run {
            vm.pendingRunCount == 0 &&
                vm.messages.count(where: {
                    $0.role == "assistant" && $0.content.first?.text == "steered reply"
                }) == 1
        })
    }

    @Test func `canonical projected reply after steering adopts reused provisional final`() async throws {
        let sessionId = "sess-main"
        let remoteRunId = "existing-active-run"
        let now = Date().timeIntervalSince1970 * 1000
        let finalRefreshGate = SessionSubscribeGate()
        let historyCount = AsyncCounter()
        let history = textHistory(
            sessionId: sessionId,
            userText("same active request", at: now - 1000, idempotencyKey: "\(remoteRunId):user"))
        let (transport, vm) = try await bootstrapped(makeViewModel(
            historyResponses: [history, history],
            requestHistoryHook: { _ in
                let count = await historyCount.increment()
                if count == 3 {
                    await finalRefreshGate.wait()
                }
            },
            sendMessageHook: { _ in
                OpenClawChatSendResponse(runId: remoteRunId, status: "in_flight")
            }), sessionId: sessionId)

        let send = await sendUserMessage(vm, text: "same active request")
        await send?.value
        #expect(await historyCount.current() >= 2)
        transport.emit(
            finalChatEvent(
                runId: remoteRunId,
                message: assistantText("steered reply", at: now + 1, idempotencyKey: remoteRunId)))
        await waitForObservedState {
            vm.messages.contains { $0.role == "assistant" && $0.content.first?.text == "steered reply" }
        }
        let provisionalID = try await MainActor.run {
            try #require(vm.messages.first(where: {
                $0.role == "assistant" && $0.content.first?.text == "steered reply"
            })?.id)
        }

        transport.emit(sessionMessageEvent(
            role: "user",
            text: "steer the active run",
            timestamp: now + 2,
            messageId: "srv-steering-user",
            messageSeq: 2))
        transport.emit(sessionMessageEvent(
            role: "assistant",
            text: "canonical steered reply",
            timestamp: now + 3,
            idempotencyKey: remoteRunId,
            messageId: "srv-steered-reply",
            messageSeq: 3))

        await waitForObservedState {
            guard vm.messages.count(where: { $0.role == "assistant" }) >= 1,
                  let reply = vm.messages.first(where: { $0.id == provisionalID }),
                  reply.content.first?.text == "canonical steered reply",
                  reply.timestamp == now + 3,
                  let steeringIndex = vm.messages.firstIndex(where: {
                      $0.role == "user" && $0.content.first?.text == "steer the active run"
                  }),
                  let replyIndex = vm.messages.firstIndex(where: { $0.id == provisionalID })
            else {
                return false
            }
            return steeringIndex < replyIndex
        }
        #expect(await MainActor.run {
            guard vm.messages.count(where: { $0.role == "assistant" }) == 1,
                  let reply = vm.messages.first(where: { $0.id == provisionalID }),
                  reply.content.first?.text == "canonical steered reply",
                  reply.timestamp == now + 3,
                  let steeringIndex = vm.messages.firstIndex(where: {
                      $0.role == "user" && $0.content.first?.text == "steer the active run"
                  }),
                  let replyIndex = vm.messages.firstIndex(where: { $0.id == provisionalID })
            else {
                return false
            }
            return steeringIndex < replyIndex
        })
        await finalRefreshGate.release()
    }

    @Test func `metadata free channel turn does not adopt reused provisional final`() async throws {
        let sessionId = "sess-main"
        let remoteRunId = "existing-active-run"
        let now = Date().timeIntervalSince1970 * 1000
        let finalRefreshGate = SessionSubscribeGate()
        let historyCount = AsyncCounter()
        let history = textHistory(
            sessionId: sessionId,
            userText("same active request", at: now - 1000, idempotencyKey: "\(remoteRunId):user"))
        let (transport, vm) = try await bootstrapped(makeViewModel(
            historyResponses: [history, history],
            requestHistoryHook: { _ in
                let count = await historyCount.increment()
                if count == 3 {
                    await finalRefreshGate.wait()
                }
            },
            sendMessageHook: { _ in
                OpenClawChatSendResponse(runId: remoteRunId, status: "in_flight")
            }), sessionId: sessionId)

        let send = await sendUserMessage(vm, text: "same active request")
        await send?.value
        #expect(await historyCount.current() >= 2)
        transport.emit(
            finalChatEvent(
                runId: remoteRunId,
                message: assistantText("same reply", at: now + 1, idempotencyKey: remoteRunId)))
        await waitForObservedState {
            vm.messages.contains { $0.role == "assistant" && $0.content.first?.text == "same reply" }
        }
        let provisionalID = try await MainActor.run {
            try #require(vm.messages.first(where: {
                $0.role == "assistant" && $0.content.first?.text == "same reply"
            })?.id)
        }

        transport.emit(sessionMessageEvent(
            role: "user",
            text: "independent channel request",
            timestamp: now + 2,
            messageId: "srv-channel-user",
            messageSeq: 2))
        transport.emit(sessionMessageEvent(
            role: "assistant",
            text: "same reply",
            timestamp: now + 3,
            messageId: "srv-channel-reply",
            messageSeq: 3))

        await waitForObservedState {
            let replies = vm.messages.filter {
                $0.role == "assistant" && $0.content.first?.text == "same reply"
            }
            guard replies.count >= 2, replies.first?.id == provisionalID else { return false }
            guard let userIndex = vm.messages.firstIndex(where: {
                $0.role == "user" && $0.content.first?.text == "independent channel request"
            }),
                let canonicalIndex = vm.messages.firstIndex(where: { $0.id == replies[1].id })
            else {
                return false
            }
            return userIndex < canonicalIndex
        }
        #expect(await MainActor.run {
            let replies = vm.messages.filter {
                $0.role == "assistant" && $0.content.first?.text == "same reply"
            }
            guard replies.count == 2, replies.first?.id == provisionalID else { return false }
            guard let userIndex = vm.messages.firstIndex(where: {
                $0.role == "user" && $0.content.first?.text == "independent channel request"
            }),
                let canonicalIndex = vm.messages.firstIndex(where: { $0.id == replies[1].id })
            else {
                return false
            }
            return userIndex < canonicalIndex
        })
        await finalRefreshGate.release()
    }

    @Test func `late transformed canonical user keeps reused run final scope`() async throws {
        let sessionId = "sess-main"
        let remoteRunId = "existing-active-run"
        let now = Date().timeIntervalSince1970 * 1000
        let responseGate = AsyncGate()
        let finalRefreshGate = SessionSubscribeGate()
        let historyCount = AsyncCounter()
        let emptyHistory = historyPayload(sessionId: sessionId)
        let (transport, vm) = try await bootstrapped(makeViewModel(
            historyResponses: [emptyHistory, emptyHistory],
            requestHistoryHook: { _ in
                let count = await historyCount.increment()
                if count == 3 {
                    await finalRefreshGate.wait()
                }
            },
            sendMessageHook: { _ in
                await responseGate.wait()
                return OpenClawChatSendResponse(runId: remoteRunId, status: "in_flight")
            }), sessionId: sessionId)

        let send = await sendUserMessage(vm, text: "same active request")
        await responseGate.open()
        await send?.value
        #expect(await MainActor.run {
            vm.messages.contains(where: { message in
                message.role == "user" && message.idempotencyKey == "\(remoteRunId):user"
            })
        })
        #expect(await historyCount.current() >= 2)

        transport.emit(sessionMessageEvent(
            role: "user",
            text: "canonical redacted request",
            timestamp: now + 1,
            idempotencyKey: "\(remoteRunId):user",
            messageId: "srv-transformed-user",
            messageSeq: 1))
        transport.emit(sessionMessageEvent(
            role: "assistant",
            text: "active reply",
            timestamp: now + 2,
            idempotencyKey: remoteRunId,
            messageId: "srv-active-reply",
            messageSeq: 2))
        transport.emit(sessionMessageEvent(
            role: "user",
            text: "newer request from another client",
            timestamp: now + 3,
            idempotencyKey: "other-client-run:user",
            messageId: "srv-newer-user",
            messageSeq: 3))
        await waitForObservedState {
            vm.messages.containsUserText("canonical redacted request") &&
                vm.messages.containsUserText("newer request from another client")
        }

        transport.emit(
            finalChatEvent(
                runId: remoteRunId,
                message: assistantText("active reply", at: now + 4, idempotencyKey: remoteRunId)))

        await waitForObservedState {
            vm.pendingRunCount == 0 &&
                vm.messages
                .count(where: { $0.role == "assistant" && $0.content.first?.text == "active reply" }) >= 1
        }
        #expect(await MainActor.run {
            vm.pendingRunCount == 0 &&
                vm.messages
                .count(where: { $0.role == "assistant" && $0.content.first?.text == "active reply" }) == 1
        })
        await finalRefreshGate.release()
    }

    @Test func `history reconciled early final stays in canonical order after delayed event`() async throws {
        let sessionId = "sess-main"
        let remoteRunId = "existing-active-run"
        let now = Date().timeIntervalSince1970 * 1000
        let responseGate = AsyncGate()
        let historyGate = AsyncGate()
        let emptyHistory = historyPayload(sessionId: sessionId)
        let canonicalHistory = textHistory(
            sessionId: sessionId,
            userText("same active request", at: now, idempotencyKey: "\(remoteRunId):user"),
            assistantText("early final reply", at: now + 2, idempotencyKey: remoteRunId),
            userText("newer channel request", at: now + 3))
        let (transport, vm) = try await bootstrapped(makeViewModel(
            historyResponses: [emptyHistory, canonicalHistory],
            historyResponseHook: { _, index, _ in
                guard index == 1 else { return nil }
                await historyGate.wait()
                return canonicalHistory
            },
            sendMessageHook: { _ in
                await responseGate.wait()
                return OpenClawChatSendResponse(runId: remoteRunId, status: "in_flight")
            }), sessionId: sessionId)

        let send = await sendUserMessage(vm, text: "same active request")
        transport.emit(
            finalChatEvent(
                runId: remoteRunId,
                message: assistantText("early final reply", at: now + 1, idempotencyKey: remoteRunId)))
        await waitForObservedState {
            vm.messages.contains {
                $0.role == "assistant" && $0.content.first?.text == "early final reply"
            }
        }
        let provisionalID = try await MainActor.run {
            try #require(vm.messages.first(where: {
                $0.role == "assistant" && $0.content.first?.text == "early final reply"
            })?.id)
        }

        await historyGate.open()
        await waitForObservedState {
            guard let replyIndex = vm.messages.firstIndex(where: { $0.id == provisionalID }),
                  let newerUserIndex = vm.messages.firstIndex(where: {
                      $0.role == "user" && $0.content.first?.text == "newer channel request"
                  })
            else {
                return false
            }
            return replyIndex < newerUserIndex && vm.messages[replyIndex].timestamp == now + 2
        }

        await responseGate.open()
        await send?.value
        #expect(await MainActor.run {
            vm.pendingRunCount == 0 &&
                vm.messages.count(where: {
                    $0.role == "user" && $0.idempotencyKey == "\(remoteRunId):user"
                }) == 1
        })

        transport.emit(sessionMessageEvent(
            role: "assistant",
            text: "early final reply",
            timestamp: now + 4,
            idempotencyKey: remoteRunId,
            messageId: "srv-early-final-reply",
            messageSeq: 2))

        await waitForObservedState {
            guard vm.messages.count(where: {
                $0.role == "assistant" && $0.idempotencyKey == remoteRunId
            }) >= 1,
                let replyIndex = vm.messages.firstIndex(where: { $0.id == provisionalID }),
                let newerUserIndex = vm.messages.firstIndex(where: {
                    $0.role == "user" && $0.content.first?.text == "newer channel request"
                })
            else {
                return false
            }
            return replyIndex < newerUserIndex && vm.messages[replyIndex].timestamp == now + 2
        }
        #expect(await MainActor.run {
            guard vm.messages.count(where: {
                $0.role == "assistant" && $0.idempotencyKey == remoteRunId
            }) == 1,
                let replyIndex = vm.messages.firstIndex(where: { $0.id == provisionalID }),
                let newerUserIndex = vm.messages.firstIndex(where: {
                    $0.role == "user" && $0.content.first?.text == "newer channel request"
                })
            else {
                return false
            }
            return replyIndex < newerUserIndex && vm.messages[replyIndex].timestamp == now + 2
        })
    }

    @Test func `terminal timeout send ack surfaces error and allows next send`() async throws {
        let sessionId = "sess-main"
        let history = historyPayload(sessionId: sessionId, messages: [])
        let sendCount = AsyncCounter()
        let (transport, vm) = try await bootstrapped(makeViewModel(
            historyResponses: [history],
            sendMessageHook: { runId in
                let count = await sendCount.increment()
                return OpenClawChatSendResponse(
                    runId: runId,
                    status: count == 1 ? "timeout" : "ok")
            }), sessionId: sessionId)

        await sendUserMessage(vm, text: "first")?.value
        #expect(await MainActor.run { vm.pendingRunCount == 0 && !vm.isSending })
        #expect(await transport.calls.sentRunIds.count == 1)
        #expect(await MainActor.run { vm.errorText } == "Couldn’t send your message.")
        #expect(await MainActor.run { !vm.messages.containsUserText("first") })

        await sendUserMessage(vm, text: "second")?.value
        #expect(await transport.calls.sentRunIds.count == 2)
    }

    @Test func `keeps optimistic user message when final refresh returns only assistant history`() async throws {
        let sessionId = "sess-main"
        let now = Date().timeIntervalSince1970 * 1000
        let history1 = historyPayload(sessionId: sessionId)
        let history2 = textHistory(sessionId: sessionId, assistantText("final answer", at: now + 1))

        let (transport, vm) = try await bootstrapped(makeViewModel(
            historyResponses: [history1, history2],
            sendMessageStatus: "pending"), sessionId: sessionId)
        try await sendMessageAndEmitFinal(
            transport: transport,
            vm: vm,
            text: "hello from mac webchat")

        await waitForObservedState {
            let texts = vm.messages.map { message in
                (message.role, message.content.compactMap(\.text).joined(separator: "\n"))
            }
            return texts.contains(where: { $0.0 == "assistant" && $0.1 == "final answer" }) &&
                texts.contains(where: { $0.0 == "user" && $0.1 == "hello from mac webchat" })
        }
    }

    @Test func `keeps optimistic user message when final refresh history is temporarily empty`() async throws {
        let sessionId = "sess-main"
        let history1 = historyPayload(sessionId: sessionId)
        let history2 = historyPayload(sessionId: sessionId, messages: [])

        let (transport, vm) = try await bootstrapped(makeViewModel(
            historyResponses: [history1, history2],
            sendMessageStatus: "pending"), sessionId: sessionId)
        try await sendMessageAndEmitFinal(
            transport: transport,
            vm: vm,
            text: "hello from mac webchat")

        await waitForObservedState {
            vm.messages.contains { message in
                message.role == "user" &&
                    message.content.compactMap(\.text).joined(separator: "\n") == "hello from mac webchat"
            }
        }
    }

    @Test func `does not duplicate user message when refresh returns canonical timestamp`() async throws {
        let sessionId = "sess-main"
        let now = Date().timeIntervalSince1970 * 1000
        let refreshGate = AsyncGate()
        let historyCallCount = AsyncCounter()
        let history1 = textHistory(sessionId: sessionId, assistantText("earlier answer", at: now + 1000))
        let (_, vm) = try await bootstrapped(makeViewModel(
            historyResponses: [history1],
            requestHistoryHook: { _ in
                if await historyCallCount.increment() == 2 {
                    await refreshGate.wait()
                }
            },
            historyResponseHook: { _, index, sentRunIds in
                guard index == 1, let runId = sentRunIds.last else { return nil }
                return textHistory(
                    sessionId: sessionId,
                    assistantText("earlier answer", at: now + 1000),
                    userText("hello from mac webchat", at: now + 5000, idempotencyKey: "\(runId):user"),
                    assistantText("final answer", at: now + 6000))
            }), sessionId: sessionId)
        let send = await sendUserMessage(vm, text: "hello from mac webchat")
        await historyCallCount.wait { $0 >= 2 }
        #expect(await historyCallCount.current() == 2)
        let optimisticID = try await MainActor.run {
            try #require(vm.messages.last(where: { $0.role == "user" })?.id)
        }
        await refreshGate.open()

        await send?.value
        #expect(await MainActor.run {
            let userMessages = vm.messages.filter { message in
                message.role == "user" &&
                    message.content.compactMap(\.text).joined(separator: "\n") == "hello from mac webchat"
            }
            let hasAssistant = vm.messages.contains { message in
                message.role == "assistant" &&
                    message.content.compactMap(\.text).joined(separator: "\n") == "final answer"
            }
            return hasAssistant && userMessages.count == 1
        })
        #expect(await MainActor.run { vm.messages.last(where: { $0.role == "user" })?.id } == optimisticID)
    }

    @Test func `metadata free canonical refresh keeps ambiguous user turns distinct`() async throws {
        let sessionId = "sess-main"
        let now = Date().timeIntervalSince1970 * 1000
        let refreshGate = AsyncGate()
        let historyCallCount = AsyncCounter()
        let (_, vm) = try await bootstrapped(makeViewModel(
            historyResponses: [historyPayload(sessionId: sessionId)],
            requestHistoryHook: { _ in
                if await historyCallCount.increment() == 2 {
                    await refreshGate.wait()
                }
            },
            historyResponseHook: { _, index, _ in
                guard index == 1 else { return nil }
                return textHistory(
                    sessionId: sessionId,
                    userText("legacy echo", at: now + 5000),
                    assistantText("legacy answer", at: now + 6000))
            }), sessionId: sessionId)
        let send = await sendUserMessage(vm, text: "legacy echo")
        await historyCallCount.wait { $0 >= 2 }
        #expect(await historyCallCount.current() == 2)
        let optimisticID = try await MainActor.run {
            try #require(vm.messages.last(where: { $0.role == "user" })?.id)
        }
        await refreshGate.open()

        await send?.value
        #expect(await MainActor.run {
            vm.messages.count(where: { message in
                message.role == "user" &&
                    message.content.compactMap(\.text).joined(separator: "\n") == "legacy echo"
            }) == 2 && vm.messages.contains(where: { message in
                message.role == "assistant" &&
                    message.content.compactMap(\.text).joined(separator: "\n") == "legacy answer"
            })
        })
        #expect(await MainActor.run { vm.messages.contains(where: { $0.id == optimisticID }) })
    }

    @Test func `preserves local echo when another client sends identical text during refresh`() async throws {
        let sessionId = "sess-main"
        let now = Date().timeIntervalSince1970 * 1000
        let (transport, vm) = try await bootstrapped(makeViewModel(
            historyResponses: [historyPayload(sessionId: sessionId)],
            historyResponseHook: { _, index, _ in
                guard index == 1 else { return nil }
                return textHistory(
                    sessionId: sessionId,
                    userText("same words", at: now + 5000, idempotencyKey: "other-client:user"),
                    assistantText("other client's answer", at: now + 6000))
            }), sessionId: sessionId)
        await sendUserMessage(vm, text: "same words")?.value

        #expect(await MainActor.run {
            vm.pendingRunCount == 0 &&
                vm.messages.count(where: { message in
                    message.role == "user" &&
                        message.content.compactMap(\.text).joined(separator: "\n") == "same words"
                }) == 2
        })
        #expect(await transport.calls.sentRunIds.count == 1)
    }

    @Test @MainActor func `repeated refresh preserves an unconfirmed same text turn after pending retirement`() {
        let firstUser = cacheMessage(
            role: "user", text: "retry", timestamp: 5000, idempotencyKey: "first:user")
        let firstAnswer = cacheMessage(
            role: "assistant", text: "first answer", timestamp: 6000)
        let secondUser = cacheMessage(
            role: "user", text: "retry", timestamp: 1000, idempotencyKey: "second:user")
        let previous = [firstUser, firstAnswer, secondUser]
        let canonicalHistory = [firstUser, firstAnswer]
        let expectedIDs = previous.map(\.id)

        let whilePending = OpenClawChatViewModel.reconcileRunRefreshMessages(
            previous: previous,
            incoming: canonicalHistory,
            pendingLocalUserEchoIDs: [secondUser.id])
        #expect(whilePending.map(\.id) == expectedIDs)

        // Terminal retirement can precede canonical adoption of the second user row.
        let afterRetirement = OpenClawChatViewModel.reconcileRunRefreshMessages(
            previous: whilePending,
            incoming: canonicalHistory,
            pendingLocalUserEchoIDs: [])
        #expect(afterRetirement.map(\.id) == expectedIDs)
    }

    @Test func `preserves repeated optimistic user messages with identical content during refresh`() async throws {
        let sessionId = "sess-main"
        let now = Date().timeIntervalSince1970 * 1000
        let history1 = historyPayload(sessionId: sessionId)
        let (transport, vm) = try await bootstrapped(makeViewModel(
            historyResponses: [history1],
            historyResponseHook: { _, index, sentRunIds in
                guard index > 0, let firstRunId = sentRunIds.first else { return nil }
                return textHistory(
                    sessionId: sessionId,
                    userText("retry", at: now + 5000, idempotencyKey: "\(firstRunId):user"),
                    assistantText("first answer", at: now + 6000))
            }), sessionId: sessionId)
        try await sendMessageAndEmitFinal(
            transport: transport,
            vm: vm,
            text: "retry")
        await waitForObservedState {
            vm.pendingRunCount == 0 &&
                vm.messages.contains { message in
                    message.role == "assistant" &&
                        message.content.compactMap(\.text).joined(separator: "\n") == "first answer"
                }
        }
        try await sendMessageAndEmitFinal(
            transport: transport,
            vm: vm,
            text: "retry")

        await waitForObservedState {
            let retryMessages = vm.messages.filter { message in
                message.role == "user" &&
                    message.content.compactMap(\.text).joined(separator: "\n") == "retry"
            }
            let hasAssistant = vm.messages.contains { message in
                message.role == "assistant" &&
                    message.content.compactMap(\.text).joined(separator: "\n") == "first answer"
            }
            return hasAssistant && retryMessages.count >= 2
        }
        #expect(await MainActor.run {
            let retryMessages = vm.messages.filter { message in
                message.role == "user" &&
                    message.content.compactMap(\.text).joined(separator: "\n") == "retry"
            }
            let hasAssistant = vm.messages.contains { message in
                message.role == "assistant" &&
                    message.content.compactMap(\.text).joined(separator: "\n") == "first answer"
            }
            return hasAssistant && retryMessages.count == 2
        })
    }

    @Test func `run refresh does not resurrect old user turns omitted by bounded history`() async throws {
        let sessionId = "sess-main"
        let now = Date().timeIntervalSince1970 * 1000
        let oldMessages = [
            userText("old question", at: now - 2000),
            assistantText("old answer", at: now - 1000),
        ]
        let boundedRefreshMessages = [
            userText("current question", at: now + 5000),
            assistantText("current answer", at: now + 6000),
        ]
        let (transport, vm) = try await bootstrapped(makeViewModel(
            historyResponses: [
                historyPayload(sessionId: sessionId, messages: oldMessages),
                historyPayload(sessionId: sessionId, messages: boundedRefreshMessages),
            ]), sessionId: sessionId)
        try await sendMessageAndEmitFinal(
            transport: transport,
            vm: vm,
            text: "current question")

        await waitForObservedState {
            let texts = vm.messages.map { message in
                message.content.compactMap(\.text).joined(separator: "\n")
            }
            return texts.contains("current answer") &&
                !texts.contains("old question") &&
                !texts.contains("old answer")
        }
    }

    @Test @MainActor func `bounded repeated same text reply invalidates older stale refresh`() async throws {
        let sessionId = "sess-main"
        let staleRefreshGate = SessionSubscribeGate()
        let historyCount = AsyncCounter()
        let staleRefreshReleasedCount = AsyncCounter()
        let now = (Date().timeIntervalSince1970 * 1000) - 10000
        let firstTurn = [
            userText("retry", at: now),
            assistantText("first answer", at: now + 1),
        ]
        let (transport, vm) = try await bootstrapped(makeViewModel(
            historyResponses: [
                historyPayload(sessionId: sessionId, messages: firstTurn),
                historyPayload(sessionId: sessionId, messages: firstTurn),
            ],
            requestHistoryHook: { sessionKey in
                guard sessionKey == "main" else { return }
                let count = await historyCount.increment()
                if count == 2 {
                    await staleRefreshGate.wait()
                    _ = await staleRefreshReleasedCount.increment()
                }
            },
            historyResponseHook: { _, index, sentRunIds in
                guard index == 2, let runId = sentRunIds.last else { return nil }
                let responseTime = Date().timeIntervalSince1970 * 1000
                return textHistory(
                    sessionId: sessionId,
                    userText("retry", at: responseTime, idempotencyKey: "\(runId):user"),
                    assistantText("second answer", at: responseTime + 1))
            }), sessionId: sessionId)

        let staleRefresh = vm.handleTransportEvent(.seqGap)
        await staleRefreshGate.waitUntilBlocked()
        #expect(await historyCount.current() == 2)

        vm.input = "retry"
        let send = try #require(vm.send())
        _ = try await waitForLastSentRunId(transport)

        // History reads share one transaction, so the send refresh queues behind the
        // stale read and publishes the newer reply after it.
        await staleRefreshGate.release()
        await staleRefresh?.value
        await send.value
        #expect(await staleRefreshReleasedCount.current() == 1)
        #expect(vm.sessionId == sessionId)

        #expect(await MainActor.run {
            vm.messages.contains { message in
                message.content.contains { $0.text == "second answer" }
            }
        })
    }

    @Test @MainActor func `transformed canonical reply invalidates older stale refresh`() async throws {
        let staleRefreshGate = SessionSubscribeGate()
        let historyCount = AsyncCounter()
        let now = Date().timeIntervalSince1970 * 1000
        let staleTurn = [
            userText("older question", at: now - 2),
            assistantText("older answer", at: now - 1),
        ]
        let (transport, vm) = try await bootstrapped(makeViewModel(
            historyResponses: [
                historyPayload(sessionId: "sess-bootstrap", messages: staleTurn),
                historyPayload(sessionId: "sess-stale", messages: staleTurn),
            ],
            requestHistoryHook: { sessionKey in
                guard sessionKey == "main" else { return }
                let count = await historyCount.increment()
                if count == 2 {
                    await staleRefreshGate.wait()
                }
            },
            historyResponseHook: { _, index, sentRunIds in
                guard index == 2, let runId = sentRunIds.first else { return nil }
                return textHistory(
                    sessionId: "sess-canonical",
                    userText("canonical redacted request", at: now, idempotencyKey: "\(runId):user"),
                    assistantText("canonical answer", at: now + 1, idempotencyKey: runId))
            }), sessionId: "sess-bootstrap")

        let staleRefresh = vm.handleTransportEvent(.seqGap)
        await staleRefreshGate.waitUntilBlocked()
        #expect(await historyCount.current() == 2)

        vm.input = "original request"
        let send = try #require(vm.send())
        _ = try await waitForLastSentRunId(transport)

        // History reads share one transaction, so the send refresh queues behind the
        // stale read and publishes the newer reply after it.
        let healthCallsBeforeRelease = await transport.calls.healthCallCount
        await staleRefreshGate.release()
        await staleRefresh?.value
        await send.value
        #expect(await transport.calls.healthCallCount > healthCallsBeforeRelease)

        #expect(vm.sessionId == "sess-canonical")
        #expect(vm.messages.containsUserText("canonical redacted request"))
        #expect(vm.messages.contains { $0.content.contains { $0.text == "canonical answer" } })
    }

    @Test func `accepts canonical session key events for own pending run`() async throws {
        let history1 = historyPayload()
        let history2 = textHistory(assistantText("from history", at: Date().timeIntervalSince1970 * 1000))

        let (transport, vm) = try await bootstrapped(makeViewModel(
            historyResponses: [history1, history2],
            sendMessageStatus: "pending"))
        let send = try #require(await sendUserMessage(vm))
        await send.value
        #expect(await MainActor.run { vm.pendingRunCount == 1 })

        let runId = try await waitForLastSentRunId(transport)
        let finalRefresh = await vm.handleTransportEvent(
            finalChatEvent(runId: runId, sessionKey: "agent:main:main"))

        await finalRefresh?.value
        #expect(await MainActor.run { vm.pendingRunCount == 0 })
        #expect(await MainActor.run { vm.messages.contains(where: { $0.role == "assistant" }) })
    }

    @Test func `run error arriving after a sequence gap still reaches the user`() async throws {
        let (transport, vm) = try await bootstrapped(makeViewModel(
            historyResponses: [historyPayload(), historyPayload(), historyPayload()],
            sendMessageStatus: "pending"))

        let send = try #require(await sendUserMessage(vm))
        await send.value
        let runId = try await waitForLastSentRunId(transport)
        // The gap releases the run; its history read does not list it as in flight.
        await vm.handleTransportEvent(.seqGap)?.value
        #expect(await MainActor.run { vm.pendingRunCount == 0 && vm.errorText == nil })

        let refresh = await vm.handleTransportEvent(.chat(OpenClawChatEventPayload(
            runId: runId, sessionKey: "main", state: "error", message: nil, errorMessage: "Provider failed")))
        await refresh?.value
        #expect(await MainActor.run { vm.errorText == "Couldn’t finish the reply." })
    }

    @Test func `surfaces assistant error message after own run refresh`() async throws {
        let now = Date().timeIntervalSince1970 * 1000
        let history1 = historyPayload()
        let history2 = historyPayload(
            messages: [
                chatErrorMessage(
                    role: "assistant",
                    errorMessage: "You have hit your ChatGPT usage limit (plus plan). Try again in ~28 min.",
                    timestamp: now),
            ])

        let (transport, vm) = try await bootstrapped(makeViewModel(
            historyResponses: [history1, history2],
            sendMessageStatus: "pending"))

        let send = try #require(await sendUserMessage(vm))
        await send.value
        #expect(await MainActor.run { vm.pendingRunCount == 1 })

        let runId = try await waitForLastSentRunId(transport)
        let finalRefresh = await vm.handleTransportEvent(
            .chat(
                OpenClawChatEventPayload(
                    runId: runId,
                    sessionKey: "main",
                    state: "error",
                    message: nil,
                    errorMessage: "You have hit your ChatGPT usage limit (plus plan). Try again in ~28 min.")))

        await finalRefresh?.value
        #expect(await MainActor.run { vm.pendingRunCount == 0 })
        #expect(await MainActor.run {
            vm.messages.contains(where: { message in
                message.role == "assistant" &&
                    OpenClawChatMessage.displayText(
                        contentText: message.content.compactMap(\.text).joined(separator: "\n"),
                        role: message.role,
                        stopReason: message.stopReason,
                        errorMessage: message.errorMessage)
                    .contains("You have hit your ChatGPT usage limit")
            })
        })
    }

    @Test func `accepts canonical session key events for external runs`() async {
        let now = Date().timeIntervalSince1970 * 1000
        let history1 = textHistory(userText("first", at: now))
        let history2 = textHistory(userText("first", at: now), assistantText("from external run", at: now + 1))

        let (transport, vm) = await makeViewModel(historyResponses: [history1, history2])

        await MainActor.run { vm.load() }
        await vm.bootstrapTask?.value
        #expect(await MainActor.run { vm.messages.count == 1 })

        transport.emit(
            finalChatEvent(runId: "external-run", sessionKey: "agent:main:main"))

        await waitForObservedState { vm.messages.count >= 2 }
        #expect(await MainActor.run { vm.messages.count == 2 })
    }

    @Test func `appends external session user message for active session`() async throws {
        let now = Date().timeIntervalSince1970 * 1000
        let (transport, vm) = try await bootstrapped(makeViewModel(
            sessionKey: "agent:aiden:main",
            historyResponses: [historyPayload(sessionKey: "agent:aiden:main")]))
        #expect(await MainActor.run { vm.messages.isEmpty })

        transport.emit(sessionMessageEvent(
            sessionKey: "agent:aiden:main",
            role: "user",
            text: "spoken transcript",
            timestamp: now,
            messageId: "msg-1",
            messageSeq: 1))

        await waitForObservedState {
            vm.messages.count >= 1 &&
                vm.messages.first?.role == "user" &&
                vm.messages.first?.content.first?.text == "spoken transcript"
        }
        #expect(await MainActor.run {
            vm.messages.count == 1 &&
                vm.messages.first?.role == "user" &&
                vm.messages.first?.content.first?.text == "spoken transcript"
        })
    }

    @Test func `appends global session user message for selected agent`() async throws {
        let now = Date().timeIntervalSince1970 * 1000
        let (transport, vm) = try await bootstrapped(makeViewModel(
            sessionKey: "agent:work:main",
            historyResponses: [historyPayload(sessionKey: "global", canonicalKey: "global", agentId: "work")],
            sessionRoutingContract: "global|main|main"))
        #expect(await MainActor.run { vm.messages.isEmpty })

        transport.emit(sessionMessageEvent(
            sessionKey: "global",
            agentId: "work",
            role: "user",
            text: "global transcript",
            timestamp: now,
            messageId: "msg-global-work",
            messageSeq: 1))

        await waitForObservedState {
            vm.messages.count >= 1 &&
                vm.messages.first?.role == "user" &&
                vm.messages.first?.content.first?.text == "global transcript"
        }
        #expect(await MainActor.run {
            vm.messages.count == 1 &&
                vm.messages.first?.role == "user" &&
                vm.messages.first?.content.first?.text == "global transcript"
        })
    }

    @Test func `ignores global session user message for different agent`() async throws {
        let now = Date().timeIntervalSince1970 * 1000
        let (transport, vm) = try await bootstrapped(makeViewModel(
            sessionKey: "agent:work:main",
            historyResponses: [historyPayload(sessionKey: "global", canonicalKey: "global", agentId: "work")],
            sessionRoutingContract: "global|main|main"))
        #expect(await MainActor.run { vm.messages.isEmpty })

        transport.emit(sessionMessageEvent(
            sessionKey: "global",
            agentId: "main",
            role: "user",
            text: "wrong global transcript",
            timestamp: now,
            messageId: "msg-global-main",
            messageSeq: 1))

        try await Task.sleep(nanoseconds: 100_000_000)
        #expect(await MainActor.run { vm.messages.isEmpty })
    }

    @Test func `exact ordinary session matches before agent bootstrap`() async {
        let matches = await MainActor.run {
            (
                OpenClawChatViewModel.matchesCurrentSessionKey(
                    incoming: "main",
                    agentId: "work",
                    current: "main",
                    mainSessionKey: "main"),
                OpenClawChatViewModel.matchesCurrentSessionKey(
                    incoming: "main",
                    agentId: "work",
                    current: "main",
                    mainSessionKey: "main",
                    activeAgentId: "main"))
        }
        #expect(matches.0)
        #expect(!matches.1)
    }

    @Test func `agent scoped opaque event matches only its presentation owner`() async {
        let matches = await MainActor.run {
            (
                OpenClawChatViewModel.matchesCurrentSessionKey(
                    incoming: "agent:reviewer:Matrix:Channel:!MixedRoom:example.org",
                    current: "Matrix:Channel:!MixedRoom:example.org",
                    mainSessionKey: "main",
                    activeAgentId: "reviewer"),
                OpenClawChatViewModel.matchesCurrentSessionKey(
                    incoming: "agent:reviewer:Matrix:Channel:!MixedRoom:example.org",
                    agentId: "work",
                    current: "Matrix:Channel:!MixedRoom:example.org",
                    mainSessionKey: "main",
                    activeAgentId: "reviewer"),
                OpenClawChatViewModel.matchesCurrentSessionKey(
                    incoming: "agent:reviewer:Matrix:Channel:!MixedRoom:example.org",
                    current: "Matrix:Channel:!MixedRoom:example.org",
                    mainSessionKey: "main",
                    activeAgentId: "work"))
        }

        #expect(matches.0)
        #expect(!matches.1)
        #expect(!matches.2)
    }

    @Test(arguments: [
        (
            "agent:ops:catalog:fixture:node%3ADevBox:Thread%3AA",
            "Agent:OPS:catalog:fixture:node%3ADevBox:Thread%3AA",
            "agent:ops:catalog:fixture:node%3ADevBox:thread%3Aa"),
        (
            "agent:ops:matrix:channel:!Room:Example.Org",
            "Agent:OPS:Matrix:Channel:!Room:Example.Org",
            "agent:ops:matrix:channel:!room:example.org"),
        (
            "agent:ops:matrix:channel:!Room:Example.Org:thread:$Event",
            "Agent:OPS:Matrix:Channel:!Room:Example.Org:THREAD:$Event",
            "agent:ops:matrix:channel:!Room:Example.Org:thread:$event"),
        (
            "agent:ops:signal:group:AbC123=",
            "Agent:OPS:Signal:Group:AbC123=",
            "agent:ops:signal:group:abc123="),
        (
            "agent:ops:signal:group:AbC123=:thread:xyz",
            "Agent:OPS:Signal:Group:AbC123=:Thread:XyZ",
            "agent:ops:signal:group:abc123=:thread:xyz"),
    ]) @MainActor
    func `session message events preserve opaque conversation identity`(
        keys: (selected: String, alias: String, distinct: String)) async throws
    {
        let (_, vm) = await makeViewModel(
            sessionKey: keys.selected,
            activeAgentId: "ops",
            historyResponses: [])
        defer { vm.detachTransport() }

        func deliver(sessionKey: String, text: String) throws {
            let event = try #require(OpenClawChatGatewayPayloadCodec.event(from: EventFrame(
                type: "event", event: "session.message",
                payload: AnyCodable([
                    "sessionKey": sessionKey,
                    "agentId": "ops",
                    "messageId": text,
                    "message": userText(text, at: 1).value,
                ]))))
            vm.handleTransportEvent(event)
        }

        try deliver(sessionKey: keys.distinct, text: "foreign conversation")
        #expect(vm.messages.isEmpty)

        try deliver(sessionKey: keys.alias, text: "selected conversation")
        #expect(vm.messages.flatMap(\.content).compactMap(\.text) == ["selected conversation"])
    }

    @Test func `ignores agent main session message for different current main alias`() async throws {
        let now = Date().timeIntervalSince1970 * 1000
        let (transport, vm) = try await bootstrapped(makeViewModel())
        #expect(await MainActor.run { vm.messages.isEmpty })

        transport.emit(sessionMessageEvent(
            sessionKey: "agent:sentinel:main",
            role: "user",
            text: "wrong agent transcript",
            timestamp: now,
            messageId: "msg-other-agent",
            messageSeq: 1))

        try await Task.sleep(nanoseconds: 100_000_000)
        #expect(await MainActor.run { vm.messages.isEmpty })
    }

    @Test func `appends external session assistant message while run pending`() async throws {
        let now = Date().timeIntervalSince1970 * 1000
        let (transport, vm) = try await bootstrapped(makeViewModel(
            sendMessageStatus: "pending"))
        #expect(await MainActor.run { vm.messages.isEmpty })

        await sendUserMessage(vm, text: "ping")?.value
        #expect(await MainActor.run { vm.pendingRunCount == 1 })

        transport.emit(sessionMessageEvent(
            role: "assistant",
            text: "agent reply",
            timestamp: now + 1,
            messageId: "msg-assistant-1",
            messageSeq: 2))

        await waitForObservedState {
            vm.messages.contains(where: { msg in
                msg.role == "assistant" &&
                    msg.content.first?.text == "agent reply"
            })
        }
    }

    @Test func `dedupes gateway echo of local user message`() async throws {
        let (transport, vm) = try await bootstrapped(makeViewModel(
            sendMessageHook: { runId in
                OpenClawChatSendResponse(runId: runId, status: "pending")
            }))
        #expect(await MainActor.run { vm.messages.isEmpty })

        let send = try #require(await sendUserMessage(vm, text: "echo me"))
        await send.value
        let runId = try await waitForLastSentRunId(transport)
        #expect(await MainActor.run {
            vm.messages.count == 1 && vm.messages.first?.content.first?.text == "echo me"
        })

        // Gateway echoes the same user turn over the session-message stream with a
        // server-assigned timestamp that differs from the optimistic local one.
        transport.emit(
            .sessionMessage(
                OpenClawSessionMessageEventPayload(
                    sessionKey: "agent:main:main",
                    message: OpenClawChatMessage(
                        role: "user",
                        content: [
                            OpenClawChatMessageContent(
                                type: "text",
                                text: "echo me",
                                mimeType: nil,
                                fileName: nil,
                                content: nil),
                        ],
                        timestamp: Date().timeIntervalSince1970 * 1000 + 5000,
                        idempotencyKey: "\(runId):user"),
                    messageId: "srv-echo-1",
                    messageSeq: 1)))

        try await Task.sleep(nanoseconds: 50_000_000)
        #expect(await MainActor.run {
            vm.messages.count(where: { msg in
                msg.role == "user" && msg.content.first?.text == "echo me"
            }) == 1
        })
    }

    @Test func `late correlated user echo replaces optimistic row after final`() async throws {
        let history = historyPayload()
        let (transport, vm) = try await bootstrapped(makeViewModel(
            historyResponses: [history, history],
            sendMessageStatus: "pending"))
        #expect(await MainActor.run { vm.messages.isEmpty })

        let send = try #require(await sendUserMessage(vm, text: "sensitive draft"))
        await send.value
        let runId = try await waitForLastSentRunId(transport)
        let optimisticID = try await MainActor.run {
            try #require(vm.messages.last(where: { $0.role == "user" })?.id)
        }

        let finalRefresh = await vm.handleTransportEvent(
            finalChatEvent(runId: runId))
        await finalRefresh?.value
        #expect(await MainActor.run { vm.pendingRunCount == 0 })

        let canonicalTimestamp = Date().timeIntervalSince1970 * 1000 + 5000
        await vm.handleTransportEvent(sessionMessageEvent(
            role: "user",
            text: "redacted canonical text",
            timestamp: canonicalTimestamp,
            idempotencyKey: "\(runId):user",
            messageId: "srv-late-user-echo",
            messageSeq: 2))

        #expect(await MainActor.run {
            vm.messages.count(where: { $0.role == "user" }) == 1 &&
                vm.messages.contains(where: { message in
                    message.id == optimisticID &&
                        message.content.first?.text == "redacted canonical text" &&
                        message.timestamp == canonicalTimestamp
                })
        })
    }

    @Test func `metadata free same text event cannot consume pending local identity`() async throws {
        let (transport, vm) = try await bootstrapped(makeViewModel(
            sendMessageStatus: "pending"))
        #expect(await MainActor.run { vm.messages.isEmpty })

        let send = try #require(await sendUserMessage(vm, text: "legacy echo"))
        await send.value
        let runId = try await waitForLastSentRunId(transport)
        let optimisticID = try await MainActor.run {
            try #require(vm.messages.last(where: { $0.role == "user" })?.id)
        }
        let canonicalTimestamp = Date().timeIntervalSince1970 * 1000 + 5000

        await vm.handleTransportEvent(sessionMessageEvent(
            role: "user",
            text: "legacy echo",
            timestamp: canonicalTimestamp,
            messageId: "srv-legacy-echo-1",
            messageSeq: 1))

        #expect(await MainActor.run {
            vm.messages.count(where: { message in
                message.role == "user" && message.content.first?.text == "legacy echo"
            }) == 2
        })

        let localCanonicalTimestamp = canonicalTimestamp + 1000
        await vm.handleTransportEvent(sessionMessageEvent(
            role: "user",
            text: "legacy echo",
            timestamp: localCanonicalTimestamp,
            idempotencyKey: "\(runId):user",
            messageId: "srv-local-echo-1",
            messageSeq: 2))

        #expect(await MainActor.run {
            vm.messages.count(where: { message in
                message.role == "user" && message.content.first?.text == "legacy echo"
            }) == 2 && vm.messages.contains(where: { message in
                message.id == optimisticID &&
                    message.timestamp == localCanonicalTimestamp &&
                    message.idempotencyKey == "\(runId):user"
            }) && vm.messages.contains(where: { message in
                message.timestamp == canonicalTimestamp && message.idempotencyKey == nil
            })
        })
    }

    @Test func `appends same content user transcript when it is not local echo`() async {
        let now = Date().timeIntervalSince1970 * 1000
        let (transport, vm) = await makeViewModel(
            historyResponses: [
                textHistory(userText("repeat", at: now)),
            ])

        await MainActor.run { vm.load() }
        await vm.bootstrapTask?.value
        #expect(await MainActor.run { vm.messages.count == 1 })

        transport.emit(sessionMessageEvent(
            role: "user",
            text: "repeat",
            timestamp: now + 1000,
            messageId: "msg-repeat-2",
            messageSeq: 2))

        await waitForObservedState {
            vm.messages.count(where: { msg in
                msg.role == "user" && msg.content.first?.text == "repeat"
            }) >= 2
        }
        #expect(await MainActor.run {
            vm.messages.count(where: { msg in
                msg.role == "user" && msg.content.first?.text == "repeat"
            }) == 2
        })
    }

    @Test func `ignores external session user message for other session`() async throws {
        let now = Date().timeIntervalSince1970 * 1000
        let (transport, vm) = try await bootstrapped(makeViewModel())
        #expect(await MainActor.run { vm.messages.isEmpty })

        transport.emit(sessionMessageEvent(
            sessionKey: "other",
            role: "user",
            text: "other transcript",
            timestamp: now,
            messageId: "msg-2",
            messageSeq: 2))

        try await Task.sleep(nanoseconds: 50_000_000)
        #expect(await MainActor.run { vm.messages.isEmpty })
    }

    @Test func `preserves message I ds across history refreshes`() async throws {
        let now = Date().timeIntervalSince1970 * 1000
        let history1 = textHistory(userText("hello", at: now))
        let history2 = textHistory(userText("hello", at: now), assistantText("world", at: now + 1))

        let (transport, vm) = await makeViewModel(historyResponses: [history1, history2])

        await MainActor.run { vm.load() }
        await vm.bootstrapTask?.value
        #expect(await MainActor.run { vm.messages.count == 1 })
        let firstIdBefore = try #require(await MainActor.run { vm.messages.first?.id })

        emitExternalFinal(transport: transport)

        await waitForObservedState { vm.messages.count >= 2 }
        #expect(await MainActor.run { vm.messages.count == 2 })
        let firstIdAfter = try #require(await MainActor.run { vm.messages.first?.id })
        #expect(firstIdAfter == firstIdBefore)
    }

    @Test func `clears streaming on external final event`() async throws {
        let sessionId = "sess-main"
        let history = historyPayload(sessionId: sessionId)
        let (transport, vm) = try await bootstrapped(
            makeViewModel(historyResponses: [history, history]),
            sessionId: sessionId)

        emitAssistantText(transport: transport, runId: sessionId, text: "external stream")
        emitToolStart(transport: transport, runId: sessionId)

        await waitForObservedState { vm.streamingAssistantText == "external stream" }
        await waitForObservedState { vm.pendingToolCalls.count >= 1 }
        #expect(await MainActor.run { vm.pendingToolCalls.count == 1 })

        emitExternalFinal(transport: transport)

        await waitForObservedState { vm.streamingAssistantText == nil }
        #expect(await MainActor.run { vm.pendingToolCalls.isEmpty })
    }

    @Test func `seq gap keeps the live reply until refreshed history settles it`() async throws {
        let now = Date().timeIntervalSince1970 * 1000
        let history1 = historyPayload()
        let history2 = textHistory(assistantText("resynced after gap", at: now))

        let gapHistory = SessionSubscribeGate()
        let gaps = AsyncCounter()

        let (transport, vm) = try await bootstrapped(makeViewModel(
            historyResponses: [history1, history2],
            requestHistoryHook: { _ in
                if await gaps.current() == 1 { await gapHistory.wait() }
            },
            sendMessageStatus: "pending"))
        await MainActor.run { vm.pendingRunRefreshDelaysMs = [] }

        let send = try #require(await sendUserMessage(vm, text: "hello"))
        await send.value
        #expect(await MainActor.run { vm.pendingRunCount == 1 })
        let runId = try await waitForLastSentRunId(transport)
        emitAssistantText(transport: transport, runId: runId, text: "stale partial")
        emitToolStart(transport: transport, runId: runId)
        await waitForObservedState { vm.streamingAssistantText == "stale partial" && vm.pendingToolCalls.count >= 1 }
        #expect(await MainActor.run {
            vm.streamingAssistantText == "stale partial" && vm.pendingToolCalls.count == 1
        })

        _ = await gaps.increment()
        let gapRefresh = await vm.handleTransportEvent(.seqGap)
        await gapHistory.waitUntilBlocked()
        #expect(await MainActor.run {
            vm.pendingRunCount == 1 && vm.streamingAssistantText == "stale partial" && vm.pendingToolCalls.count == 1
        })

        await gapHistory.release()
        await gapRefresh?.value
        #expect(await MainActor.run { vm.pendingRunCount == 0 })
        #expect(await MainActor.run { vm.messages.contains(where: { $0.role == "assistant" }) })
        #expect(await MainActor.run { vm.streamingAssistantText } == nil)
        #expect(await MainActor.run { vm.pendingToolCalls.isEmpty })
        #expect(await MainActor.run { vm.errorText == nil })
    }

    @Test func `session choices prefer main and recent`() async {
        let now = Date().timeIntervalSince1970 * 1000
        let recent = now - (2 * 60 * 60 * 1000)
        let recentOlder = now - (5 * 60 * 60 * 1000)
        let stale = now - (26 * 60 * 60 * 1000)
        let history = historyPayload()
        let sessions = sessionsResponse(
            [
                sessionEntry(key: "recent-1", updatedAt: recent),
                sessionEntry(key: "main", updatedAt: stale),
                sessionEntry(key: "recent-2", updatedAt: recentOlder),
                sessionEntry(key: "old-1", updatedAt: stale),
            ],
            ts: now)

        let (_, vm) = await makeViewModel(historyResponses: [history], sessionsResponses: [sessions])
        await MainActor.run { vm.load() }
        await vm.bootstrapTask?.value
        #expect(await MainActor.run { !vm.sessions.isEmpty })

        let keys = await MainActor.run { vm.sessionChoices.map(\.key) }
        #expect(keys == ["main", "recent-1", "recent-2"])
    }

    @Test func `context usage follows active session switches`() async {
        let sessions = sessionsResponse([
            sessionEntry(
                key: "main",
                updatedAt: 2,
                totalTokens: 20,
                totalTokensFresh: true,
                contextTokens: 100),
            sessionEntry(
                key: "other",
                updatedAt: 1,
                totalTokens: 80,
                totalTokensFresh: true,
                contextTokens: 100),
        ], ts: 1)
        let (_, vm) = await makeViewModel(
            historyResponses: mainAndOtherHistory(),
            sessionsResponses: [sessions, sessions])

        await MainActor.run { vm.load() }
        await vm.bootstrapTask?.value
        #expect(await MainActor.run { vm.contextUsageFraction == 0.2 })

        await MainActor.run { vm.switchSession(to: "other") }
        await vm.bootstrapTask?.value
        #expect(await MainActor.run { vm.contextUsageFraction == 0.8 })
    }

    @Test func `session choices include current when missing`() async {
        let now = Date().timeIntervalSince1970 * 1000
        let recent = now - (30 * 60 * 1000)
        let history = historyPayload(sessionKey: "custom", sessionId: "sess-custom")
        let sessions = sessionsResponse(
            sessionEntry(key: "main", updatedAt: recent),
            ts: now)

        let (_, vm) = await makeViewModel(
            sessionKey: "custom",
            historyResponses: [history],
            sessionsResponses: [sessions])
        await MainActor.run { vm.load() }
        await vm.bootstrapTask?.value
        #expect(await MainActor.run { !vm.sessions.isEmpty })

        let keys = await MainActor.run { vm.sessionChoices.map(\.key) }
        #expect(keys == ["main", "custom"])
    }

    @Test func `session choices use resolved main session key instead of literal main`() async {
        let now = Date().timeIntervalSince1970 * 1000
        let recent = now - (30 * 60 * 1000)
        let recentOlder = now - (90 * 60 * 1000)
        let history = historyPayload(sessionKey: "Luke’s MacBook Pro", sessionId: "sess-main")
        let sessions = sessionsResponse(
            [
                sessionEntry(
                    key: "Luke’s MacBook Pro",
                    updatedAt: recent,
                    displayName: "Luke’s MacBook Pro"),
                sessionEntry(key: "recent-1", updatedAt: recentOlder),
            ],
            ts: now,
            defaults: OpenClawChatSessionsDefaults(
                model: nil,
                contextTokens: nil,
                mainSessionKey: "Luke’s MacBook Pro"))

        let (_, vm) = await makeViewModel(
            sessionKey: "Luke’s MacBook Pro",
            historyResponses: [history],
            sessionsResponses: [sessions])
        await MainActor.run { vm.load() }
        await vm.bootstrapTask?.value
        #expect(await MainActor.run { !vm.sessions.isEmpty })

        let keys = await MainActor.run { vm.sessionChoices.map(\.key) }
        #expect(keys == ["Luke’s MacBook Pro", "recent-1"])
    }

    @Test func `session choices hide internal onboarding session`() async {
        let now = Date().timeIntervalSince1970 * 1000
        let recent = now - (2 * 60 * 1000)
        let recentOlder = now - (5 * 60 * 1000)
        let history = historyPayload(sessionKey: "agent:main:main", sessionId: "sess-main")
        let sessions = sessionsResponse(
            [
                sessionEntry(
                    key: "agent:main:onboarding",
                    updatedAt: recent,
                    displayName: "Luke’s MacBook Pro"),
                sessionEntry(
                    key: "agent:main:main",
                    updatedAt: recentOlder,
                    displayName: "Luke’s MacBook Pro"),
            ],
            ts: now,
            defaults: OpenClawChatSessionsDefaults(
                model: nil,
                contextTokens: nil,
                mainSessionKey: "agent:main:main"))

        let (_, vm) = await makeViewModel(
            sessionKey: "agent:main:main",
            historyResponses: [history],
            sessionsResponses: [sessions])
        await MainActor.run { vm.load() }
        await vm.bootstrapTask?.value
        #expect(await MainActor.run { !vm.sessions.isEmpty })

        let keys = await MainActor.run { vm.sessionChoices.map(\.key) }
        #expect(keys == ["agent:main:main"])
    }

    @Test func `new trigger starts fresh agent session without admin reset`() async throws {
        let before = textHistory(assistantText("before new", at: 1))
        let after = historyPayload(sessionKey: "agent:aiden:ios-new", sessionId: nil, messages: [])
        let sessions = sessionsResponse(
            sessionEntry(key: "agent:aiden:main", updatedAt: 1),
            ts: nil,
            defaults: OpenClawChatSessionsDefaults(
                model: nil,
                contextTokens: nil,
                mainSessionKey: "agent:aiden:main"))

        let (transport, vm) = try await bootstrapped(makeViewModel(
            historyResponses: [before, after],
            sessionsResponses: [sessions]))
        #expect(await MainActor.run { vm.messages.first?.content.first?.text == "before new" })

        await sendUserMessage(vm, text: "/new")?.value

        await vm.bootstrapTask?.value
        #expect(await MainActor.run { vm.sessionKey.hasPrefix("agent:aiden:ios-") && vm.messages.isEmpty })
        let createdKeys = await transport.calls.createdSessionKeys
        #expect(createdKeys.count == 1)
        #expect(createdKeys.first?.hasPrefix("agent:aiden:ios-") == true)
        #expect(await transport.calls.createdParentSessionKeys == ["main"])
        #expect(await transport.calls.resetSessionKeys.isEmpty)
        #expect(await transport.calls.sentRunIds.last == nil)

        await sendUserMessage(vm, text: "hello fresh session")?.value
        #expect(await transport.calls.sentSessionKeys.last?.hasPrefix("agent:aiden:ios-") == true)
    }

    @Test @MainActor
    func `new chat draft defers creation and settings until send`() async {
        let (transport, vm) = await makeViewModel(
            sessionKey: "agent:main:main",
            activeAgentId: "main",
            historyResponses: [],
            sessionsResponses: [sessionsResponse([])],
            modelResponses: [[modelChoice(id: "draft-model", name: "Draft model")]],
            historyResponseHook: { key, _, _ in
                historyPayload(sessionKey: key, sessionId: nil)
            })
        vm.load()
        await vm.bootstrapTask?.value

        #expect(vm.startNewChatDraft())
        let abandonedKey = vm.sessionKey
        await vm.bootstrapTask?.value
        #expect(vm.isNewChatDraft)
        #expect(await transport.calls.createdSessionKeys.isEmpty)
        #expect(await transport.calls.sentRunIds.isEmpty)

        vm.input = "Keep this draft"
        let excerpt = OpenClawChatReplyTarget(messageID: UUID(), excerpt: "# marker\n*item*", senderLabel: "Agent")
        vm.replyTarget = excerpt
        #expect(vm.startNewChatDraft(agentID: "reviewer"))
        let submittedKey = vm.sessionKey
        await vm.bootstrapTask?.value
        #expect(vm.input == "Keep this draft")
        #expect(vm.replyTarget == excerpt)
        #expect(vm.savedReplyTargetsBySession[abandonedKey] == nil)
        #expect(submittedKey != abandonedKey)
        #expect(submittedKey.hasPrefix("agent:reviewer:ios-"))
        vm.selectModel("anthropic/draft-model")
        vm.selectThinkingLevel("high")
        await vm.waitForPendingSessionSettings(in: submittedKey)
        #expect(await transport.calls.sessionSettingsPatches.isEmpty)
        #expect(await transport.calls.createdSessionKeys.isEmpty)
        #expect(vm.sessions.allSatisfy { $0.key != submittedKey && $0.key != abandonedKey })
        #expect(vm.sessionChoices.allSatisfy { $0.key != submittedKey && $0.key != abandonedKey })

        await sendUserMessage(vm, text: "First message")?.value
        #expect(await transport.calls.sentSessionKeys.last == submittedKey)
        #expect(await transport.sentMessages() == ["> **Agent:**\n> \\# marker\n> \\*item\\*\n\nFirst message"])
        let patches = await transport.calls.sessionSettingsPatches
        #expect(patches.count == 1)
        #expect((patches.first?.model ?? nil) == "anthropic/draft-model")
        #expect((patches.first?.thinkingLevel ?? nil) == "high")
        #expect(!vm.isNewChatDraft)
    }

    @Test func `new trigger falls back to reset when create session is unsupported`() async throws {
        let before = textHistory(assistantText("before new", at: 1))
        let after = textHistory(assistantText("after reset fallback", at: 2))
        let unsupported = NSError(
            domain: "OpenClawChatTransport",
            code: 0,
            userInfo: [NSLocalizedDescriptionKey: "sessions.create not supported by this transport"])

        let (transport, vm) = try await bootstrapped(makeViewModel(
            historyResponses: [before, after],
            createSessionHook: { _, _ in throw unsupported }))
        #expect(await MainActor.run { vm.messages.first?.content.first?.text == "before new" })

        await sendUserMessage(vm, text: "/new")?.value

        #expect(await transport.calls.resetSessionKeys == ["main"])
        await vm.bootstrapTask?.value
        #expect(await MainActor.run { vm.messages.first?.content.first?.text == "after reset fallback" })
        #expect(await transport.calls.createdSessionKeys.isEmpty)
        #expect(await MainActor.run { vm.sessionKey } == "main")
        #expect(await MainActor.run { vm.errorText } == nil)
        #expect(await transport.calls.sentRunIds.last == nil)
    }

    @Test func `default create session overload rejects unsupported agent and base ref options`() async throws {
        let (transport, _) = await makeViewModel()

        await #expect(throws: (any Error).self) {
            _ = try await transport.createSession(
                key: "next",
                label: nil,
                agentID: nil,
                parentSessionKey: nil,
                worktree: true,
                worktreeBaseRef: "release/2026.7")
        }
        await #expect(throws: (any Error).self) {
            _ = try await transport.createSession(
                key: "next",
                label: nil,
                agentID: "reviewer",
                parentSessionKey: nil,
                worktree: nil,
                worktreeBaseRef: nil)
        }
        #expect(await transport.calls.createdSessionKeys.isEmpty)

        let created = try await transport.createSession(
            key: "next",
            label: nil,
            agentID: nil,
            parentSessionKey: nil,
            worktree: nil,
            worktreeBaseRef: nil)
        #expect(created.key == "next")
        #expect(await transport.calls.createdSessionKeys == ["next"])
    }

    @Test func `new trigger keeps selected global agent scope`() async throws {
        let (transport, vm) = try await bootstrapped(makeViewModel(
            sessionKey: "global",
            activeAgentId: "reviewer",
            historyResponses: [historyPayload(sessionKey: "global"), historyPayload()]))

        await sendUserMessage(vm, text: "/new")?.value

        await vm.bootstrapTask?.value
        #expect(await MainActor.run { vm.sessionKey.hasPrefix("agent:reviewer:ios-") })
        #expect(await transport.calls.createdSessionKeys.first?.hasPrefix("agent:reviewer:ios-") == true)
        #expect(await transport.calls.createdParentSessionKeys == ["global"])
    }

    @Test func `new trigger prefers explicit session agent over ambient agent`() async throws {
        let (transport, vm) = try await bootstrapped(makeViewModel(
            sessionKey: "agent:alice:main",
            activeAgentId: "main",
            historyResponses: [historyPayload(sessionKey: "agent:alice:main"), historyPayload()]))

        await sendUserMessage(vm, text: "/new")?.value

        await vm.bootstrapTask?.value
        #expect(await MainActor.run { vm.sessionKey.hasPrefix("agent:alice:ios-") })
        #expect(await transport.calls.createdSessionKeys.first?.hasPrefix("agent:alice:ios-") == true)
        #expect(await transport.calls.createdParentSessionKeys == ["agent:alice:main"])
    }

    @Test func `send attempts request when cached health is stale false`() async {
        let (transport, vm) = await makeViewModel(
            healthResponses: [false])
        await MainActor.run { vm.load() }
        await vm.bootstrapTask?.value
        #expect(await MainActor.run { vm.sessionId == "sess-main" && !vm.healthOK })

        await sendUserMessage(vm, text: "hello despite stale health")?.value

        #expect(await transport.calls.sentSessionKeys.last == "main")
        #expect(await MainActor.run { vm.errorText } == nil)
    }

    @Test func `reset trigger resets session and reloads history`() async throws {
        let before = textHistory(assistantText("before reset", at: 1))
        let after = textHistory(assistantText("after reset", at: 2))

        let (transport, vm) = try await bootstrapped(makeViewModel(historyResponses: [before, after]))
        #expect(await MainActor.run { vm.messages.first?.content.first?.text == "before reset" })

        await sendUserMessage(vm, text: "/reset")?.value

        #expect(await transport.calls.resetSessionKeys == ["main"])
        await vm.bootstrapTask?.value
        #expect(await MainActor.run { vm.messages.first?.content.first?.text == "after reset" })
        #expect(await transport.calls.sentRunIds.last == nil)
    }

    @Test func `composer capabilities patch permission and sparse tool overrides`() async throws {
        let skill = OpenClawChatComposerSkill(
            key: "release",
            name: "Release",
            baseEnabled: true,
            missingDependencies: false,
            blocked: false)
        let disabledSkill = OpenClawChatComposerSkill(
            key: "disabled",
            name: "Disabled",
            baseEnabled: false,
            missingDependencies: false,
            blocked: false)
        let catalog = OpenClawChatComposerCapabilityCatalog(
            sessionSettingsAvailable: true,
            webSearchBaseEnabled: true,
            webSearchAvailable: true,
            skills: [skill, disabledSkill],
            skillsAvailable: true,
            permissionMutationAvailable: true,
            sessionSettingsCASAvailable: true,
            toolOverrideMutationAvailable: true,
            canSelectFullPermission: true)
        let (transport, vm) = try await bootstrapped(makeViewModel(
            historyResponses: [historyPayload(
                hasActiveRun: true,
                activeRunIds: ["run-active"])],
            sessionsResponses: [sessionsResponse([
                sessionEntry(
                    permissionMode: .guarded,
                    hasActiveRun: true,
                    activeRunIds: ["run-active"]),
            ])],
            composerCapabilityCatalog: catalog))
        await vm.loadComposerCapabilities()

        #expect(await MainActor.run { vm.composerPermissionMode } == .guarded)
        #expect(await MainActor.run { vm.composerWebSearchEnabled })
        await MainActor.run { vm.toggleComposerSkill(disabledSkill) }
        #expect(await transport.calls.sessionSettingsPatches.isEmpty)
        await MainActor.run { vm.selectComposerPermissionMode(.full) }
        await vm.waitForPendingSessionSettings(for: vm.currentModelPatchTarget())
        #expect(await transport.calls.sessionSettingsPatches.count == 1)
        #expect(await MainActor.run { !vm.composerCapabilityMutationDisabled })
        #expect(await MainActor.run { vm.composerPermissionMode } == .full)
        #expect(await MainActor.run { vm.composerCapabilityNotice } == "New permissions apply to the next reply.")
        await MainActor.run { vm.dismissComposerCapabilityNotice() }
        #expect(await MainActor.run { vm.composerCapabilityNotice } == nil)

        await MainActor.run { vm.toggleComposerWebSearch() }
        await vm.waitForPendingSessionSettings(for: vm.currentModelPatchTarget())
        #expect(await transport.calls.sessionSettingsPatches.count == 2)
        #expect(await MainActor.run { !vm.composerCapabilityMutationDisabled })
        #expect(await MainActor.run { !vm.composerWebSearchEnabled })
        #expect(await MainActor.run { vm.composerCapabilityNotice } ==
            "Tool changes apply to the next reply.")
        await MainActor.run { vm.dismissComposerCapabilityNotice() }

        await MainActor.run { vm.toggleComposerSkill(skill) }
        await vm.waitForPendingSessionSettings(for: vm.currentModelPatchTarget())
        #expect(await transport.calls.sessionSettingsPatches.count == 3)
        #expect(await MainActor.run { !vm.composerCapabilityMutationDisabled })
        let patches = await transport.calls.sessionSettingsPatches
        #expect(patches.allSatisfy { $0.expectedSessionID == "sess-main" })
        #expect((patches[0].permissionMode ?? nil) == .full)
        #expect((patches[0].expectedPermissionMode ?? nil) == .guarded)
        #expect(patches[0].expectedToolOverrides == nil)
        #expect(patches[1].expectedPermissionMode == nil)
        #expect(patches[1].expectedToolOverrides.map { $0 == nil } == true)
        #expect((patches[1].toolOverrides ?? nil)?.webSearch == false)
        #expect((patches[2].expectedToolOverrides ?? nil)?.webSearch == false)
        #expect((patches[2].toolOverrides ?? nil)?.skills["release"] == false)
        #expect(await MainActor.run { vm.composerCapabilityNotice } ==
            "Tool changes apply to the next reply.")
    }

    @Test func `restrictive composer patch serializes ahead of immediate send`() async throws {
        let patchCalls = AsyncCounter()
        let releasePatch = AsyncGate()
        let catalog = permissionPatchCatalog()
        let (transport, vm) = try await bootstrapped(makeViewModel(
            sessionsResponses: composerSessions(sessionId: "sess-main", permissionMode: .full),
            sessionSettingsPatchHook: { patch in
                guard patch.permissionMode == .some(.guarded) else { return nil }
                _ = await patchCalls.increment()
                await releasePatch.wait()
                return nil
            },
            composerCapabilityCatalog: catalog), sessionId: "sess-main")
        await vm.loadComposerCapabilities()

        await MainActor.run { vm.selectComposerPermissionMode(.guarded) }
        await patchCalls.wait { $0 >= 1 }
        #expect(await patchCalls.current() == 1)
        let send = await MainActor.run {
            vm.input = "wait for restrictions"
            return vm.send(queueMode: nil) { Issue.record("An earlier send must not dismiss a newer draft") }
        }
        try await Task.sleep(for: .milliseconds(50))
        await MainActor.run { vm.input = "next draft" }

        #expect(await transport.calls.sentRunIds.isEmpty)
        #expect(await transport.calls.sessionSettingsTargets.map(\.sessionKey) == ["main"])
        #expect(await transport.calls.sessionSettingsTargets.map(\.agentID) == [nil])
        #expect(await transport.calls.sessionSettingsPatches.map(\.expectedSessionID) == ["sess-main"])

        await releasePatch.open()
        await send?.value
        #expect(await MainActor.run { vm.input } == "next draft")
        #expect(await MainActor.run { vm.composerPermissionMode } == .guarded)
        #expect(await transport.calls.sentRunIds.count == 1)
        #expect(await transport.calls.sentSettingsExpectations == [
            OpenClawChatSessionSettingsExpectation(
                permissionMode: .guarded,
                toolOverrides: nil),
        ])
        let sentAgentIDs = await transport.calls.sentAgentIDs
        #expect(sentAgentIDs.count == 1)
        #expect(sentAgentIDs[0] == nil)
    }

    @Test func `failed restrictive composer patch blocks only its dependent send`() async throws {
        let patchStarted = AsyncGate()
        let catalog = permissionPatchCatalog()
        let (transport, vm) = try await bootstrapped(makeViewModel(
            sessionsResponses: composerSessions(sessionId: "sess-main", permissionMode: .full),
            sessionSettingsPatchHook: { patch in
                guard patch.permissionMode == .some(.guarded) else { return nil }
                await patchStarted.open()
                try await Task.sleep(for: OpenClawChatViewModel.settingsFlushBeforeSend + .milliseconds(200))
                throw NSError(
                    domain: "ChatViewModelTests",
                    code: 1,
                    userInfo: [NSLocalizedDescriptionKey: "Restriction was not saved."])
            },
            composerCapabilityCatalog: catalog), sessionId: "sess-main")
        await vm.loadComposerCapabilities()

        let send = await MainActor.run {
            vm.selectComposerPermissionMode(.guarded)
            vm.input = "do not send with full access"
            return vm.send(queueMode: nil) { Issue.record("A rejected settings change must not accept the draft") }
        }
        await patchStarted.wait()
        await send?.value
        #expect(await MainActor.run {
            vm.input == "do not send with full access" &&
                vm.errorText == "Couldn’t send your message."
        })

        #expect(await transport.calls.sentRunIds.isEmpty)
        #expect(await MainActor.run { vm.composerPermissionMode } == .full)

        await confirmation("Retry accepts the same draft once") { accepted in
            let retry = await vm.send(queueMode: nil) { accepted() }
            await retry?.value
        }
        #expect(await transport.calls.sentRunIds.count == 1)
        #expect(await transport.calls.sentSettingsExpectations == [
            OpenClawChatSessionSettingsExpectation(
                permissionMode: .full,
                toolOverrides: nil),
        ])
    }

    @Test func `session settings conflict preserves the draft before run admission`() async throws {
        let catalog = permissionPatchCatalog()
        let (transport, vm) = try await bootstrapped(makeViewModel(
            sessionsResponses: composerSessions(sessionId: "sess-main", permissionMode: .guarded),
            composerCapabilityCatalog: catalog,
            sendMessageHook: { _ in
                throw GatewayResponseError(
                    method: "chat.send",
                    code: "INVALID_REQUEST",
                    message: "Session settings changed before send. Retry.",
                    details: [
                        "reason": AnyCodable(OpenClawChatSessionSettingsContract.changedErrorReason),
                    ])
            }), sessionId: "sess-main")
        await vm.loadComposerCapabilities()

        await sendUserMessage(vm, text: "keep this draft")?.value
        #expect(await MainActor.run {
            vm.input == "keep this draft" &&
                vm.errorText == "Couldn’t send your message."
        })

        #expect(await transport.calls.sentSettingsExpectations == [
            OpenClawChatSessionSettingsExpectation(
                permissionMode: .guarded,
                toolOverrides: nil),
        ])
    }

    @Test func `agent filtered skill can be enabled for the current session`() async throws {
        let skill = OpenClawChatComposerSkill(
            key: "weather",
            name: "Weather",
            baseEnabled: true,
            missingDependencies: false,
            blocked: false,
            agentFiltered: true)
        let catalog = OpenClawChatComposerCapabilityCatalog(
            sessionSettingsAvailable: true,
            skills: [skill],
            skillsAvailable: true,
            toolOverrideMutationAvailable: true)
        let (transport, vm) = try await bootstrapped(makeViewModel(
            sessionsResponses: composerSessions(sessionId: "sess-main"),
            composerCapabilityCatalog: catalog), sessionId: "sess-main")
        await vm.loadComposerCapabilities()

        #expect(await MainActor.run { !vm.composerSkillEnabled(skill) })
        #expect(await MainActor.run { vm.composerSkillDisabledReason(skill) } == nil)
        #expect(await MainActor.run { vm.composerSkillStatusMessage(skill) } ==
            "Off for this agent. Turn it on for this chat.")

        await MainActor.run { vm.toggleComposerSkill(skill) }
        await vm.waitForPendingSessionSettings(for: vm.currentModelPatchTarget())
        #expect(await transport.calls.sessionSettingsPatches.count == 1)
        #expect(await MainActor.run { !vm.composerCapabilityMutationDisabled })

        let patch = try #require(await transport.calls.sessionSettingsPatches.first)
        #expect((patch.toolOverrides ?? nil)?.skills["weather"] == true)
        #expect(await MainActor.run { vm.composerSkillEnabled(skill) })
    }

    @Test func `turning a skill on inserts it only after the change is saved`() async throws {
        let skill = OpenClawChatComposerSkill(
            key: "release",
            name: "Release",
            baseEnabled: true,
            missingDependencies: false,
            blocked: false,
            agentFiltered: true)
        let catalog = OpenClawChatComposerCapabilityCatalog(
            sessionSettingsAvailable: true,
            skills: [skill],
            skillsAvailable: true,
            permissionMutationAvailable: true,
            sessionSettingsCASAvailable: true,
            toolOverrideMutationAvailable: true)
        let failNext = TestFlag()
        let (transport, vm) = try await bootstrapped(makeViewModel(
            sessionsResponses: composerSessions(sessionId: nil),
            sessionSettingsPatchHook: { _ in
                if await failNext.take() {
                    throw NSError(domain: "Test", code: 1, userInfo: [NSLocalizedDescriptionKey: "Couldn’t save."])
                }
                return nil
            },
            composerCapabilityCatalog: catalog))
        await vm.loadComposerCapabilities()
        await MainActor.run { vm.input = "Check the release" }
        #expect(await MainActor.run { !vm.composerSkillEnabled(skill) })

        await failNext.set()
        #expect(await vm.turnOnComposerSkillAndInsert(skill) == false)
        #expect(await transport.calls.sessionSettingsPatches.count == 1)
        #expect(await MainActor.run { vm.input } == "Check the release")
        #expect(await MainActor.run { !vm.composerSkillEnabled(skill) })
        #expect(await MainActor.run { vm.composerCapabilityErrorMessage } == "Couldn’t save.")

        #expect(await vm.turnOnComposerSkillAndInsert(skill))
        #expect(await MainActor.run { vm.composerSkillEnabled(skill) })
        #expect(await MainActor.run { vm.input } == "/release Check the release")
    }

    @Test(arguments: [false, true])
    @MainActor func `a pending skill activation respects a newer command`(sending: Bool) async throws {
        let skill = OpenClawChatComposerSkill(
            key: "first",
            name: "First",
            baseEnabled: true,
            missingDependencies: false,
            blocked: false,
            agentFiltered: true)
        let gate = AsyncGate()
        let (transport, vm) = try await bootstrapped(makeViewModel(
            sessionsResponses: composerSessions(sessionId: nil),
            sessionSettingsPatchHook: { _ in
                await gate.wait()
                return nil
            },
            composerCapabilityCatalog: .init(
                sessionSettingsAvailable: true,
                skills: [skill],
                skillsAvailable: true,
                toolOverrideMutationAvailable: true)))
        await vm.loadComposerCapabilities()
        vm.input = "draft"
        let activation = Task { await vm.turnOnComposerSkillAndInsert(skill) }
        await transport.waitForState { !$0.sessionSettingsPatches.isEmpty }
        let submission: Task<Void, Never>?
        if sending {
            vm.preparingAttachments = [
                .init(id: UUID(), fileName: "photo.jpg", mimeType: "image/jpeg", preview: nil, durationSeconds: nil),
            ]
            submission = vm.send()
            #expect(submission != nil)
        } else {
            vm.input = "/second draft"
            submission = nil
        }
        await gate.open()

        #expect(await activation.value == false)
        #expect(vm.composerSkillEnabled(skill))
        #expect(vm.input == (sending ? "" : "/second draft"))
        submission?.cancel()
        await submission?.value
    }

    @Test func `old gateway hides capability controls and rejects their mutations`() async throws {
        let skill = OpenClawChatComposerSkill(
            key: "weather",
            name: "Weather",
            baseEnabled: true,
            missingDependencies: false,
            blocked: false)
        let catalog = OpenClawChatComposerCapabilityCatalog(
            sessionSettingsAvailable: false,
            webSearchAvailable: true,
            skills: [skill],
            skillsAvailable: true,
            permissionMutationAvailable: true,
            toolOverrideMutationAvailable: true,
            canSelectFullPermission: true)
        let (transport, vm) = try await bootstrapped(makeViewModel(
            sessionsResponses: composerSessions(sessionId: "sess-main", permissionMode: .guarded),
            composerCapabilityCatalog: catalog), sessionId: "sess-main")
        await vm.loadComposerCapabilities()

        #expect(await MainActor.run { !vm.composerCapabilityControlsAvailable })
        #expect(await MainActor.run { vm.composerCapabilityMutationDisabled })
        await MainActor.run {
            vm.selectComposerPermissionMode(.full)
            vm.toggleComposerWebSearch()
            vm.toggleComposerSkill(skill)
        }
        try await Task.sleep(for: .milliseconds(20))
        #expect(await transport.calls.sessionSettingsPatches.isEmpty)
    }

    @Test func `effort settings stay unchanged without effort access`() async throws {
        let writeCatalog = OpenClawChatComposerCapabilityCatalog(
            sessionSettingsAvailable: true,
            modelMutationAvailable: true,
            effortMutationAvailable: false)
        let (transport, vm) = try await bootstrapped(makeViewModel(
            sessionsResponses: composerSessions(sessionId: "sess-main"),
            composerCapabilityCatalog: writeCatalog), sessionId: "sess-main")
        await vm.loadComposerCapabilities()

        #expect(await MainActor.run { vm.composerModelMutationAvailable })
        #expect(await MainActor.run { !vm.composerEffortMutationAvailable })
        await MainActor.run {
            vm.selectThinkingLevel("high")
            vm.selectFastMode("on")
            vm.selectVerboseLevel("full")
        }
        try await Task.sleep(for: .milliseconds(20))
        #expect(await transport.calls.sessionSettingsPatches.isEmpty)
    }

    @Test func `write scope permits effort but keeps tool details admin only`() async throws {
        let writeCatalog = OpenClawChatComposerCapabilityCatalog(
            sessionSettingsAvailable: true,
            modelMutationAvailable: true,
            effortMutationAvailable: true)
        let (transport, vm) = try await bootstrapped(makeViewModel(
            sessionsResponses: composerSessions(sessionId: "sess-main"),
            composerCapabilityCatalog: writeCatalog), sessionId: "sess-main")
        await vm.loadComposerCapabilities()

        #expect(await MainActor.run { !vm.composerVerboseMutationAvailable })
        await MainActor.run { vm.selectVerboseLevel("full") }
        await vm.waitForPendingSessionSettings(for: vm.currentModelPatchTarget())
        #expect(await transport.calls.sessionSettingsPatches.isEmpty)
    }

    @Test func `composer connector and tool access mutations preserve effective state`() async throws {
        let tool = OpenClawChatComposerTool(
            name: "create_issue",
            label: "Create issue",
            baseEnabled: true,
            sessionDenied: true)
        let connector = OpenClawChatComposerConnector(
            name: "github",
            baseEnabled: true,
            tools: [tool])
        let catalog = OpenClawChatComposerCapabilityCatalog(
            sessionSettingsAvailable: true,
            connectors: [connector],
            connectorsAvailable: true,
            toolAccessAvailable: true,
            sessionSettingsCASAvailable: true,
            toolOverrideMutationAvailable: true)
        let (transport, vm) = try await bootstrapped(makeViewModel(
            sessionsResponses: composerSessions(
                sessionId: nil,
                toolOverrides: OpenClawChatSessionToolOverrides(mcpToolsDeny: ["github": ["create_issue"]])),
            composerCapabilityCatalog: catalog))
        await vm.loadComposerCapabilities()

        #expect(await vm.createIssueEnabled == false)
        await MainActor.run { vm.toggleComposerConnector(connector) }
        await vm.waitForPendingSessionSettings(for: vm.currentModelPatchTarget())
        #expect(await transport.calls.sessionSettingsPatches.count == 1)
        #expect(await MainActor.run { !vm.composerCapabilityMutationDisabled })
        #expect(await MainActor.run { !vm.composerConnectorEnabled(connector) })

        await MainActor.run {
            vm.toggleComposerTool(server: "github", tool: "create_issue")
        }
        await vm.waitForPendingSessionSettings(for: vm.currentModelPatchTarget())
        #expect(await transport.calls.sessionSettingsPatches.count == 2)
        #expect(await MainActor.run { !vm.composerCapabilityMutationDisabled })

        let patches = await transport.calls.sessionSettingsPatches
        #expect((patches[0].toolOverrides ?? nil)?.mcpServers["github"] == false)
        #expect((patches[1].toolOverrides ?? nil)?.mcpToolsDeny["github"] == nil)
        #expect(await vm.createIssueEnabled == true)

        await MainActor.run { vm.clearComposerToolOverrides() }
        await vm.waitForPendingSessionSettings(for: vm.currentModelPatchTarget())
        #expect(await transport.calls.sessionSettingsPatches.count == 3)
        #expect(await MainActor.run { !vm.composerCapabilityMutationDisabled })
        #expect(await (transport.calls.sessionSettingsPatches)[2].toolOverrides == .some(nil))
        #expect(await MainActor.run { vm.composerCapabilityNotice } ==
            "Tool overrides will be cleared for the next reply.")
    }

    @Test func `composer tool toggles use authoritative session denial instead of catalog baseline`() async throws {
        let tool = OpenClawChatComposerTool(
            name: "create_issue",
            label: "Create issue",
            sessionDenied: true)
        let catalog = OpenClawChatComposerCapabilityCatalog(
            sessionSettingsAvailable: true,
            connectors: [OpenClawChatComposerConnector(
                name: "github",
                baseEnabled: true,
                tools: [tool])],
            connectorsAvailable: true,
            toolAccessAvailable: true,
            sessionSettingsCASAvailable: true,
            toolOverrideMutationAvailable: true)
        let denied = OpenClawChatSessionToolOverrides(
            mcpToolsDeny: ["github": ["create_issue"]])
        let (transport, vm) = try await bootstrapped(makeViewModel(
            sessionsResponses: composerSessions(sessionId: nil, toolOverrides: denied),
            composerCapabilityCatalog: catalog))
        await vm.loadComposerCapabilities()

        #expect(await vm.createIssueEnabled == false)
        await MainActor.run { vm.toggleComposerTool(server: "github", tool: "create_issue") }
        await vm.waitForPendingSessionSettings(for: vm.currentModelPatchTarget())
        #expect(await transport.calls.sessionSettingsPatches.count == 1)
        #expect(await MainActor.run { !vm.composerCapabilityMutationDisabled })
        #expect(await vm.createIssueEnabled == true)
        #expect(await transport.calls.sessionSettingsPatches[0].toolOverrides == .some(nil))

        await MainActor.run { vm.toggleComposerTool(server: "github", tool: "create_issue") }
        await vm.waitForPendingSessionSettings(for: vm.currentModelPatchTarget())
        #expect(await transport.calls.sessionSettingsPatches.count == 2)
        #expect(await MainActor.run { !vm.composerCapabilityMutationDisabled })
        #expect(await vm.createIssueEnabled == false)
        let denialPatches = await transport.calls.sessionSettingsPatches
        #expect((denialPatches[1].toolOverrides ?? nil)?
            .mcpToolsDeny["github"] == ["create_issue"])

        await MainActor.run { vm.clearComposerToolOverrides() }
        await vm.waitForPendingSessionSettings(for: vm.currentModelPatchTarget())
        #expect(await transport.calls.sessionSettingsPatches.count == 3)
        #expect(await MainActor.run { !vm.composerCapabilityMutationDisabled })
        #expect(await vm.createIssueEnabled == true)
    }

    @Test func `unrelated sparse override preserves effective tool denial`() async throws {
        let tool = OpenClawChatComposerTool(
            name: "create_issue",
            label: "Create issue",
            sessionDenied: true)
        let catalog = OpenClawChatComposerCapabilityCatalog(
            sessionSettingsAvailable: true,
            webSearchBaseEnabled: true,
            webSearchAvailable: true,
            connectors: [OpenClawChatComposerConnector(
                name: "github",
                baseEnabled: true,
                tools: [tool])],
            connectorsAvailable: true,
            toolAccessAvailable: true,
            toolOverrideMutationAvailable: true)
        let (transport, vm) = try await bootstrapped(makeViewModel(
            sessionsResponses: composerSessions(
                sessionId: "sess-main",
                toolOverrides: OpenClawChatSessionToolOverrides(webSearch: false)),
            composerCapabilityCatalog: catalog), sessionId: "sess-main")
        await vm.loadComposerCapabilities()

        #expect(await vm.createIssueEnabled == false)
        await MainActor.run { vm.toggleComposerTool(server: "github", tool: "create_issue") }
        await vm.waitForPendingSessionSettings(for: vm.currentModelPatchTarget())
        #expect(await transport.calls.sessionSettingsPatches.count == 1)
        #expect(await MainActor.run { !vm.composerCapabilityMutationDisabled })

        let patch = try #require(await transport.calls.sessionSettingsPatches.first)
        #expect((patch.toolOverrides ?? nil)?.webSearch == false)
        #expect((patch.toolOverrides ?? nil)?.mcpToolsDeny["github"] == nil)
    }

    @Test func `composer tool state toggles and clears an inherited effective denial`() async throws {
        let deniedTool = OpenClawChatComposerTool(
            name: "create_issue",
            label: "Create issue",
            sessionDenied: true)
        let allowedTool = OpenClawChatComposerTool(
            name: "create_issue",
            label: "Create issue")
        let catalog: @Sendable (OpenClawChatComposerTool) -> OpenClawChatComposerCapabilityCatalog = { tool in
            OpenClawChatComposerCapabilityCatalog(
                sessionSettingsAvailable: true,
                connectors: [OpenClawChatComposerConnector(
                    name: "github",
                    baseEnabled: true,
                    tools: [tool])],
                connectorsAvailable: true,
                toolAccessAvailable: true,
                toolOverrideMutationAvailable: true)
        }
        let catalogLoads = AsyncCounter()
        let (transport, vm) = try await bootstrapped(makeViewModel(
            sessionsResponses: composerSessions(sessionId: nil),
            composerCapabilityCatalogHook: { _, _ in
                switch await catalogLoads.increment() {
                case 1, 3:
                    catalog(deniedTool)
                default:
                    catalog(allowedTool)
                }
            }))
        await vm.loadComposerCapabilities()

        #expect(await vm.createIssueEnabled == false)

        await MainActor.run { vm.toggleComposerTool(server: "github", tool: "create_issue") }
        await vm.waitForPendingSessionSettings(for: vm.currentModelPatchTarget())
        #expect(await transport.calls.sessionSettingsPatches.count == 1)
        #expect(await MainActor.run {
            !vm.composerCapabilityMutationDisabled &&
                vm.createIssueEnabled == true
        })
        #expect(await transport.calls.sessionSettingsPatches[0].toolOverrides == .some(nil))

        await MainActor.run { vm.toggleComposerTool(server: "github", tool: "create_issue") }
        await vm.waitForPendingSessionSettings(for: vm.currentModelPatchTarget())
        #expect(await transport.calls.sessionSettingsPatches.count == 2)
        #expect(await MainActor.run {
            !vm.composerCapabilityMutationDisabled &&
                vm.createIssueEnabled == false
        })
        #expect(await (transport.calls.sessionSettingsPatches[1].toolOverrides ?? nil)?
            .mcpToolsDeny["github"] == ["create_issue"])

        await MainActor.run { vm.clearComposerToolOverrides() }
        await vm.waitForPendingSessionSettings(for: vm.currentModelPatchTarget())
        #expect(await transport.calls.sessionSettingsPatches.count == 3)
        #expect(await MainActor.run {
            !vm.composerCapabilityMutationDisabled &&
                vm.createIssueEnabled == true
        })
        #expect(await transport.calls.sessionSettingsPatches[2].toolOverrides == .some(nil))
    }

    @Test func `a failed capability load names the access reason, not a save`() async {
        let catalog = OpenClawChatComposerCapabilityCatalog(
            sessionSettingsAvailable: true,
            sessionSettingsCASAvailable: true)
        let (_, vm) = await makeViewModel(
            composerCapabilityCatalog: catalog)
        await vm.loadComposerCapabilities()

        #expect(await MainActor.run { vm.composerCapabilityErrorMessage } != nil)
        #expect(await MainActor.run { vm.composerPermissionMutationDisabledReason } ==
            "You need write access to change permissions.")
        #expect(await MainActor.run { vm.composerToolOverrideMutationDisabledReason } ==
            "You need admin access to change tools.")
    }

    @Test func `composer capability reasons name access and skill blockers`() async {
        let missing = OpenClawChatComposerSkill(
            key: "missing",
            name: "Missing",
            baseEnabled: true,
            missingDependencies: true,
            blocked: false)
        let blocked = OpenClawChatComposerSkill(
            key: "blocked",
            name: "Blocked",
            baseEnabled: true,
            missingDependencies: false,
            blocked: true)
        let disabled = OpenClawChatComposerSkill(
            key: "disabled",
            name: "Disabled",
            baseEnabled: false,
            missingDependencies: false,
            blocked: false)
        let catalog = OpenClawChatComposerCapabilityCatalog(
            sessionSettingsAvailable: true,
            webSearchAvailable: false,
            skills: [missing, blocked, disabled],
            skillsAvailable: true,
            permissionMutationAvailable: false,
            sessionSettingsCASAvailable: true,
            toolOverrideMutationAvailable: false,
            canSelectFullPermission: false,
            loadFailureMessage: "Could not load Web Search.")
        let (_, vm) = await makeViewModel(
            composerCapabilityCatalog: catalog)
        await vm.loadComposerCapabilities()

        #expect(await MainActor.run { vm.composerPermissionMutationDisabledReason } ==
            "You need write access to change permissions.")
        #expect(await MainActor.run { vm.composerToolOverrideMutationDisabledReason } ==
            "You need admin access to change tools.")
        #expect(await MainActor.run { vm.composerWebSearchMutationDisabledReason } ==
            "Could not load Web Search.")
        #expect(await MainActor.run { vm.composerSkillDisabledReason(missing) } == "Missing dependencies.")
        #expect(await MainActor.run { vm.composerSkillDisabledReason(blocked) } == "Blocked by policy.")
        #expect(await MainActor.run { vm.composerSkillDisabledReason(disabled) } ==
            "Disabled in the Gateway configuration.")
    }

    @Test func `composer web search fails closed when config did not load`() async throws {
        let catalog = OpenClawChatComposerCapabilityCatalog(
            sessionSettingsAvailable: true,
            webSearchBaseEnabled: true,
            webSearchAvailable: false,
            permissionMutationAvailable: true,
            toolOverrideMutationAvailable: true,
            canSelectFullPermission: true,
            loadFailureMessage: "Could not load Web Search")
        let (transport, vm) = try await bootstrapped(makeViewModel(
            sessionsResponses: composerSessions(sessionId: nil),
            composerCapabilityCatalog: catalog))
        await vm.loadComposerCapabilities()

        await MainActor.run { vm.toggleComposerWebSearch() }

        #expect(await transport.calls.sessionSettingsPatches.isEmpty)
        #expect(await MainActor.run { vm.composerCapabilityState.phase == .loaded })
        #expect(await MainActor.run { vm.composerCapabilityState.errorMessage } == "Could not load Web Search")
    }

    @Test func `clear tool overrides is disabled and cannot dispatch without mutation access`() async throws {
        let overrides = OpenClawChatSessionToolOverrides(webSearch: false)
        let catalog = OpenClawChatComposerCapabilityCatalog(
            sessionSettingsAvailable: true,
            toolOverrideMutationAvailable: false)
        let (transport, vm) = try await bootstrapped(makeViewModel(
            sessionsResponses: composerSessions(sessionId: "sess-main", toolOverrides: overrides),
            composerCapabilityCatalog: catalog), sessionId: "sess-main")
        await vm.loadComposerCapabilities()

        #expect(await MainActor.run { vm.composerToolOverrides == overrides })
        #expect(await MainActor.run { vm.composerClearToolOverridesDisabled })
        await MainActor.run { vm.clearComposerToolOverrides() }
        try await Task.sleep(for: .milliseconds(20))
        #expect(await transport.calls.sessionSettingsPatches.isEmpty)
    }

    @Test(arguments: [nil, false, true] as [Bool?])
    func `composer web search cannot override a globally disabled baseline`(_ webSearch: Bool?) async throws {
        let catalog = OpenClawChatComposerCapabilityCatalog(
            sessionSettingsAvailable: true,
            webSearchBaseEnabled: false,
            webSearchAvailable: true,
            permissionMutationAvailable: true,
            toolOverrideMutationAvailable: true,
            canSelectFullPermission: true)
        let (transport, vm) = try await bootstrapped(makeViewModel(
            sessionsResponses: composerSessions(sessionId: nil, toolOverrides: .init(webSearch: webSearch)),
            composerCapabilityCatalog: catalog))
        await vm.loadComposerCapabilities()
        await waitForObservedState {
            vm.composerCapabilityState.phase == .loaded || vm.composerCapabilityState.phase == .failed
        }

        #expect(await MainActor.run { !vm.composerWebSearchEnabled })
        await MainActor.run { vm.toggleComposerWebSearch() }

        #expect(await transport.calls.sessionSettingsPatches.isEmpty)
        #expect(await MainActor.run { !vm.composerWebSearchEnabled })
        #expect(await MainActor.run { vm.composerWebSearchMutationDisabledReason } ==
            "Web search is off in the Gateway configuration.")
    }

    @Test func `composer capability mutation rejects a replaced session before dispatch`() async throws {
        let leaseGate = AsyncGate()
        let leaseStarted = AsyncCounter()
        let catalog = OpenClawChatComposerCapabilityCatalog(
            sessionSettingsAvailable: true,
            permissionMutationAvailable: true,
            canSelectFullPermission: true)
        let (transport, vm) = try await bootstrapped(makeViewModel(
            historyResponses: [historyPayload(sessionId: "sess-original")],
            sessionsResponses: composerSessions(sessionId: "sess-original", permissionMode: .guarded),
            composerCapabilityCatalog: catalog,
            acquireSessionSettingsRouteLeaseHook: {
                _ = await leaseStarted.increment()
                await leaseGate.wait()
            }), sessionId: "sess-original")
        await vm.loadComposerCapabilities()

        let patchTarget = await vm.currentModelPatchTarget()
        await MainActor.run { vm.selectComposerPermissionMode(.full) }
        await leaseStarted.wait { $0 >= 1 }
        #expect(await leaseStarted.current() == 1)
        await MainActor.run { vm.sessionId = "sess-replacement" }
        await leaseGate.open()
        await vm.waitForPendingSessionSettings(for: patchTarget)
        #expect(await MainActor.run { !vm.composerCapabilityState.isMutating })

        #expect(await transport.calls.sessionSettingsPatches.isEmpty)
        #expect(await MainActor.run { vm.composerPermissionMode } == .guarded)
        #expect(await MainActor.run { vm.composerCapabilityMutationDisabled })
    }

    @Test func `session switch invalidates a pending capability mutation`() async throws {
        let leaseGate = AsyncGate()
        let leaseStarted = AsyncCounter()
        let catalog = OpenClawChatComposerCapabilityCatalog(
            sessionSettingsAvailable: true,
            permissionMutationAvailable: true,
            canSelectFullPermission: true)
        let (transport, vm) = try await bootstrapped(makeViewModel(
            historyResponses: mainAndOtherHistory(),
            sessionsResponses: [sessionsResponse([
                sessionEntry(
                    key: "main",
                    updatedAt: 2,
                    sessionId: "sess-main",
                    permissionMode: .guarded),
                sessionEntry(
                    key: "other",
                    updatedAt: 1,
                    sessionId: "sess-other",
                    permissionMode: .readOnly),
            ])],
            composerCapabilityCatalog: catalog,
            acquireSessionSettingsRouteLeaseHook: {
                _ = await leaseStarted.increment()
                await leaseGate.wait()
            }), sessionId: "sess-main")
        await vm.loadComposerCapabilities()

        let patchTarget = await vm.currentModelPatchTarget()
        await MainActor.run { vm.selectComposerPermissionMode(.full) }
        await leaseStarted.wait { $0 >= 1 }
        #expect(await leaseStarted.current() == 1)
        await MainActor.run { vm.switchSession(to: "other") }

        #expect(await MainActor.run { !vm.composerCapabilityState.isMutating })
        await leaseGate.open()
        await vm.waitForPendingSessionSettings(for: patchTarget)
        #expect(await transport.calls.sessionSettingsPatches.isEmpty)
    }

    @Test func `same session reconnect invalidates and reloads composer capability scopes`() async throws {
        let calls = AsyncCounter()
        let adminCatalog = OpenClawChatComposerCapabilityCatalog(
            sessionSettingsAvailable: true,
            permissionMutationAvailable: true,
            toolOverrideMutationAvailable: true,
            canSelectFullPermission: true)
        let downgradedCatalog = OpenClawChatComposerCapabilityCatalog(
            sessionSettingsAvailable: true,
            permissionMutationAvailable: true,
            toolOverrideMutationAvailable: false,
            canSelectFullPermission: false)
        let (transport, vm) = try await bootstrapped(makeViewModel(
            sessionsResponses: composerSessions(sessionId: "sess-main"),
            composerCapabilityCatalogHook: { _, _ in
                let call = await calls.increment()
                return call == 1 ? adminCatalog : downgradedCatalog
            }), sessionId: "sess-main")
        await vm.loadComposerCapabilities()
        #expect(await MainActor.run { vm.composerCapabilityCatalog.canSelectFullPermission })

        transport.emit(.health(ok: false))
        await waitForObservedState {
            !vm.composerCapabilityCatalog.permissionMutationAvailable &&
                !vm.composerCapabilityCatalog.canSelectFullPermission
        }
        transport.emit(.health(ok: true))
        await calls.wait { $0 >= 2 }
        await waitForObservedState {
            vm.composerCapabilityCatalog.permissionMutationAvailable &&
                !vm.composerCapabilityCatalog.toolOverrideMutationAvailable &&
                !vm.composerCapabilityCatalog.canSelectFullPermission
        }
        #expect(await calls.current() == 2)

        await MainActor.run {
            vm.selectComposerPermissionMode(.full)
            vm.toggleComposerWebSearch()
        }
        #expect(await transport.calls.sessionSettingsPatches.isEmpty)
    }

    @Test func `health poll recovery reloads composer capabilities loaded before connect`() async throws {
        let calls = AsyncCounter()
        let writerCatalog = OpenClawChatComposerCapabilityCatalog(
            sessionSettingsAvailable: true,
            modelMutationAvailable: true,
            effortMutationAvailable: true,
            permissionMutationAvailable: true)
        let (_, vm) = await makeViewModel(
            sessionsResponses: composerSessions(sessionId: "sess-main"),
            composerCapabilityCatalogHook: { _, _ in
                // The composer's first load runs before the operator route exists.
                await calls.increment() == 1 ? OpenClawChatComposerCapabilityCatalog() : writerCatalog
            },
            healthResponses: [false, true])
        let bootstrap = try #require(await MainActor.run {
            vm.load()
            return vm.bootstrapTask
        })
        await bootstrap.value
        await vm.loadComposerCapabilities()
        #expect(await MainActor.run { !vm.healthOK && !vm.composerModelMutationAvailable })

        // The chat's own health poll, not a gateway health event, observes the connection.
        await vm.pollHealthIfNeeded(force: true)
        await calls.wait { $0 >= 2 }
        await waitForObservedState {
            vm.composerModelMutationAvailable && vm.composerEffortMutationAvailable
        }
        #expect(await calls.current() == 2)
    }

    @Test @MainActor func `composer capabilities fail closed and discard a stale catalog`() async throws {
        let gate = AsyncGate()
        let mainLoads = AsyncCounter()
        let loadedCatalog = OpenClawChatComposerCapabilityCatalog(
            sessionSettingsAvailable: true,
            skills: [OpenClawChatComposerSkill(
                key: "stale",
                name: "Stale",
                baseEnabled: true,
                missingDependencies: false,
                blocked: false)],
            connectors: [OpenClawChatComposerConnector(name: "photos", baseEnabled: true, tools: [])],
            skillsAvailable: true,
            connectorsAvailable: true,
            permissionMutationAvailable: true,
            canSelectFullPermission: true)
        let otherCatalog = OpenClawChatComposerCapabilityCatalog(sessionSettingsAvailable: true, skillsAvailable: true)
        let (transport, vm) = try await bootstrapped(makeViewModel(
            historyResponses: [historyPayload(), historyPayload(sessionKey: "other", sessionId: "sess-other")],
            sessionsResponses: [sessionsResponse([
                sessionEntry(key: "main", updatedAt: 2, permissionMode: .guarded),
                sessionEntry(key: "other", updatedAt: 1, permissionMode: .readOnly),
            ])],
            composerCapabilityCatalogHook: { key, _ in
                if key == "other" { return otherCatalog }
                if await mainLoads.increment() == 2 { await gate.wait() }
                return loadedCatalog
            }))
        await waitForObservedState { vm.composerCapabilityCatalog.skillsAvailable }
        #expect(vm.composerCapabilityCatalog.skills.map(\.key) == ["stale"])

        let load = Task { await vm.loadComposerCapabilities(force: true) }
        await mainLoads.wait { $0 >= 2 }
        #expect(vm.composerCapabilityCatalog.skills.isEmpty && vm.composerCapabilityMutationDisabled)
        let refreshing = vm.addSnapshot
        #expect(refreshing.rows?.skills == true && refreshing.rows?.connectors == true &&
            refreshing.catalog == loadedCatalog)
        vm.selectComposerPermissionMode(.full)
        await vm.waitForPendingSessionSettings(for: vm.currentModelPatchTarget())
        #expect(await transport.calls.sessionSettingsPatches.isEmpty)

        vm.switchSession(to: "other")
        #expect(vm.composerCapabilityCatalog.skills.isEmpty && vm.composerCapabilityMutationDisabled)
        let switched = vm.addSnapshot
        #expect(switched.rows == nil && switched.catalog.connectors.isEmpty)

        // Let the new session load first so the old reply would overwrite a known catalog.
        await waitForObservedState { vm.composerCapabilityCatalog.skillsAvailable }
        await gate.open()
        await load.value
        #expect(vm.composerCapabilityCatalog == otherCatalog)
        vm.selectComposerPermissionMode(.full)
        vm.toggleComposerWebSearch()
        await vm.waitForPendingSessionSettings(for: vm.currentModelPatchTarget())
        #expect(await transport.calls.sessionSettingsPatches.isEmpty)
    }

    @Test(.timeLimit(.minutes(1))) @MainActor
    func `chats with the same agent share one read until Add opens or the connection changes`() async throws {
        let reads = AsyncStringRecorder()
        let catalog = OpenClawChatComposerCapabilityCatalog(
            sessionSettingsAvailable: true,
            modelMutationAvailable: true,
            skillsAvailable: true,
            permissionMutationAvailable: true)
        let failed = OpenClawChatComposerCapabilityCatalog(
            sessionSettingsAvailable: true,
            modelMutationAvailable: true,
            skillsAvailable: true,
            permissionMutationAvailable: true,
            loadFailureMessage: "Could not load Skills.")
        let (transport, vm) = try await bootstrapped(makeViewModel(
            historyResponses: [historyPayload()],
            composerCapabilityCatalogHook: { key, _ in
                await reads.append(key)
                return key == "agent:main:broken" || Task.isCancelled ? failed : catalog
            }))
        func open(_ key: String) async {
            vm.switchSession(to: key)
            await vm.bootstrapTask?.value
            await vm.loadComposerCapabilities()
            await waitForObservedState { vm.composerModelMutationAvailable }
        }

        await open("agent:main:a")
        let before = await reads.current()
        #expect(before.last == "agent:main:a")
        await open("agent:main:b")
        #expect(await reads.current() == before)
        #expect(vm.addSnapshot.catalog == catalog)

        await vm.loadComposerCapabilitiesForAdd()
        #expect(await reads.current() == before + ["agent:main:b"])
        await vm.loadComposerCapabilitiesForAdd()
        #expect(await reads.current() == before + ["agent:main:b"])

        await open("agent:main:broken")
        await vm.loadComposerCapabilitiesForAdd()
        await open("agent:main:a")
        let reloaded = before + ["agent:main:b", "agent:main:broken", "agent:main:a"]
        #expect(await reads.current() == reloaded)

        await open("agent:main:b")
        await open("agent:main:a")
        #expect(await reads.current() == reloaded)
        let closedAdd = Task { await vm.loadComposerCapabilitiesForAdd() }
        closedAdd.cancel()
        await closedAdd.value
        #expect(vm.composerCapabilityErrorMessage == nil)
        #expect(await reads.current() == reloaded + ["agent:main:a"])

        await open("agent:writer:c")
        #expect(await reads.current().last == "agent:writer:c")

        transport.emit(.health(ok: false))
        await waitForObservedState { !vm.composerModelMutationAvailable }
        let offline = await reads.current().count
        await open("agent:writer:d")
        #expect(await reads.current().count > offline)
    }

    @Test func `Add distinguishes unavailable shortcuts from a recoverable catalog failure`() async throws {
        let failed = "Could not load Skills. Try again."
        let catalog = OpenClawChatComposerCapabilityCatalog(
            sessionSettingsAvailable: true,
            skillsAvailable: true,
            connectorsAvailable: true)
        let partial = OpenClawChatComposerCapabilityCatalog(
            sessionSettingsAvailable: true,
            connectors: [OpenClawChatComposerConnector(name: "photos", baseEnabled: true, tools: [])],
            connectorsAvailable: true,
            loadFailureMessage: failed)
        let calls = AsyncCounter()
        let gate = AsyncGate()
        let (_, vm) = try await bootstrapped(makeViewModel(
            composerCapabilityCatalogHook: { _, _ in
                switch await calls.increment() {
                case 1: return catalog
                case 2: return partial
                default:
                    await gate.wait()
                    return catalog
                }
            }))
        await vm.loadComposerCapabilities()
        #expect(await MainActor.run {
            let add = vm.addSnapshot
            return add.rows?.skills == false && add.rows?.connectors == false &&
                add.catalog.loadFailureMessage == nil
        })

        await vm.loadComposerCapabilities(force: true)
        #expect(await MainActor.run {
            let add = vm.addSnapshot
            return add.rows?.skills == false && add.rows?.connectors == true &&
                add.catalog.loadFailureMessage == failed
        })

        let retry = Task { await vm.loadComposerCapabilities(force: true) }
        await calls.wait { $0 >= 3 }
        #expect(await MainActor.run {
            let add = vm.addSnapshot
            return add.loading && add.catalog.loadFailureMessage == failed
        })
        await gate.open()
        await retry.value
        #expect(await MainActor.run { vm.addSnapshot.catalog.loadFailureMessage == nil })
    }

    @Test func `compact trigger compacts session and reloads history`() async throws {
        let before = textHistory(assistantText("before compact", at: 1))
        let after = textHistory(assistantText("after compact", at: 2))

        let (transport, vm) = try await bootstrapped(makeViewModel(historyResponses: [before, after]))
        #expect(await MainActor.run { vm.messages.first?.content.first?.text == "before compact" })

        await sendUserMessage(vm, text: "/compact")?.value

        #expect(await transport.calls.compactSessionKeys == ["main"])
        await vm.bootstrapTask?.value
        #expect(await MainActor.run { vm.messages.first?.content.first?.text == "after compact" })
        #expect(await transport.calls.sentRunIds.last == nil)
    }

    @Test func `compact trigger shows generic error message on failure`() async throws {
        let history = historyPayload()
        let (transport, vm) = try await bootstrapped(makeViewModel(
            historyResponses: [history],
            compactSessionHook: { _ in
                throw NSError(
                    domain: "TestCompact",
                    code: 42,
                    userInfo: [NSLocalizedDescriptionKey: "backend details should not leak"])
            }))

        await sendUserMessage(vm, text: "/compact")?.value

        #expect(await transport.calls.compactSessionKeys == ["main"])
        #expect(await MainActor.run { !vm.isSubmittingDraft })
        #expect(await MainActor.run { !vm.isLoading && vm.canRequestSessionCompact })
        #expect(await MainActor.run { vm.errorText } == "Couldn’t compact this chat.")
    }

    @Test @MainActor func `compact trigger ignores concurrent and immediate repeat requests`() async throws {
        let before = textHistory(assistantText("before compact", at: 1))
        let after = textHistory(assistantText("after compact", at: 2))
        let gate = AsyncGate()
        let (transport, vm) = try await bootstrapped(makeViewModel(
            historyResponses: [before, after],
            compactSessionHook: { _ in
                await gate.wait()
            }))
        #expect(vm.canRequestSessionCompact)

        vm.input = "/compact"
        let compact = vm.send()
        vm.input = "/compact"
        vm.send()

        await transport.waitForState { $0.compactSessionKeys.count >= 1 }
        #expect(await transport.calls.compactSessionKeys == ["main"])
        #expect(!vm.canRequestSessionCompact)
        #expect(vm.errorText == nil)

        await gate.open()
        await compact?.value
        #expect(vm.canRequestSessionCompact)

        // Retry before the separately scheduled bootstrap can consume the cooldown under actor load.
        vm.input = "/compact"
        await vm.send()?.value

        #expect(vm.errorText == "Wait a moment before compacting this chat again.")
        #expect(await transport.calls.compactSessionKeys == ["main"])
        await vm.bootstrapTask?.value
        #expect(vm.messages.first?.content.first?.text == "after compact" && !vm.isLoading)
        #expect(vm.canRequestSessionCompact)
    }

    @Test func `compact trigger allows immediate retry after failure`() async throws {
        let history = historyPayload()
        let attemptCount = AsyncCounter()
        let (transport, vm) = try await bootstrapped(makeViewModel(
            historyResponses: [history],
            compactSessionHook: { _ in
                let next = await attemptCount.increment()
                if next == 1 {
                    throw NSError(
                        domain: "TestCompact",
                        code: 42,
                        userInfo: [NSLocalizedDescriptionKey: "temporary failure"])
                }
            }))

        await sendUserMessage(vm, text: "/compact")?.value

        #expect(await transport.calls.compactSessionKeys == ["main"])
        #expect(await MainActor.run { !vm.isSubmittingDraft })
        #expect(await MainActor.run { !vm.isLoading && vm.canRequestSessionCompact })
        #expect(await MainActor.run { vm.errorText } == "Couldn’t compact this chat.")

        await sendUserMessage(vm, text: "/compact")?.value

        #expect(await transport.calls.compactSessionKeys == ["main", "main"])
        #expect(await MainActor.run { !vm.isSubmittingDraft })
        #expect(await MainActor.run { vm.errorText } == nil)
    }

    @Test func `slash command catalog filters commands and skills`() async {
        let commands = [
            commandChoice(
                name: "compact",
                aliases: ["/compact"],
                description: "Compact the session",
                source: .command),
            commandChoice(
                name: "review",
                aliases: ["/review"],
                description: "Review the current change",
                source: .skill,
                acceptsArgs: true),
        ]
        let (_, vm) = await makeViewModel(
            commandResponses: [commands])

        await MainActor.run { vm.loadSlashCommandsIfNeeded() }
        await waitForObservedState { vm.hasLoadedSlashCommands }

        let allMatches = await MainActor.run {
            vm.slashCommandMatches(query: "/", filter: .all).map(\.name)
        }
        #expect(allMatches == ["compact", "review"])

        let commandMatches = await MainActor.run {
            vm.slashCommandMatches(query: "/co", filter: .commands).map(\.name)
        }
        #expect(commandMatches == ["compact"])

        let skillMatches = await MainActor.run {
            vm.slashCommandMatches(query: "/skill re", filter: .all).map(\.name)
        }
        #expect(skillMatches == ["review"])

        await MainActor.run {
            vm.applySlashCommandSelection(commands[1])
        }
        #expect(await MainActor.run { vm.input } == "/review ")
    }

    @Test func `known slash command sends through chat send`() async throws {
        let commands = [
            commandChoice(
                name: "model",
                aliases: ["/model"],
                description: "Change model",
                source: .command,
                acceptsArgs: true),
        ]
        let (transport, vm) = try await bootstrapped(makeViewModel(
            historyResponses: [historyPayload(), historyPayload()],
            commandResponses: [commands]))

        await sendUserMessage(vm, text: "/model gpt-5")
        _ = try await waitForLastSentRunId(transport)

        #expect(await transport.sentMessages() == ["/model gpt-5"])
    }

    @Test func `slash command catalog loads for current session`() async {
        let commands = [
            commandChoice(name: "model", aliases: ["/model"], source: .command, acceptsArgs: true),
        ]
        let (transport, vm) = await makeViewModel(
            sessionKey: "agent:reviewer:main",
            historyResponses: [historyPayload()],
            commandResponses: [commands])

        await MainActor.run { vm.loadSlashCommandsIfNeeded() }
        await waitForObservedState { vm.hasLoadedSlashCommands }

        #expect(await transport.calls.commandSessionKeys == ["agent:reviewer:main"])
    }

    @Test func `unknown leading slash is sent to gateway after command catalog loads`() async throws {
        let commands = [
            commandChoice(name: "model", aliases: ["/model"], source: .command, acceptsArgs: true),
        ]
        let (transport, vm) = try await bootstrapped(makeViewModel(
            historyResponses: [historyPayload(), historyPayload()],
            commandResponses: [commands]))

        await sendUserMessage(vm, text: "/does-not-exist")
        _ = try await waitForLastSentRunId(transport)

        #expect(await transport.sentMessages() == ["/does-not-exist"])
    }

    @Test func `double slash sends as ordinary text`() async throws {
        let commands = [
            commandChoice(name: "model", aliases: ["/model"], source: .command, acceptsArgs: true),
        ]
        let (transport, vm) = try await bootstrapped(makeViewModel(
            historyResponses: [historyPayload(), historyPayload()],
            commandResponses: [commands]))

        await sendUserMessage(vm, text: "//does-not-trigger")
        _ = try await waitForLastSentRunId(transport)

        #expect(await transport.sentMessages() == ["//does-not-trigger"])
    }

    @Test func `bootstraps model selection from session and defaults`() async throws {
        let now = Date().timeIntervalSince1970 * 1000
        let history = historyPayload()
        let sessions = sessionsResponse(
            sessionEntry(key: "main", updatedAt: now, model: "anthropic/claude-opus-4-6"),
            ts: now,
            defaults: OpenClawChatSessionsDefaults(model: "openai/gpt-4.1-mini", contextTokens: nil))
        let models = [
            modelChoice(id: "anthropic/claude-opus-4-6", name: "Claude Opus 4.6"),
            modelChoice(id: "openai/gpt-4.1-mini", name: "GPT-4.1 mini", provider: "openai"),
        ]

        let (_, vm) = try await bootstrapped(makeViewModel(
            historyResponses: [history],
            sessionsResponses: [sessions],
            modelResponses: [models]))

        #expect(await MainActor.run { vm.showsModelPicker })
        #expect(await MainActor.run { vm.modelSelectionID } == "anthropic/claude-opus-4-6")
        #expect(await MainActor.run { vm.defaultModelLabel } == "Default: openai/gpt-4.1-mini")
    }

    @Test @MainActor func `model selection target follows refresh without changing pinned models`() async throws {
        let suiteName = "ChatViewModelTests.modelSelectionTarget.\(UUID().uuidString)"
        let defaults = try #require(UserDefaults(suiteName: suiteName))
        defer { defaults.removePersistentDomain(forName: suiteName) }
        let modelPickerStore = ChatModelPickerStore(defaults: defaults)
        let pinnedID = "anthropic/claude-opus-4-6"
        modelPickerStore.toggleFavorite(pinnedID)
        let initialSessions = sessionsResponse(
            sessionEntry(model: nil),
            defaults: OpenClawChatSessionsDefaults(
                model: "openai/gpt-4.1-mini",
                contextTokens: nil,
                modelSelectionTarget: "global"))
        let refreshedSessions = sessionsResponse(
            sessionEntry(key: "main", updatedAt: 2, model: "gpt-5.4", modelProvider: "openai"),
            defaults: OpenClawChatSessionsDefaults(
                model: "openai/gpt-4.1-mini",
                contextTokens: nil,
                modelSelectionTarget: "agent"))
        let models = [
            modelChoice(id: "gpt-4.1-mini", name: "GPT-4.1 mini", provider: "openai"),
            modelChoice(id: "gpt-5.4", name: "GPT-5.4", provider: "openai"),
            modelChoice(id: "claude-opus-4-6", name: "Claude Opus 4.6"),
        ]
        let (transport, vm) = try await bootstrapped(makeViewModel(
            sessionsResponses: [initialSessions, refreshedSessions],
            modelResponses: [models],
            modelPickerStore: modelPickerStore))
        #expect(vm.modelSelectionTargetDescription == "Changes the global default")

        vm.selectModel("openai/gpt-5.4")
        await vm.waitForPendingSessionSettings(for: vm.currentModelPatchTarget())
        #expect(await transport.calls.patchedModels == ["openai/gpt-5.4"])
        #expect(vm.modelSelectionTargetDescription == "Changes the global default")
        #expect(modelPickerStore.favorites == [pinnedID])

        await vm.fetchSessions(limit: nil)

        #expect(vm.modelSelectionTargetDescription == "Changes this agent's default")
        #expect(modelPickerStore.favorites == [pinnedID])
    }

    @Test func `model catalog requests follow the selected session agent`() async throws {
        let (workerTransport, workerViewModel) = await makeViewModel(
            sessionKey: "agent:worker:main",
            historyResponses: [historyPayload(sessionKey: "agent:worker:main")],
            sessionsResponses: [sessionsResponse(
                sessionEntry(key: "agent:worker:main", updatedAt: 1))],
            modelResponses: [[]])
        try await loadAndWaitBootstrap(vm: workerViewModel)

        let (defaultTransport, defaultViewModel) = await makeViewModel(
            sessionsResponses: [sessionsResponse(sessionEntry())],
            modelResponses: [[]])
        try await loadAndWaitBootstrap(vm: defaultViewModel)

        #expect(await workerTransport.calls.modelAgentIDs == ["worker"])
        #expect(await defaultTransport.calls.modelAgentIDs == [nil])
    }

    @Test(arguments: ["/models", "/login"])
    @MainActor func `older Gateway leaves the composer quiet and slash commands usable`(command: String) async throws {
        let (transport, vm) = try await bootstrapped(makeViewModel())
        await vm.fetchModels()

        #expect(vm.modelCatalogMessage == nil)
        #expect(vm.modelCatalogIssue == .unsupportedGateway)
        #expect(!vm.showsModelPicker)
        #expect(!vm.showsThinkingPicker)
        #expect(!vm.selectedModelSupportsFastMode)
        let context = await vm.modelSignInContext()
        #expect(context == nil)
        #expect(vm.errorText == "Model sign-in needs a newer version of OpenClaw. Update it or use /login.")

        await sendUserMessage(vm, text: command)
        _ = try await waitForLastSentRunId(transport)
        #expect(await transport.sentMessages() == [command])
    }

    @Test(arguments: [false, true])
    @MainActor func `old model catalog cannot overwrite a changed session or reconnected catalog`(
        reconnect: Bool) async
    {
        let gate = SessionSubscribeGate()
        defer { Task { await gate.release() } }
        let stale = modelChoice(id: "stale", name: "Stale", available: false, unavailableReason: "auth-failed")
        let current = modelChoice(id: "current", name: "Current", available: true)
        let (_, vm) = await makeViewModel(
            historyResponses: [historyPayload(sessionKey: reconnect ? "main" : "other")],
            modelCatalogHook: { call in
                if call == 0 { await gate.wait() }
                return OpenClawChatModelCatalogSnapshot(
                    choices: call == 0 ? [stale] : [current], availabilityIsSessionScoped: true)
            })
        let pending = Task { await vm.fetchModels() }
        await gate.waitUntilBlocked()
        if reconnect {
            vm.handleTransportEvent(.routeChanged)
        } else {
            vm.switchSession(to: "other")
            await vm.bootstrapTask?.value
        }
        await waitForObservedState { vm.modelChoices == [current] }
        await gate.release()
        await pending.value

        #expect(vm.sessionKey == (reconnect ? "main" : "other"))
        #expect(vm.modelChoices == [current])
        #expect(vm.canSelectModel(current.selectionID))
        #expect(vm.modelCatalogMessage == nil)
    }

    @Test @MainActor func `Recent lists the models of other chats, newest first`() async throws {
        let current = modelChoice(id: "gpt-5.4", name: "GPT-5.4", provider: "openai")
        let other = modelChoice(id: "claude-opus-4-6", name: "Claude Opus 4.6", provider: "anthropic")
        let third = modelChoice(id: "gpt-5.5", name: "GPT-5.5", provider: "openai")
        let (_, vm) = try await bootstrapped(makeViewModel(
            sessionsResponses: [sessionsResponse([
                sessionEntry(model: current.modelID, modelProvider: current.provider),
                sessionEntry(key: "mac-chat", updatedAt: 3, model: other.modelID, modelProvider: other.provider),
                sessionEntry(key: "older", updatedAt: 2, model: third.modelID, modelProvider: third.provider),
            ])],
            modelResponses: [[current, other, third]]))

        // Nothing picked on this device: the chats give Recent; this chat's model leads with the check.
        let recents = vm.modelPickerCatalog().recents.map(\.selectionID)
        #expect(recents == [current.selectionID, other.selectionID, third.selectionID])
        #expect(vm.modelPickerStore.recents.isEmpty)
    }

    @Test @MainActor func `the picker shows the session's model in Recent without storing it`() async throws {
        let current = modelChoice(id: "gpt-5.4", name: "GPT-5.4", provider: "openai")
        // A second provider, so the root lists providers rather than one provider's models.
        let other = modelChoice(id: "claude-opus-4-6", name: "Claude Opus 4.6", provider: "anthropic")
        let (_, vm) = try await bootstrapped(makeViewModel(
            sessionsResponses: [sessionsResponse(selecting: current)],
            modelResponses: [[current, other]]))

        // Never picked on this device, so nothing is stored; the root still shows it, checked.
        #expect(vm.modelPickerCatalog().recents.map(\.selectionID) == [current.selectionID])
        #expect(vm.isCurrentPickerModel(current))
        #expect(vm.modelPickerRecents.isEmpty)
        #expect(vm.modelPickerStore.recents.isEmpty)
    }

    @Test @MainActor func `unavailable picker rows cannot change the selected model`() async throws {
        let current = modelChoice(id: "gpt-5.4", name: "GPT-5.4", provider: "openai")
        let unavailable = opusChoice(available: false, unavailableReason: "missing-auth")
        let (transport, vm) = try await bootstrapped(makeViewModel(
            sessionsResponses: [sessionsResponse(selecting: current)],
            modelResponses: [[current, unavailable]],
            modelAvailabilityIsSessionScoped: true))

        #expect(!vm.canSelectModel(unavailable.selectionID))
        #expect(vm.modelUnavailableDescription(unavailable) == "Sign-in needed")
        vm.selectModel(unavailable.selectionID)

        #expect(vm.modelSelectionID == current.selectionID)
        #expect(await transport.calls.patchedModels.isEmpty)
    }

    @Test @MainActor func `selected model blocks online send only for permanent auth failures`() async throws {
        for (reason, message) in [
            ("missing-auth", "No provider credential is configured for this model. Set it up in Model Setup."),
            ("auth-failed", "Authentication failed. Review the provider credential or sign-in, then retry."),
        ] {
            let selected = opusChoice(available: false, unavailableReason: reason)
            let (_, vm) = try await bootstrapped(makeViewModel(
                sessionsResponses: [sessionsResponse(selecting: selected)],
                modelResponses: [[selected]],
                modelAvailabilityIsSessionScoped: true))
            vm.input = "hello"

            #expect(vm.composerModelAvailabilityMessage == message)
            #expect(!vm.canSend)
        }
    }

    @Test @MainActor func `no connected model only when every model is missing its sign-in`() async throws {
        let missing = opusChoice(available: false, unavailableReason: "missing-auth")
        let missingOther = modelChoice(
            id: "gpt-5.4",
            name: "GPT-5.4",
            provider: "openai",
            available: false,
            unavailableReason: "missing-auth")
        let ready = modelChoice(id: "gpt-5.4", name: "GPT-5.4", provider: "openai")
        let failed = modelChoice(
            id: "gpt-5.4",
            name: "GPT-5.4",
            provider: "openai",
            available: false,
            unavailableReason: "auth-failed")
        for (catalog, expected) in [
            ([missing, missingOther], true),
            ([missing, ready], false),
            ([missing, failed], false),
        ] {
            let (_, vm) = try await bootstrapped(makeViewModel(
                sessionsResponses: [sessionsResponse(selecting: missing)],
                modelResponses: [catalog],
                modelAvailabilityIsSessionScoped: true))

            #expect(vm.hasNoConnectedModel == expected)
            #expect(vm.selectedModelUnavailableReason == .missingAuth)
        }
    }

    @Test @MainActor func `cooldown unknown and unscoped availability do not block send`() async throws {
        for (reason, sessionScoped) in [
            ("cooldown", true),
            ("provider-maintenance", true),
            ("missing-auth", false),
        ] {
            let selected = opusChoice(available: false, unavailableReason: reason)
            let (_, vm) = try await bootstrapped(makeViewModel(
                sessionsResponses: [sessionsResponse(selecting: selected)],
                modelResponses: [[selected]],
                modelAvailabilityIsSessionScoped: sessionScoped))
            vm.input = "hello"

            #expect(vm.composerModelAvailabilityMessage == nil)
            #expect(vm.canSend)
        }
    }

    @Test @MainActor func `one available catalog route prevents a permanent auth gate`() async throws {
        let unavailable = modelChoice(
            id: "gpt-5.4",
            name: "GPT-5.4",
            provider: "openai",
            available: false,
            unavailableReason: "missing-auth")
        let available = modelChoice(
            id: "gpt-5.4",
            name: "GPT-5.4",
            provider: "openai",
            available: true)
        let (_, vm) = try await bootstrapped(makeViewModel(
            sessionsResponses: [sessionsResponse(sessionEntry(
                model: "gpt-5.4",
                modelProvider: "openai"))],
            modelResponses: [[unavailable, available]],
            modelAvailabilityIsSessionScoped: true))
        vm.input = "hello"

        #expect(vm.composerModelAvailabilityMessage == nil)
        #expect(vm.canSend)
    }

    @Test(arguments: [
        (#"{"modelCatalogChanged":false,"authChanged":false}"#, false),
        (#"{"agentId":"other","modelCatalogChanged":true}"#, false),
        (#"{"agentId":"main","modelCatalogChanged":true}"#, true),
        (#"{"modelCatalogChanged":false,"authChanged":true}"#, true),
        (#"{"agentId":"other","modelCatalogChanged":false,"modelSelectionChanged":true}"#, true),
        ("{}", true),
    ])
    @MainActor func `metadata publications reload only the affected model catalog`(
        payload: String,
        reloads: Bool) async throws
    {
        let unavailable = modelChoice(
            id: "fixture",
            name: "Fixture",
            available: false,
            unavailableReason: "missing-auth")
        let available = modelChoice(id: "fixture", name: "Fixture", available: true)
        let (transport, vm) = await makeViewModel(
            sessionKey: "agent:main:main",
            historyResponses: [historyPayload()],
            modelResponses: [[unavailable], [available]],
            modelAvailabilityIsSessionScoped: true)
        await vm.fetchModels()

        let frame = try JSONDecoder().decode(
            EventFrame.self,
            from: Data("""
            {"type":"event","event":"chat.metadata.changed","payload":\(payload)}
            """.utf8))
        let event = try #require(OpenClawChatGatewayPayloadCodec.event(from: frame))
        await vm.handleTransportEvent(event)?.value

        #expect(await transport.calls.modelAgentIDs.count == (reloads ? 2 : 1))
        #expect(vm.modelChoices == (reloads ? [available] : [unavailable]))
    }

    @Test @MainActor func `metadata refresh and sequence recovery replace the selected model gate`() async throws {
        let unavailable = opusChoice(available: false, unavailableReason: "auth-failed")
        let available = opusChoice(available: true)
        let cooldown = opusChoice(available: false, unavailableReason: "cooldown")
        let (transport, vm) = try await bootstrapped(makeViewModel(
            historyResponses: [historyPayload(), historyPayload()],
            sessionsResponses: [sessionsResponse(selecting: unavailable)],
            modelResponses: [[unavailable], [available], [cooldown]],
            modelAvailabilityIsSessionScoped: true))
        vm.input = "hello"
        #expect(!vm.canSend)

        await vm.handleTransportEvent(.chatMetadataChanged())?.value
        #expect(await MainActor.run { vm.modelChoices.first?.available == true })
        #expect(vm.canSend)

        transport.emit(.seqGap)
        await waitForObservedState { vm.modelChoices.first?.unavailableReason == "cooldown" }
        #expect(vm.canSend)
    }

    @Test @MainActor func `metadata refresh supersedes an in flight sequence recovery catalog`() async {
        let sequenceRecoveryGate = AsyncGate()
        let unavailable = opusChoice(available: false, unavailableReason: "auth-failed")
        let available = opusChoice(available: true)
        let (transport, vm) = await makeViewModel(
            modelAvailabilityIsSessionScoped: true,
            modelCatalogHook: { call in
                if call == 1 {
                    await sequenceRecoveryGate.wait()
                }
                return OpenClawChatModelCatalogSnapshot(
                    choices: call == 2 ? [available] : [unavailable],
                    availabilityIsSessionScoped: true)
            })
        await vm.fetchModels()
        #expect(vm.modelChoices.first?.available == false)

        vm.handleTransportEvent(.seqGap)
        await transport.waitForState { $0.modelAgentIDs.count >= 2 }
        #expect(await transport.calls.modelAgentIDs.count >= 2)
        let metadata = vm.handleTransportEvent(.chatMetadataChanged())
        await sequenceRecoveryGate.open()
        await metadata?.value
        #expect(await MainActor.run { vm.modelChoices.first?.available == true })
    }

    @Test(arguments: ["main", "agent:main:main"], [false, true])
    @MainActor
    func `message invalidation recovers selected transcript`(
        eventSessionKey: String,
        refusesFirstRefresh: Bool) async throws
    {
        let recovered = assistantText("Stored message recovered", at: 1)
        let historyCalls = AsyncCounter()
        let (_, vm) = await makeViewModel(
            activeAgentId: "main",
            historyResponses: [
                historyPayload(canonicalKey: "agent:main:main", agentId: "main"),
                historyPayload(
                    messages: [recovered],
                    canonicalKey: "agent:main:main",
                    agentId: "main"),
            ],
            requestHistoryHook: { _ in _ = await historyCalls.increment() },
            historyResponseHook: { _, index, _ in
                if refusesFirstRefresh, index == 1 {
                    throw GatewayResponseError(
                        method: "chat.history", code: "UNAVAILABLE",
                        message: "Session history is busy; retry shortly",
                        details: ["retryable": AnyCodable(true), "retryAfterMs": AnyCodable(250)])
                }
                return nil
            })
        defer { vm.detachTransport() }
        try await loadAndWaitBootstrap(vm: vm)
        #expect(vm.messages.isEmpty)

        vm.handleTransportEvent(.sessionsChanged(.init(
            sessionKey: eventSessionKey,
            agentId: "main",
            phase: "message")))

        let refresh = try #require(vm.historyInvalidationRefresh?.task)
        await refresh.value
        #expect(await MainActor.run {
            vm.messages.contains { $0.content.contains { $0.text == "Stored message recovered" } }
        })
        #expect(await historyCalls.current() == (refusesFirstRefresh ? 3 : 2))
    }

    @Test @MainActor func `history invalidation survives a newer incremental message during retry`() async throws {
        let recoveryGate = AsyncGate()
        let historyCalls = AsyncCounter()
        let missing = assistantText("Missing message A", at: 1)
        let (transport, vm) = await makeViewModel(
            activeAgentId: "main", historyResponses: [historyPayload()],
            requestHistoryHook: { _ in _ = await historyCalls.increment() },
            historyResponseHook: { _, index, _ in
                if index == 1 {
                    throw GatewayResponseError(
                        method: "chat.history", code: "UNAVAILABLE", message: "History is busy",
                        details: ["retryable": AnyCodable(true), "retryAfterMs": AnyCodable(250)])
                }
                guard index > 1 else { return nil }
                await recoveryGate.wait()
                return historyPayload(messages: [missing])
            })
        defer { vm.detachTransport() }
        var refresh: Task<Void, Never>?
        do {
            try await loadAndWaitBootstrap(vm: vm)
            transport.emit(.sessionsChanged(.init(sessionKey: "main", agentId: "main", phase: "message")))
            await historyCalls.wait { $0 >= 3 }
            #expect(await historyCalls.current() == 3)
            refresh = vm.historyInvalidationRefresh?.task
            let pending = try #require(refresh)

            transport.emit(sessionMessageEvent(
                role: "assistant",
                text: "Incremental message B",
                timestamp: 2,
                messageId: "message-b",
                messageSeq: 2))
            await waitForObservedState {
                vm.messages.contains { $0.content.contains { $0.text == "Incremental message B" } }
            }
            await recoveryGate.open()
            await pending.value
            #expect(vm.historyInvalidationRefresh == nil)
            #expect(vm.messages.flatMap { $0.content.compactMap(\.text) } == [
                "Missing message A", "Incremental message B",
            ])
            #expect(await historyCalls.current() == 3)
        } catch {
            let pending = refresh ?? vm.historyInvalidationRefresh?.task
            vm.detachTransport()
            await recoveryGate.open()
            await pending?.value
            throw error
        }
    }

    @Test(arguments: ["session", "agent", "route", "newer-history", "detach"])
    @MainActor
    func `retired message invalidation does not retry a refused history read`(retirement: String) async throws {
        let refusalGate = AsyncGate()
        let historyCalls = AsyncCounter()
        let (transport, vm) = await makeViewModel(
            sessionKey: "global", activeAgentId: "main",
            historyResponses: [historyPayload(sessionKey: "global", canonicalKey: "global", agentId: "main")],
            requestHistoryHook: { _ in _ = await historyCalls.increment() },
            historyResponseHook: { sessionKey, index, _ in
                if index == 1 {
                    await refusalGate.wait()
                    throw GatewayResponseError(
                        method: "chat.history", code: "UNAVAILABLE", message: "History is busy",
                        details: ["retryable": AnyCodable(true), "retryAfterMs": AnyCodable(250)])
                }
                guard index > 1 else { return nil }
                return historyPayload(
                    sessionKey: sessionKey, sessionId: "replacement",
                    messages: [assistantText("Current transcript", at: 2)],
                    canonicalKey: sessionKey, agentId: retirement == "agent" ? "other" : "main")
            })
        defer { vm.detachTransport() }
        var refresh: Task<Void, Never>?
        do {
            try await loadAndWaitBootstrap(vm: vm)
            transport.emit(.sessionsChanged(.init(sessionKey: "global", agentId: "main", phase: "message")))
            await historyCalls.wait { $0 >= 2 }
            #expect(await historyCalls.current() == 2)
            refresh = vm.historyInvalidationRefresh?.task
            let pending = try #require(refresh)
            var replacement: Task<Void, Never>?
            switch retirement {
            case "session": vm.switchSession(to: "other")
            case "agent": vm.syncActiveAgentId("other")
            case "route": replacement = vm.handleTransportEvent(.routeChanged)
            case "newer-history": vm.refresh()
            default: vm.detachTransport()
            }
            if retirement == "newer-history" { await refusalGate.open() }
            if retirement != "detach" {
                if retirement != "route" { replacement = vm.bootstrapTask }
                await replacement?.value
                #expect(await MainActor.run { vm.sessionId == "replacement" })
            }
            await refusalGate.open()
            await pending.value
            #expect(vm.historyInvalidationRefresh == nil)
            #expect(await historyCalls.current() == (retirement == "detach" ? 2 : 3))
            #expect(vm.messages.flatMap { $0.content.compactMap(\.text) } ==
                (retirement == "detach" ? [] : ["Current transcript"]))
            #expect(vm.sessionKey == (retirement == "session" ? "other" : "global"))
            if retirement != "session" {
                #expect(vm.currentSessionTarget.agentID == (retirement == "agent" ? "other" : "main"))
            }
        } catch {
            let pending = refresh ?? vm.historyInvalidationRefresh?.task
            vm.detachTransport()
            await refusalGate.open()
            await pending?.value
            throw error
        }
    }

    @Test(arguments: [false, true])
    @MainActor
    func `message invalidation does not retry an authoritative history refusal`(retryableMarker: Bool) async throws {
        let refusalGate = AsyncGate()
        let historyCalls = AsyncCounter()
        let (transport, vm) = await makeViewModel(
            activeAgentId: "main", historyResponses: [historyPayload()],
            requestHistoryHook: { _ in _ = await historyCalls.increment() },
            historyResponseHook: { _, index, _ in
                guard index > 0 else { return nil }
                await refusalGate.wait()
                throw GatewayResponseError(
                    method: "chat.history", code: retryableMarker ? "INVALID_REQUEST" : "UNAVAILABLE",
                    message: "History request refused",
                    details: ["retryable": AnyCodable(retryableMarker), "retryAfterMs": AnyCodable(250)])
            })
        defer { vm.detachTransport() }
        var refresh: Task<Void, Never>?
        do {
            try await loadAndWaitBootstrap(vm: vm)
            transport.emit(.sessionsChanged(.init(sessionKey: "main", agentId: "main", phase: "message")))
            await historyCalls.wait { $0 >= 2 }
            #expect(await historyCalls.current() == 2)
            refresh = vm.historyInvalidationRefresh?.task
            let pending = try #require(refresh)
            await refusalGate.open()
            await pending.value
            #expect(vm.historyInvalidationRefresh == nil)
            #expect(await historyCalls.current() == 2)
            #expect(vm.messages.isEmpty)
        } catch {
            let pending = refresh ?? vm.historyInvalidationRefresh?.task
            vm.detachTransport()
            await refusalGate.open()
            await pending?.value
            throw error
        }
    }

    @Test @MainActor func `history retry backoff does not retain an abandoned presentation`() async throws {
        let historyCalls = AsyncCounter()
        let transport = TestChatTransport(
            historyResponses: [historyPayload()],
            requestHistoryHook: { _ in _ = await historyCalls.increment() },
            historyResponseHook: { _, index, _ in
                guard index > 0 else { return nil }
                throw GatewayResponseError(
                    method: "chat.history", code: "UNAVAILABLE", message: "History is busy",
                    details: ["retryable": AnyCodable(true), "retryAfterMs": AnyCodable(60000)])
            })
        var viewModel: OpenClawChatViewModel? = OpenClawChatViewModel(
            sessionKey: "main", transport: transport, activeAgentId: "main")
        let discarded = try weakReference(to: viewModel)
        var refresh: Task<Void, Never>?
        do {
            viewModel?.load()
            let bootstrap = try #require(viewModel?.bootstrapTask)
            await bootstrap.value
            #expect(discarded.value?.isLoading == false)
            #expect(discarded.value?.healthOK == true)
            transport.emit(.sessionsChanged(.init(sessionKey: "main", agentId: "main", phase: "message")))
            await historyCalls.wait { $0 >= 2 }
            #expect(await historyCalls.current() == 2)
            refresh = viewModel?.historyInvalidationRefresh?.task
            let pending = try #require(refresh)
            viewModel = nil
            await pending.value
            #expect(discarded.value == nil)
            #expect(await historyCalls.current() == 2)
        } catch {
            let pending = refresh ?? discarded.value?.historyInvalidationRefresh?.task
            discarded.value?.detachTransport()
            await pending?.value
            throw error
        }
    }

    @Test @MainActor func `current session mutations refresh selected model availability`() async throws {
        let unavailable = opusChoice(available: false, unavailableReason: "auth-failed")
        let available = opusChoice(available: true)
        let cooldown = opusChoice(available: false, unavailableReason: "cooldown")
        let (_, vm) = try await bootstrapped(makeViewModel(
            sessionsResponses: [sessionsResponse(selecting: unavailable)],
            modelResponses: [[unavailable], [available], [cooldown]],
            modelAvailabilityIsSessionScoped: true))
        vm.input = "hello"
        #expect(!vm.canSend)

        await vm.handleTransportEvent(.sessionsChanged(.init(sessionKey: "main", reason: "patch")))?.value
        #expect(await MainActor.run { vm.modelChoices.first?.available == true })
        #expect(vm.canSend)

        await vm.handleTransportEvent(.sessionsChanged(.init(sessionKey: "main", reason: "command-metadata")))?.value
        #expect(await MainActor.run { vm.modelChoices.first?.unavailableReason == "cooldown" })
        #expect(vm.canSend)
    }

    @Test @MainActor func `late catalog response cannot restore an obsolete auth gate`() async throws {
        let staleRefreshGate = AsyncGate()
        let unavailable = opusChoice(available: false, unavailableReason: "auth-failed")
        let available = opusChoice(available: true)
        let (transport, vm) = try await bootstrapped(makeViewModel(
            sessionsResponses: [sessionsResponse(selecting: unavailable)],
            modelAvailabilityIsSessionScoped: true,
            modelCatalogHook: { call in
                if call == 1 {
                    await staleRefreshGate.wait()
                }
                return OpenClawChatModelCatalogSnapshot(
                    choices: call == 2 ? [available] : [unavailable],
                    availabilityIsSessionScoped: true)
            }))
        vm.input = "hello"
        #expect(!vm.canSend)

        let staleRefresh = Task { await vm.fetchModels() }
        await transport.waitForState { $0.modelAgentIDs.count >= 2 }
        #expect(await transport.calls.modelAgentIDs.count >= 2)
        await vm.fetchModels()
        #expect(vm.canSend)
        await staleRefreshGate.open()
        await staleRefresh.value

        #expect(vm.modelChoices.first?.available == true)
        #expect(vm.canSend)
    }

    @Test @MainActor func `catalog refresh cannot roll back a concurrent model selection`() async throws {
        let refreshGate = AsyncGate()
        let current = modelChoice(id: "gpt-5.4", name: "GPT-5.4", provider: "openai", available: true)
        let next = opusChoice(available: true)
        let (transport, vm) = try await bootstrapped(makeViewModel(
            sessionsResponses: [sessionsResponse(selecting: current)],
            modelAvailabilityIsSessionScoped: true,
            modelCatalogHook: { call in
                if call == 1 {
                    await refreshGate.wait()
                }
                return OpenClawChatModelCatalogSnapshot(
                    choices: [current, next],
                    availabilityIsSessionScoped: true)
            }))

        let refresh = Task { await vm.fetchModels() }
        await transport.waitForState { $0.modelAgentIDs.count >= 2 }
        #expect(await transport.calls.modelAgentIDs.count >= 2)
        vm.selectModel(next.selectionID)
        await vm.waitForPendingSessionSettings(for: vm.currentModelPatchTarget())
        #expect(await transport.calls.patchedModels == [next.selectionID])
        await refreshGate.open()
        await refresh.value

        #expect(vm.modelSelectionID == next.selectionID)
    }

    @Test(arguments: [false, true])
    @MainActor func `failed catalog refresh retains choices only without policy invalidation`(
        modelSelectionChanged: Bool) async throws
    {
        let staleRefreshGate = SessionSubscribeGate()
        let unavailable = modelChoice(
            id: "previous",
            name: "Previous choice",
            provider: "fixture",
            available: false,
            unavailableReason: "auth-failed")
        let available = modelChoice(
            id: "previous",
            name: "Previous choice",
            provider: "fixture",
            available: true)
        let (_, vm) = try await bootstrapped(makeViewModel(
            sessionsResponses: [sessionsResponse(selecting: unavailable)],
            modelAvailabilityIsSessionScoped: true,
            modelCatalogHook: { call in
                if call == 1 {
                    await staleRefreshGate.wait()
                    return OpenClawChatModelCatalogSnapshot(
                        choices: [available],
                        availabilityIsSessionScoped: true)
                }
                if call == 2 {
                    throw NSError(domain: "test", code: 1)
                }
                return OpenClawChatModelCatalogSnapshot(
                    choices: [unavailable],
                    availabilityIsSessionScoped: true)
            }))
        vm.input = "hello"

        let staleRefresh = Task { await vm.fetchModels() }
        await staleRefreshGate.waitUntilBlocked()
        if modelSelectionChanged {
            let failedRefresh = AsyncGate()
            withObservationTracking {
                _ = vm.modelCatalogMessage
            } onChange: {
                Task { await failedRefresh.open() }
            }
            let event = try #require(OpenClawChatGatewayPayloadCodec.event(from: EventFrame(
                type: "event", event: "chat.metadata.changed",
                payload: AnyCodable(["modelSelectionChanged": true]))))
            vm.handleTransportEvent(event)
            #expect(vm.modelChoices.isEmpty, "Policy retirement must happen before the queued refresh starts")
            #expect(!vm.canSelectModel(available.selectionID))
            #expect(!vm.canSelectDefaultModel)
            await failedRefresh.wait()
        } else {
            await vm.fetchModels()
        }
        await staleRefreshGate.release()
        await staleRefresh.value

        #expect(vm.modelChoices == (modelSelectionChanged ? [] : [unavailable]))
        #expect(vm.modelSelectionID == (modelSelectionChanged
                ? OpenClawChatViewModel.defaultModelSelectionID : unavailable.selectionID))
        #expect(vm.sessions.first?.model == unavailable.modelID)
        #expect(vm.input == "hello")
        if !modelSelectionChanged { #expect(!vm.canSend) }
    }

    @Test @MainActor func `offline draft remains eligible for durable queue despite auth failure`() async throws {
        let selected = opusChoice(available: false, unavailableReason: "missing-auth")
        let (transport, vm) = try await bootstrapped(makeViewModel(
            sessionsResponses: [sessionsResponse(selecting: selected)],
            modelResponses: [[selected]],
            modelAvailabilityIsSessionScoped: true))
        transport.emit(.health(ok: false))
        await waitForObservedState { !vm.healthOK }
        vm.input = "queue me"

        #expect(vm.composerModelAvailabilityMessage == nil)
        #expect(vm.canSend)
    }

    @Test func `selecting default model patches nil and updates selection`() async throws {
        let now = Date().timeIntervalSince1970 * 1000
        let history = historyPayload()
        let sessions = sessionsResponse(
            sessionEntry(key: "main", updatedAt: now, model: "anthropic/claude-opus-4-6"),
            ts: now,
            defaults: OpenClawChatSessionsDefaults(model: "openai/gpt-4.1-mini", contextTokens: nil))
        let models = [
            modelChoice(id: "anthropic/claude-opus-4-6", name: "Claude Opus 4.6"),
            modelChoice(id: "openai/gpt-4.1-mini", name: "GPT-4.1 mini", provider: "openai"),
        ]

        let (transport, vm) = try await bootstrapped(makeViewModel(
            historyResponses: [history],
            sessionsResponses: [sessions],
            modelResponses: [models]))

        await MainActor.run { vm.selectModel(OpenClawChatViewModel.defaultModelSelectionID) }

        await vm.waitForPendingSessionSettings(for: vm.currentModelPatchTarget())
        #expect(await transport.calls.patchedModels == [nil])

        #expect(await MainActor.run { vm.modelSelectionID } == OpenClawChatViewModel.defaultModelSelectionID)
    }

    @Test @MainActor func `successful model selection records recent and selected pin updates sections`() async throws {
        let suiteName = "ChatViewModelTests.modelPicker.\(UUID().uuidString)"
        let defaults = try #require(UserDefaults(suiteName: suiteName))
        defer { defaults.removePersistentDomain(forName: suiteName) }
        let modelPickerStore = ChatModelPickerStore(defaults: defaults)
        let now = Date().timeIntervalSince1970 * 1000
        let selectedID = "openai/gpt-5.4"
        let models = [
            modelChoice(id: "gpt-5.4", name: "GPT-5.4", provider: "openai"),
            modelChoice(id: "claude-opus-4-6", name: "Claude Opus 4.6"),
        ]
        let sessions = sessionsResponse(
            sessionEntry(key: "main", updatedAt: now, model: nil),
            ts: now)
        let (transport, vm) = try await bootstrapped(makeViewModel(
            sessionsResponses: [sessions],
            modelResponses: [models],
            modelPickerStore: modelPickerStore))
        await MainActor.run { vm.selectModel(selectedID) }
        await vm.waitForPendingSessionSettings(for: vm.currentModelPatchTarget())
        #expect(await MainActor.run { vm.modelPickerSections.recent.map(\.selectionID) == [selectedID] })
        #expect(await transport.calls.patchedModels == [selectedID])
        #expect(modelPickerStore.recents == [selectedID])

        await MainActor.run { vm.toggleSelectedModelPinned() }
        #expect(await MainActor.run { vm.isSelectedModelPinned })
        #expect(await MainActor.run { vm.modelPickerSections.pinned.map(\.selectionID) } == [selectedID])
        #expect(await MainActor.run { vm.modelPickerSections.recent.isEmpty })
    }

    @Test func `selecting provider qualified model disambiguates duplicate model I ds`() async throws {
        let now = Date().timeIntervalSince1970 * 1000
        let history = historyPayload()
        let sessions = sessionsResponse(
            sessionEntry(updatedAt: now, model: "gpt-4.1-mini", modelProvider: "openrouter"),
            ts: now,
            defaults: OpenClawChatSessionsDefaults(model: "openrouter/gpt-4.1-mini", contextTokens: nil))
        let models = [
            modelChoice(id: "gpt-4.1-mini", name: "GPT-4.1 mini", provider: "openai"),
            modelChoice(id: "gpt-4.1-mini", name: "GPT-4.1 mini", provider: "openrouter"),
        ]

        let (transport, vm) = try await bootstrapped(makeViewModel(
            historyResponses: [history],
            sessionsResponses: [sessions],
            modelResponses: [models]))

        #expect(await MainActor.run { vm.modelSelectionID } == "openrouter/gpt-4.1-mini")

        await MainActor.run { vm.selectModel("openai/gpt-4.1-mini") }

        await vm.waitForPendingSessionSettings(for: vm.currentModelPatchTarget())
        #expect(await transport.calls.patchedModels == ["openai/gpt-4.1-mini"])
    }

    @Test func `slash model I ds stay provider qualified in selection and patch`() async throws {
        let now = Date().timeIntervalSince1970 * 1000
        let history = historyPayload()
        let sessions = sessionsResponse(
            sessionEntry(key: "agent:main:main", updatedAt: now, model: nil),
            ts: now)
        let models = [
            modelChoice(
                id: "openai/gpt-5.4",
                name: "GPT-5.4 via Vercel AI Gateway",
                provider: "vercel-ai-gateway"),
        ]

        let (transport, vm) = try await bootstrapped(makeViewModel(
            historyResponses: [history],
            sessionsResponses: [sessions],
            modelResponses: [models]))

        await MainActor.run { vm.selectModel("vercel-ai-gateway/openai/gpt-5.4") }

        await vm.waitForPendingSessionSettings(for: vm.currentModelPatchTarget())
        #expect(await transport.calls.patchedModels == ["vercel-ai-gateway/openai/gpt-5.4"])
    }

    @Test @MainActor func `stale model patch completions do not overwrite newer selection`() async throws {
        let suiteName = "ChatViewModelTests.staleModelPicker.\(UUID().uuidString)"
        let defaults = try #require(UserDefaults(suiteName: suiteName))
        defer { defaults.removePersistentDomain(forName: suiteName) }
        let modelPickerStore = ChatModelPickerStore(defaults: defaults)
        let firstPatchGate = AsyncGate()
        let now = Date().timeIntervalSince1970 * 1000
        let history = historyPayload()
        let sessions = sessionsResponse(
            sessionEntry(key: "main", updatedAt: now, model: nil),
            ts: now)
        let models = [
            modelChoice(id: "gpt-5.4", name: "GPT-5.4", provider: "openai"),
            modelChoice(id: "gpt-5.4-pro", name: "GPT-5.4 Pro", provider: "openai"),
        ]

        let (transport, vm) = try await bootstrapped(makeViewModel(
            historyResponses: [history],
            sessionsResponses: [sessions],
            modelResponses: [models],
            setSessionModelHook: { model in
                if model == "openai/gpt-5.4" {
                    await firstPatchGate.wait()
                }
            },
            modelPickerStore: modelPickerStore))

        await MainActor.run { vm.selectModel("openai/gpt-5.4") }
        await transport.waitForState { $0.patchedModels.count >= 1 }
        #expect(await transport.calls.patchedModels == ["openai/gpt-5.4"])

        await MainActor.run { vm.selectModel("openai/gpt-5.4-pro") }
        await firstPatchGate.open()

        await vm.waitForPendingSessionSettings(in: "main")
        #expect(await transport.calls.patchedModels == ["openai/gpt-5.4", "openai/gpt-5.4-pro"])
        let send = try #require(await sendUserMessage(vm, text: "after model patches"))
        await send.value
        _ = try await waitForLastSentRunId(transport)

        #expect(await MainActor.run { vm.modelSelectionID } == "openai/gpt-5.4-pro")
        #expect(await MainActor.run { vm.sessions.first(where: { $0.key == "main" })?.model } == "gpt-5.4-pro")
        #expect(await MainActor.run { vm.sessions.first(where: { $0.key == "main" })?.modelProvider } == "openai")
        #expect(modelPickerStore.recents == ["openai/gpt-5.4-pro"])
    }

    @Test func `quick model changes send only the latest after the one in flight`() async throws {
        let firstPatchGate = AsyncGate()
        let now = Date().timeIntervalSince1970 * 1000
        let sessions = sessionsResponse(sessionEntry(key: "main", updatedAt: now, model: nil))
        let models = [
            modelChoice(id: "gpt-first", name: "First", provider: "openai"),
            modelChoice(id: "gpt-middle", name: "Middle", provider: "openai"),
            modelChoice(id: "gpt-second", name: "Second", provider: "openai"),
        ]
        let (transport, vm) = try await bootstrapped(makeViewModel(
            sessionsResponses: [sessions],
            modelResponses: [models],
            modelPatchResults: [
                openAIModelPatchResult("gpt-first", thinking: "high"),
                openAIModelPatchResult("gpt-second", thinking: "medium"),
            ],
            setSessionModelHook: { model in
                if model == "openai/gpt-first" {
                    await firstPatchGate.wait()
                }
            }))
        await MainActor.run { vm.selectModel("openai/gpt-first") }
        await transport.waitForState { $0.patchedModels.count >= 1 }
        await MainActor.run {
            vm.selectModel("openai/gpt-middle")
            #expect(vm.modelSelectionID == "openai/gpt-middle")
            vm.selectModel("openai/gpt-second")
            #expect(vm.modelSelectionID == "openai/gpt-second")
        }
        #expect(await transport.calls.patchedModels == ["openai/gpt-first"])

        await firstPatchGate.open()
        await vm.waitForPendingSessionSettings(for: vm.currentModelPatchTarget())
        #expect(await transport.calls.patchedModels == ["openai/gpt-first", "openai/gpt-second"])
        #expect(await MainActor.run { vm.modelSelectionID } == "openai/gpt-second")
        #expect(await MainActor.run { vm.sessions.first?.model } == "gpt-second")
    }

    @Test func `thinking patch follows in flight model patch on shared settings lane`() async throws {
        let modelPatchGate = AsyncGate()
        let sessions = sessionsResponse(
            sessionEntry(
                model: "claude-fable-5",
                modelProvider: "anthropic",
                thinkingLevels: [thinkingOption("off"), thinkingOption("high"), thinkingOption("ultra")]))
        let models = [
            modelChoice(id: "gpt-5.6-luna", name: "Sol", provider: "openai", reasoning: true),
        ]
        let (transport, vm) = try await bootstrapped(makeViewModel(
            sessionsResponses: [sessions],
            modelResponses: [models],
            modelPatchResults: [
                openAIModelPatchResult(
                    "gpt-5.6-luna",
                    thinking: "high",
                    levels: [thinkingOption("off"), thinkingOption("high"), thinkingOption("ultra")]),
            ],
            setSessionModelHook: { model in
                if model == "openai/gpt-5.6-luna" {
                    await modelPatchGate.wait()
                }
            }))
        await MainActor.run {
            vm.selectModel("openai/gpt-5.6-luna")
            vm.selectThinkingLevel("ultra")
        }
        await transport.waitForState { $0.patchedModels.count >= 1 }
        #expect(await transport.calls.patchedModels == ["openai/gpt-5.6-luna"])
        try await Task.sleep(for: .milliseconds(50))
        #expect(await (transport.calls.patchedThinkingLevels).isEmpty)

        await modelPatchGate.open()
        await vm.waitForPendingSessionSettings(in: "main")
        #expect(await transport.calls.patchedThinkingLevels == ["ultra"])
        #expect(await MainActor.run { vm.modelSelectionID } == "openai/gpt-5.6-luna")
        #expect(await MainActor.run { vm.thinkingLevel } == "ultra")
    }

    @Test func `send waits for in flight model patch to finish`() async throws {
        let now = Date().timeIntervalSince1970 * 1000
        let history = historyPayload()
        let sessions = sessionsResponse(
            sessionEntry(key: "main", updatedAt: now, model: nil),
            ts: now)
        let models = [
            modelChoice(id: "gpt-5.4", name: "GPT-5.4", provider: "openai"),
        ]
        let gate = AsyncGate()

        let (transport, vm) = try await bootstrapped(makeViewModel(
            historyResponses: [history],
            sessionsResponses: [sessions],
            modelResponses: [models],
            setSessionModelHook: { model in
                if model == "openai/gpt-5.4" {
                    await gate.wait()
                }
            }))

        await MainActor.run { vm.selectModel("openai/gpt-5.4") }
        await transport.waitForState { $0.patchedModels.count >= 1 }
        #expect(await transport.calls.patchedModels == ["openai/gpt-5.4"])

        let send = await sendUserMessage(vm, text: "hello")
        await waitForObservedState { vm.isSending }
        #expect(await transport.calls.sentRunIds.last == nil)

        await MainActor.run { vm.selectThinkingLevel("high") }
        #expect(await MainActor.run { vm.thinkingLevel } == "high")

        await gate.open()

        await send?.value
        #expect(await transport.calls.sentRunIds.last != nil)
        #expect(await transport.calls.sentThinkingLevels == ["off"])
    }

    @Test func `cold live send omits thinking when sessions list omits live chat despite off-only roster defaults`() async throws {
        let now = Date().timeIntervalSince1970 * 1000
        let history = OpenClawChatHistoryPayload(
            sessionKey: "main",
            sessionId: "sess-main",
            messages: [],
            thinkingLevel: nil)
        let offOnlyDefaults = OpenClawChatSessionsDefaults(
            modelProvider: "openai",
            model: "gpt-off-only",
            contextTokens: nil,
            thinkingLevels: [OpenClawChatThinkingLevelOption(id: "off", label: "Off")],
            thinkingDefault: "off")
        let sessions = sessionsResponse(
            [sessionEntry(key: "other", updatedAt: now)],
            ts: now,
            defaults: offOnlyDefaults)
        let models = [
            modelChoice(id: "gpt-off-only", name: "GPT Off Only", provider: "openai", reasoning: false),
        ]

        let (transport, vm) = try await bootstrapped(makeViewModel(
            historyResponses: [history],
            sessionsResponses: [sessions],
            modelResponses: [models]))

        let send = await sendUserMessage(vm, text: "hello opus")
        await send?.value
        #expect(await transport.calls.sentThinkingLevels == [OpenClawChatViewModel.inheritedThinkingLevelForSend])
    }

    @Test func `cold live send omits thinking when sessions list omits live chat despite multi-level roster defaults`() async throws {
        let now = Date().timeIntervalSince1970 * 1000
        let history = OpenClawChatHistoryPayload(
            sessionKey: "main",
            sessionId: "sess-main",
            messages: [],
            thinkingLevel: nil)
        let multiLevelDefaults = OpenClawChatSessionsDefaults(
            modelProvider: "openai",
            model: "gpt-5.4",
            contextTokens: nil,
            thinkingLevels: [
                OpenClawChatThinkingLevelOption(id: "low", label: "Low"),
                OpenClawChatThinkingLevelOption(id: "medium", label: "Medium"),
                OpenClawChatThinkingLevelOption(id: "high", label: "High"),
            ],
            thinkingDefault: "low")
        let sessions = sessionsResponse(
            [sessionEntry(key: "other", updatedAt: now)],
            ts: now,
            defaults: multiLevelDefaults)

        let (transport, vm) = try await bootstrapped(makeViewModel(
            historyResponses: [history],
            sessionsResponses: [sessions]))

        let send = await sendUserMessage(vm, text: "hello opus")
        await send?.value
        #expect(await transport.calls.sentThinkingLevels == [OpenClawChatViewModel.inheritedThinkingLevelForSend])
    }

    @Test func `failed latest model selection restores earlier success without replay`() async throws {
        let firstPatchGate = AsyncGate()
        let secondPatchGate = AsyncGate()
        let now = Date().timeIntervalSince1970 * 1000
        let history = historyPayload()
        let sessions = sessionsResponse(
            sessionEntry(key: "main", updatedAt: now, model: nil),
            ts: now)
        let models = [
            modelChoice(id: "gpt-5.4", name: "GPT-5.4", provider: "openai"),
            modelChoice(id: "gpt-5.4-pro", name: "GPT-5.4 Pro", provider: "openai"),
        ]

        let (transport, vm) = try await bootstrapped(makeViewModel(
            historyResponses: [history],
            sessionsResponses: [sessions],
            modelResponses: [models],
            setSessionModelHook: { model in
                if model == "openai/gpt-5.4" {
                    await firstPatchGate.wait()
                    return
                }
                if model == "openai/gpt-5.4-pro" {
                    await secondPatchGate.wait()
                    throw NSError(domain: "test", code: 1, userInfo: [NSLocalizedDescriptionKey: "boom"])
                }
            }))

        await MainActor.run { vm.selectModel("openai/gpt-5.4") }
        await transport.waitForState { $0.patchedModels.count >= 1 }
        #expect(await transport.calls.patchedModels == ["openai/gpt-5.4"])
        await MainActor.run { vm.selectModel("openai/gpt-5.4-pro") }
        await firstPatchGate.open()
        await transport.waitForState { $0.patchedModels.count >= 2 }
        #expect(await transport.calls.patchedModels == ["openai/gpt-5.4", "openai/gpt-5.4-pro"])
        #expect(await MainActor.run { vm.modelSelectionID } == "openai/gpt-5.4-pro")
        await secondPatchGate.open()
        await vm.waitForPendingSessionSettings(in: "main")

        #expect(await MainActor.run { vm.modelSelectionID } == "openai/gpt-5.4")
        #expect(await MainActor.run { vm.sessions.first(where: { $0.key == "main" })?.model } == "gpt-5.4")
        #expect(await MainActor.run { vm.sessions.first(where: { $0.key == "main" })?.modelProvider } == "openai")
        #expect(await transport.calls.patchedModels == ["openai/gpt-5.4", "openai/gpt-5.4-pro", "openai/gpt-5.4-pro"])
    }

    @Test func `two failed queued model patches restore the confirmed model`() async throws {
        let firstPatchGate = AsyncGate()
        let now = Date().timeIntervalSince1970 * 1000
        let sessions = sessionsResponse(
            sessionEntry(updatedAt: now, model: "gpt-original", modelProvider: "openai"))
        let models = [
            modelChoice(id: "gpt-original", name: "Original", provider: "openai"),
            modelChoice(id: "gpt-first", name: "First", provider: "openai"),
            modelChoice(id: "gpt-second", name: "Second", provider: "openai"),
        ]
        let (transport, vm) = try await bootstrapped(makeViewModel(
            sessionsResponses: [sessions],
            modelResponses: [models],
            setSessionModelHook: { model in
                guard model == "openai/gpt-first" || model == "openai/gpt-second" else { return }
                if model == "openai/gpt-first" { await firstPatchGate.wait() }
                throw NSError(
                    domain: "test",
                    code: 1,
                    userInfo: [NSLocalizedDescriptionKey: "patch failed"])
            }))
        await MainActor.run { vm.selectModel("openai/gpt-first") }
        await transport.waitForState { $0.patchedModels.count == 1 }
        await MainActor.run { vm.selectModel("openai/gpt-second") }
        await firstPatchGate.open()

        await vm.waitForPendingSessionSettings(in: "main")
        let failedAttempts = ["openai/gpt-first", "openai/gpt-first", "openai/gpt-second", "openai/gpt-second"]
        #expect(await transport.calls.patchedModels == failedAttempts)
        #expect(await MainActor.run { vm.modelSelectionID } == "openai/gpt-original")
        #expect(await MainActor.run { vm.sessions.first?.model } == "gpt-original")

        await MainActor.run { vm.selectModel("openai/gpt-first") }
        await vm.waitForPendingSessionSettings(in: "main")
        #expect(await transport.calls.patchedModels == failedAttempts + ["openai/gpt-first", "openai/gpt-first"])
    }

    @Test @MainActor func `switch session notifies session changed callback`() async throws {
        var changedSessionKeys: [String] = []
        let (_, vm) = try await bootstrapped(makeViewModel(
            historyResponses: mainAndOtherHistory(),
            onSessionChanged: { changedSessionKeys.append($0) }), sessionId: "sess-main")

        vm.switchSession(to: "other")

        await vm.bootstrapTask?.value
        #expect(vm.sessionKey == "other" && vm.sessionId == "sess-other")
        #expect(changedSessionKeys == ["other"])
    }

    @Test @MainActor func `sync session does not notify session changed callback`() async throws {
        var changedSessionKeys: [String] = []
        let (_, vm) = try await bootstrapped(makeViewModel(
            historyResponses: mainAndOtherHistory(),
            onSessionChanged: { changedSessionKeys.append($0) }), sessionId: "sess-main")

        vm.syncSession(to: "other")

        await vm.bootstrapTask?.value
        #expect(vm.sessionKey == "other" && vm.sessionId == "sess-other")
        #expect(changedSessionKeys.isEmpty)
    }

    @Test @MainActor func `refresh ignores late history from canceled bootstrap for same session`() async {
        let staleHistoryGate = SessionSubscribeGate()
        let mainHistoryCount = AsyncCounter()
        let (_, vm) = await makeViewModel(
            historyResponses: [
                textHistory(sessionId: "sess-stale-load", assistantText("stale load", at: 1)),
                textHistory(sessionId: "sess-current-refresh", assistantText("current refresh", at: 2)),
            ],
            requestHistoryHook: { sessionKey in
                guard sessionKey == "main" else { return }
                if await mainHistoryCount.increment() == 1 {
                    await staleHistoryGate.wait()
                }
            })

        vm.load()
        let canceledBootstrap = vm.bootstrapTask
        await staleHistoryGate.waitUntilBlocked()

        vm.refresh()
        await staleHistoryGate.release()
        await vm.bootstrapTask?.value
        #expect(vm.sessionId == "sess-current-refresh")
        #expect(vm.messages.contains { message in
            message.content.contains { $0.text == "current refresh" }
        })

        await canceledBootstrap?.value

        #expect(await MainActor.run { vm.sessionId } == "sess-current-refresh")
        #expect(await MainActor.run {
            !vm.messages.contains { message in
                message.content.contains { $0.text == "stale load" }
            }
        })
    }

    @Test @MainActor func `manual refresh invalidates older same session event refresh`() async throws {
        let staleRefreshGate = SessionSubscribeGate()
        let mainHistoryCount = AsyncCounter()
        let staleRefreshReleasedCount = AsyncCounter()
        let (_, vm) = try await bootstrapped(makeViewModel(
            historyResponses: [
                historyPayload(),
                textHistory(sessionId: "sess-main-event-stale", assistantText("stale same-session event", at: 1)),
                textHistory(sessionId: "sess-main-manual-refresh", assistantText("current manual refresh", at: 2)),
            ],
            requestHistoryHook: { sessionKey in
                guard sessionKey == "main" else { return }
                let count = await mainHistoryCount.increment()
                if count == 2 {
                    await staleRefreshGate.wait()
                    _ = await staleRefreshReleasedCount.increment()
                }
            }), sessionId: "sess-main")

        let eventRefresh = vm.handleTransportEvent(.seqGap)
        await staleRefreshGate.waitUntilBlocked()
        #expect(await mainHistoryCount.current() == 2)

        vm.refresh()
        await staleRefreshGate.release()
        await vm.bootstrapTask?.value
        #expect(vm.sessionId == "sess-main-manual-refresh")
        #expect(vm.messages.contains { message in
            message.content.contains { $0.text == "current manual refresh" }
        })

        await eventRefresh?.value
        #expect(await staleRefreshReleasedCount.current() == 1)

        #expect(await MainActor.run { vm.sessionId } == "sess-main-manual-refresh")
        #expect(await MainActor.run {
            !vm.messages.contains { message in
                message.content.contains { $0.text == "stale same-session event" }
            }
        })
    }

    @Test @MainActor func `failed newer same session refresh does not drop older successful send refresh`() async throws {
        let sendRefreshGate = SessionSubscribeGate()
        let mainHistoryCount = AsyncCounter()
        let now = Date().timeIntervalSince1970 * 1000
        let (transport, vm) = try await bootstrapped(makeViewModel(
            historyResponses: [
                historyPayload(),
                textHistory(
                    sessionId: "sess-main-send-refresh",
                    userText("hello", at: now),
                    assistantText("reply from older success", at: now + 1)),
            ],
            requestHistoryHook: { sessionKey in
                guard sessionKey == "main" else { return }
                let count = await mainHistoryCount.increment()
                if count == 2 {
                    await sendRefreshGate.wait()
                }
                if count == 3 {
                    throw NSError(
                        domain: "ChatViewModelTests",
                        code: 1,
                        userInfo: [NSLocalizedDescriptionKey: "newer event refresh failed"])
                }
            }), sessionId: "sess-main")

        vm.input = "hello"
        let send = try #require(vm.send())
        let runId = try await waitForLastSentRunId(transport)
        await sendRefreshGate.waitUntilBlocked()
        #expect(await mainHistoryCount.current() == 2)

        let finalRefresh = vm.handleTransportEvent(
            finalChatEvent(runId: runId))
        await sendRefreshGate.release()
        await finalRefresh?.value
        #expect(await mainHistoryCount.current() == 3)

        await send.value
        #expect(await MainActor.run {
            vm.sessionId == "sess-main-send-refresh" &&
                vm.messages.contains { message in
                    message.content.contains { $0.text == "reply from older success" }
                }
        })
    }

    @Test @MainActor func `newer empty terminal refresh does not drop older assistant run refresh`() async throws {
        let sendRefreshGate = SessionSubscribeGate()
        let mainHistoryCount = AsyncCounter()
        let now = Date().timeIntervalSince1970 * 1000
        let (transport, vm) = try await bootstrapped(makeViewModel(
            historyResponses: [
                historyPayload(),
                textHistory(
                    sessionId: "sess-main-send-refresh",
                    userText("hello", at: now),
                    assistantText("reply from older success", at: now + 1)),
                textHistory(sessionId: "sess-main-terminal-empty-refresh", userText("hello", at: now)),
            ],
            requestHistoryHook: { sessionKey in
                guard sessionKey == "main" else { return }
                let count = await mainHistoryCount.increment()
                if count == 2 {
                    await sendRefreshGate.wait()
                }
            }), sessionId: "sess-main")

        vm.input = "hello"
        let send = try #require(vm.send())
        let runId = try await waitForLastSentRunId(transport)
        await sendRefreshGate.waitUntilBlocked()
        #expect(await mainHistoryCount.current() == 2)

        let finalRefresh = vm.handleTransportEvent(
            finalChatEvent(runId: runId))
        await sendRefreshGate.release()
        await finalRefresh?.value
        #expect(await MainActor.run {
            vm.sessionId == "sess-main-terminal-empty-refresh" &&
                vm.pendingRunCount == 0
        })

        await send.value
        #expect(await MainActor.run {
            vm.sessionId == "sess-main-terminal-empty-refresh" &&
                vm.pendingRunCount == 0 &&
                vm.messages.contains { message in
                    message.content.contains { $0.text == "reply from older success" }
                }
        })
    }

    @Test @MainActor func `newer user only terminal refresh preserves final event and older assistant run refresh`() async throws {
        let sendRefreshGate = SessionSubscribeGate()
        let mainHistoryCount = AsyncCounter()
        let now = Date().timeIntervalSince1970 * 1000
        let (transport, vm) = try await bootstrapped(makeViewModel(
            historyResponses: [
                historyPayload(),
                textHistory(
                    sessionId: "sess-main-send-refresh",
                    userText("hello", at: now),
                    assistantText("reply from durable history", at: now + 1)),
                textHistory(sessionId: "sess-main-terminal-user-only-refresh", userText("hello", at: now)),
            ],
            requestHistoryHook: { sessionKey in
                guard sessionKey == "main" else { return }
                let count = await mainHistoryCount.increment()
                if count == 2 {
                    await sendRefreshGate.wait()
                }
            }), sessionId: "sess-main")

        vm.input = "hello"
        let send = try #require(vm.send())
        let runId = try await waitForLastSentRunId(transport)
        await sendRefreshGate.waitUntilBlocked()
        #expect(await mainHistoryCount.current() == 2)

        let finalRefresh = vm.handleTransportEvent(
            finalChatEvent(
                runId: runId,
                message: assistantText("reply from final event", at: now + 0.5)))
        await sendRefreshGate.release()
        await finalRefresh?.value
        #expect(await MainActor.run {
            vm.sessionId == "sess-main-terminal-user-only-refresh" &&
                vm.messages.contains { message in
                    message.content.contains { $0.text == "reply from final event" }
                }
        })

        await send.value
        #expect(await MainActor.run {
            vm.sessionId == "sess-main-terminal-user-only-refresh" &&
                vm.pendingRunCount == 0 &&
                vm.messages.contains { message in
                    message.content.contains { $0.text == "reply from durable history" }
                }
        })
    }

    @Test(arguments: [
        false,
        true,
    ]) @MainActor func `manual refresh user only history does not drop older assistant run refresh`(
        cursorBearing: Bool) async throws
    {
        let sendRefreshGate = SessionSubscribeGate()
        let mainHistoryCount = AsyncCounter()
        let now = Date().timeIntervalSince1970 * 1000
        let (_, vm) = try await bootstrapped(makeViewModel(
            historyResponses: [
                historyPayload(deltaCursor: cursorBearing ? "0" : nil),
                historyPayload(
                    sessionId: "sess-main-send-refresh",
                    messages: [
                        userText("hello", at: now),
                        assistantText("reply from older success", at: now + 1),
                    ],
                    deltaCursor: cursorBearing ? "1" : nil),
                historyPayload(
                    sessionId: "sess-main-manual-user-only-refresh",
                    messages: [userText("hello", at: now)],
                    deltaCursor: cursorBearing ? "0" : nil),
            ],
            requestHistoryHook: { sessionKey in
                guard sessionKey == "main" else { return }
                let count = await mainHistoryCount.increment()
                if count == 2 {
                    await sendRefreshGate.wait()
                }
            }), sessionId: "sess-main")

        vm.input = "hello"
        let send = vm.send()
        await sendRefreshGate.waitUntilBlocked()
        #expect(await mainHistoryCount.current() == 2)

        vm.refresh()
        await sendRefreshGate.release()
        await vm.bootstrapTask?.value
        #expect(vm.sessionId == "sess-main-manual-user-only-refresh" && vm.pendingRunCount == 0)

        await send?.value
        #expect(vm.sessionId == "sess-main-manual-user-only-refresh")
        #expect(vm.messages.contains { message in
            message.content.contains { $0.text == "reply from older success" }
        })
    }

    @Test(arguments: [
        false,
        true,
    ]) @MainActor func `manual refresh older complete history does not drop pending user assistant run refresh`(
        cursorBearing: Bool) async throws
    {
        let sendRefreshGate = SessionSubscribeGate()
        let mainHistoryCount = AsyncCounter()
        let now = Date().timeIntervalSince1970 * 1000
        let olderCompleteMessages = [
            userText("older question", at: now - 2),
            assistantText("older answer", at: now - 1),
        ]
        let (_, vm) = try await bootstrapped(makeViewModel(
            historyResponses: [
                historyPayload(
                    messages: olderCompleteMessages,
                    deltaCursor: cursorBearing ? "0" : nil),
                historyPayload(
                    sessionId: "sess-main-send-refresh",
                    messages: olderCompleteMessages + [
                        userText("hello", at: now),
                        assistantText("reply from pending turn", at: now + 1),
                    ],
                    deltaCursor: cursorBearing ? "1" : nil),
                historyPayload(
                    sessionId: "sess-main-manual-older-complete-refresh",
                    messages: olderCompleteMessages,
                    deltaCursor: cursorBearing ? "0" : nil),
            ],
            requestHistoryHook: { sessionKey in
                guard sessionKey == "main" else { return }
                let count = await mainHistoryCount.increment()
                if count == 2 {
                    await sendRefreshGate.wait()
                }
            }), sessionId: "sess-main")

        vm.input = "hello"
        let send = vm.send()
        await sendRefreshGate.waitUntilBlocked()
        #expect(await mainHistoryCount.current() == 2)

        vm.refresh()
        await sendRefreshGate.release()
        await vm.bootstrapTask?.value
        #expect(vm.sessionId == "sess-main-manual-older-complete-refresh")
        #expect(vm.messages.contains { message in
            message.content.contains { $0.text == "older answer" }
        })

        await send?.value
        #expect(vm.sessionId == "sess-main-manual-older-complete-refresh")
        #expect(vm.messages.contains { message in
            message.content.contains { $0.text == "reply from pending turn" }
        })
    }

    @Test(arguments: [
        false,
        true,
    ]) @MainActor func `manual stale complete refresh after final event does not drop durable reply refresh`(
        cursorBearing: Bool) async throws
    {
        let sendRefreshGate = SessionSubscribeGate()
        let eventRefreshGate = SessionSubscribeGate()
        let mainHistoryCount = AsyncCounter()
        let now = Date().timeIntervalSince1970 * 1000
        let olderCompleteMessages = [
            userText("older question", at: now - 2),
            assistantText("older answer", at: now - 1),
        ]
        let (transport, vm) = try await bootstrapped(makeViewModel(
            historyResponses: [
                historyPayload(
                    messages: olderCompleteMessages,
                    deltaCursor: cursorBearing ? "0" : nil),
                historyPayload(
                    sessionId: "sess-main-send-refresh",
                    messages: olderCompleteMessages + [
                        userText("hello", at: now),
                        assistantText("durable reply", at: now + 1),
                    ],
                    deltaCursor: cursorBearing ? "1" : nil),
                historyPayload(
                    sessionId: "sess-main-event-stale-complete-refresh",
                    messages: olderCompleteMessages,
                    deltaCursor: cursorBearing ? "0" : nil),
                historyPayload(
                    sessionId: "sess-main-manual-stale-complete-refresh",
                    messages: olderCompleteMessages,
                    deltaCursor: cursorBearing ? "0" : nil),
            ],
            requestHistoryHook: { sessionKey in
                guard sessionKey == "main" else { return }
                let count = await mainHistoryCount.increment()
                if count == 2 {
                    await sendRefreshGate.wait()
                }
                if count == 3 {
                    await eventRefreshGate.wait()
                }
            }), sessionId: "sess-main")

        vm.input = "hello"
        let send = try #require(vm.send())
        let runId = try await waitForLastSentRunId(transport)
        await sendRefreshGate.waitUntilBlocked()
        #expect(await mainHistoryCount.current() == 2)

        let finalRefresh = vm.handleTransportEvent(
            finalChatEvent(
                runId: runId,
                message: assistantText("local final reply", at: now + 0.5)))
        await sendRefreshGate.release()
        await eventRefreshGate.waitUntilBlocked()
        #expect(await MainActor.run {
            vm.messages.contains { message in
                message.content.contains { $0.text == "local final reply" }
            }
        })

        vm.refresh()
        await eventRefreshGate.release()
        await vm.bootstrapTask?.value
        #expect(await mainHistoryCount.current() == 4)
        #expect(vm.sessionId == "sess-main-manual-stale-complete-refresh")
        #expect(vm.messages.contains { message in
            message.content.contains { $0.text == "durable reply" }
        })

        await finalRefresh?.value
        #expect(await MainActor.run {
            vm.sessionId == "sess-main-manual-stale-complete-refresh"
        })

        await send.value
        #expect(await MainActor.run {
            vm.sessionId == "sess-main-manual-stale-complete-refresh" &&
                vm.messages.contains { message in
                    message.content.contains { $0.text == "durable reply" }
                }
        })
    }

    @Test @MainActor func `bootstrap history preserves an optimistic send before its gateway echo`() async {
        let historyGate = SessionSubscribeGate()
        let sendGate = SessionSubscribeGate()
        let modelsGate = SessionSubscribeGate()
        let (_, vm) = await makeViewModel(
            modelCatalogHook: { _ in
                await modelsGate.wait()
                return nil
            },
            requestHistoryHook: { _ in await historyGate.wait() },
            sendMessageHook: { _ in
                await sendGate.wait()
                throw CancellationError()
            })

        vm.load()
        await historyGate.waitUntilBlocked()
        vm.input = "Keep this submitted draft visible"
        #expect(vm.canSend)
        vm.send()
        await sendGate.waitUntilBlocked()
        #expect(vm.messages.containsUserText("Keep this submitted draft visible"))
        #expect(vm.input.isEmpty)

        await historyGate.release()
        // Bootstrap requests models only after applying its earlier history response.
        await modelsGate.waitUntilBlocked()
        #expect(vm.messages.containsUserText("Keep this submitted draft visible"))

        let bootstrapFinished = AsyncGate()
        withObservationTracking {
            _ = vm.isLoading
        } onChange: {
            Task { await bootstrapFinished.open() }
        }
        await modelsGate.release()
        await bootstrapFinished.wait()

        let sendFinished = AsyncGate()
        withObservationTracking {
            _ = vm.isSending
        } onChange: {
            Task { await sendFinished.open() }
        }
        vm.detachTransport()
        await sendGate.release()
        await sendFinished.wait()
    }

    @Test @MainActor func `bootstrap history does not overwrite newer same session refresh`() async {
        let bootstrapHistoryGate = SessionSubscribeGate()
        let mainHistoryCount = AsyncCounter()
        let sessions = sessionsResponse(
            sessionEntry(key: "main", updatedAt: Date().timeIntervalSince1970 * 1000),
            ts: Date().timeIntervalSince1970 * 1000)
        let (_, vm) = await makeViewModel(
            historyResponses: [
                textHistory(sessionId: "sess-main-bootstrap-stale", assistantText("stale bootstrap", at: 1)),
                textHistory(sessionId: "sess-main-event-newer", assistantText("newer event refresh", at: 2)),
            ],
            sessionsResponses: [sessions],
            modelResponses: [[modelChoice(id: "glm-5.1", name: "GLM 5.1")]],
            requestHistoryHook: { sessionKey in
                guard sessionKey == "main" else { return }
                if await mainHistoryCount.increment() == 1 {
                    await bootstrapHistoryGate.wait()
                }
            })

        vm.load()
        let bootstrap = vm.bootstrapTask
        await bootstrapHistoryGate.waitUntilBlocked()

        let refresh = vm.handleTransportEvent(.seqGap)
        await bootstrapHistoryGate.release()
        await refresh?.value
        #expect(vm.sessionId == "sess-main-event-newer")
        #expect(vm.messages.contains { message in
            message.content.contains { $0.text == "newer event refresh" }
        })

        await bootstrap?.value

        #expect(vm.sessionId == "sess-main-event-newer")
        #expect(!vm.messages.contains { message in
            message.content.contains { $0.text == "stale bootstrap" }
        })
        #expect(vm.healthOK)
        #expect(vm.sessions.contains { $0.key == "main" })
        #expect(vm.modelChoices.contains { $0.modelID == "glm-5.1" })
    }

    @Test @MainActor func `stale fallback refresh keeps retrying while run remains pending`() async throws {
        let staleFallbackGate = SessionSubscribeGate()
        let mainHistoryCount = AsyncCounter()
        let staleFallbackReleasedCount = AsyncCounter()
        let (transport, vm) = await makeViewModel(
            requestHistoryHook: { sessionKey in
                guard sessionKey == "main" else { return }
                let count = await mainHistoryCount.increment()
                if count == 3 {
                    await staleFallbackGate.wait()
                    _ = await staleFallbackReleasedCount.increment()
                }
            },
            historyResponseHook: { _, index, sentRunIds in
                guard let runId = sentRunIds.last else { return nil }
                let responseTime = Date().timeIntervalSince1970 * 1000
                if (1...3).contains(index) {
                    let sessionId = switch index {
                    case 1: "sess-main-send-refresh"
                    case 2: "sess-main-stale-fallback"
                    default: "sess-main-newer-empty-refresh"
                    }
                    return historyPayload(
                        sessionId: sessionId,
                        messages: [userText("hello", at: responseTime, idempotencyKey: "\(runId):user")],
                        inFlightRun: OpenClawChatInFlightRun(runId: runId, text: ""))
                }
                guard index == 4 else { return nil }
                return textHistory(
                    sessionId: "sess-main-next-fallback",
                    userText("hello", at: responseTime, idempotencyKey: "\(runId):user"),
                    assistantText("reply from later fallback", at: responseTime + 1))
            },
            sendMessageStatus: "pending")
        vm.pendingRunRefreshDelaysMs = []
        vm.pendingRunSteadyRefreshDelayMs = 20

        try await loadAndWaitBootstrap(vm: vm, sessionId: "sess-main")

        vm.input = "hello"
        let send = try #require(vm.send())
        await send.value
        let completion = vm.pendingRunOwnerTasks.values.first
        _ = try await waitForLastSentRunId(transport)
        await staleFallbackGate.waitUntilBlocked()
        #expect(await mainHistoryCount.current() == 3)

        emitExternalFinal(transport: transport, runId: "external-run", sessionKey: "main")
        await staleFallbackGate.release()
        await waitForObservedState { vm.sessionId == "sess-main-newer-empty-refresh" }

        await staleFallbackReleasedCount.wait { $0 >= 1 }
        #expect(await staleFallbackReleasedCount.current() == 1)

        await mainHistoryCount.wait { $0 >= 5 }
        #expect(await mainHistoryCount.current() >= 5)
        await completion?.value
        #expect(await MainActor.run {
            vm.pendingRunCount == 0 &&
                vm.messages.contains { message in
                    message.content.contains { $0.text == "reply from later fallback" }
                }
        })
    }

    @Test @MainActor func `session activity without chat snapshot does not retain completed pending run`() async throws {
        let historyCalls = AsyncCounter()
        let (transport, vm) = try await bootstrapped(makeViewModel(
            requestHistoryHook: { _ in _ = await historyCalls.increment() },
            historyResponseHook: { _, index, sentRunIds in
                guard index > 0, let runId = sentRunIds.last else { return nil }
                let responseTime = Date().timeIntervalSince1970 * 1000
                return historyPayload(
                    messages: [
                        userText("hello", at: responseTime, idempotencyKey: "\(runId):user"),
                        assistantText("done", at: responseTime + 1),
                    ],
                    hasActiveRun: true)
            },
            sendMessageStatus: "pending"))
        vm.input = "hello"
        let send = try #require(vm.send())
        await send.value
        _ = try await waitForLastSentRunId(transport)

        #expect(await historyCalls.current() >= 2)
        #expect(vm.pendingRunCount == 0)
        #expect(vm.messages.contains { message in
            message.content.contains { $0.text == "done" }
        })
    }

    @Test @MainActor func `stale bootstrap history does not overwrite latest session`() async throws {
        let staleHistoryGate = SessionSubscribeGate()
        let staleHistoryReleasedCount = AsyncCounter()
        let (transport, vm) = try await bootstrapped(makeViewModel(
            historyResponses: [
                historyPayload(),
                historyPayload(
                    sessionKey: "other",
                    sessionId: "sess-other-stale",
                    messages: [assistantText("stale other", at: 1)]),
                textHistory(sessionId: "sess-main-current", assistantText("current main", at: 2)),
            ],
            requestHistoryHook: { sessionKey in
                if sessionKey == "other" {
                    await staleHistoryGate.wait()
                    _ = await staleHistoryReleasedCount.increment()
                }
            }), sessionId: "sess-main")

        vm.syncSession(to: "other")
        let staleBootstrap = vm.bootstrapTask
        await staleHistoryGate.waitUntilBlocked()
        #expect(await transport.calls.activeSessionKeys.last == "other")

        vm.syncSession(to: "main")
        await vm.bootstrapTask?.value
        #expect(vm.sessionKey == "main" && vm.sessionId == "sess-main-current")
        #expect(vm.messages.contains { message in
            message.content.contains { $0.text == "current main" }
        })

        await staleHistoryGate.release()
        await staleBootstrap?.value
        #expect(await staleHistoryReleasedCount.current() == 1)

        #expect(await MainActor.run { vm.sessionId } == "sess-main-current")
        #expect(await MainActor.run {
            !vm.messages.contains { message in
                message.content.contains { $0.text == "stale other" }
            }
        })
    }

    @Test @MainActor func `session switch clears old latest user before new session refreshes`() async throws {
        let staleBootstrapGate = SessionSubscribeGate()
        let otherHistoryCount = AsyncCounter()
        let staleBootstrapReleasedCount = AsyncCounter()
        let (_, vm) = try await bootstrapped(makeViewModel(
            historyResponses: [
                textHistory(userText("main pending question", at: 1)),
                historyPayload(
                    sessionKey: "other",
                    sessionId: "sess-other-bootstrap-stale",
                    messages: [assistantText("stale other bootstrap", at: 2)]),
                historyPayload(
                    sessionKey: "other",
                    sessionId: "sess-other-newer-refresh",
                    messages: [assistantText("newer other refresh", at: 3)]),
            ],
            requestHistoryHook: { sessionKey in
                guard sessionKey == "other" else { return }
                let count = await otherHistoryCount.increment()
                if count == 1 {
                    await staleBootstrapGate.wait()
                    _ = await staleBootstrapReleasedCount.increment()
                }
            }), sessionId: "sess-main")

        vm.syncSession(to: "other")
        let staleBootstrap = vm.bootstrapTask
        await staleBootstrapGate.waitUntilBlocked()
        #expect(await otherHistoryCount.current() == 1)
        #expect(await MainActor.run { vm.messages.isEmpty })

        let refresh = vm.handleTransportEvent(.seqGap)
        await staleBootstrapGate.release()
        await refresh?.value
        #expect(vm.sessionKey == "other" && vm.sessionId == "sess-other-newer-refresh")
        #expect(vm.messages.contains { message in
            message.content.contains { $0.text == "newer other refresh" }
        })

        await staleBootstrap?.value
        #expect(await staleBootstrapReleasedCount.current() == 1)

        #expect(await MainActor.run { vm.sessionId } == "sess-other-newer-refresh")
        #expect(await MainActor.run {
            !vm.messages.contains { message in
                message.content.contains { $0.text == "stale other bootstrap" }
            }
        })
    }

    @Test @MainActor func `stale seq gap refresh does not overwrite latest session`() async throws {
        let staleRefreshGate = SessionSubscribeGate()
        let mainHistoryCount = AsyncCounter()
        let staleRefreshReleasedCount = AsyncCounter()
        let (_, vm) = try await bootstrapped(makeViewModel(
            historyResponses: [
                historyPayload(),
                textHistory(sessionId: "sess-main-gap-stale", assistantText("stale gap", at: 1)),
                historyPayload(
                    sessionKey: "other",
                    sessionId: "sess-other-current",
                    messages: [assistantText("current other", at: 2)]),
            ],
            requestHistoryHook: { sessionKey in
                guard sessionKey == "main" else { return }
                let count = await mainHistoryCount.increment()
                if count == 2 {
                    await staleRefreshGate.wait()
                    _ = await staleRefreshReleasedCount.increment()
                }
            }), sessionId: "sess-main")

        let eventRefresh = vm.handleTransportEvent(.seqGap)
        await staleRefreshGate.waitUntilBlocked()
        #expect(await mainHistoryCount.current() == 2)

        vm.syncSession(to: "other")
        await vm.bootstrapTask?.value
        #expect(vm.sessionKey == "other" && vm.sessionId == "sess-other-current")
        #expect(vm.messages.contains { message in
            message.content.contains { $0.text == "current other" }
        })

        await staleRefreshGate.release()
        await eventRefresh?.value
        #expect(await staleRefreshReleasedCount.current() == 1)

        #expect(await MainActor.run { vm.sessionId } == "sess-other-current")
        #expect(await MainActor.run {
            !vm.messages.contains { message in
                message.content.contains { $0.text == "stale gap" }
            }
        })
    }

    @Test @MainActor func `send waiting for model patch does not send after session switch`() async throws {
        let modelPatchGate = SessionSubscribeGate()
        let modelPatchReleasedCount = AsyncCounter()
        let models = [modelChoice(id: "gpt-5.4", name: "GPT-5.4", provider: "openai")]
        let (transport, vm) = try await bootstrapped(makeViewModel(
            historyResponses: mainAndOtherHistory(),
            modelResponses: [models, models],
            setSessionModelHook: { _ in
                await modelPatchGate.wait()
                _ = await modelPatchReleasedCount.increment()
            }), sessionId: "sess-main")

        vm.selectModel("openai/gpt-5.4")
        await modelPatchGate.waitUntilBlocked()
        #expect(await transport.calls.patchedModels == ["openai/gpt-5.4"])

        vm.input = "hello before switch"
        let send = vm.send()
        await waitForObservedState { vm.pendingRunCount == 1 }

        vm.syncSession(to: "other")
        await vm.bootstrapTask?.value
        #expect(vm.sessionKey == "other" && vm.sessionId == "sess-other" && vm.pendingRunCount == 0)

        await modelPatchGate.release()
        await send?.value
        #expect(await modelPatchReleasedCount.current() == 1)

        #expect(await transport.calls.sentRunIds.isEmpty)
    }

    @Test @MainActor func `stale sync bootstrap restores current active session subscription`() async throws {
        let staleSubscribeGate = SessionSubscribeGate()
        let (transport, vm) = try await bootstrapped(makeViewModel(
            historyResponses: [
                historyPayload(),
                historyPayload(),
                historyPayload(sessionKey: "other", sessionId: "sess-other"),
            ],
            setActiveSessionHook: { sessionKey in
                if sessionKey == "other" {
                    await staleSubscribeGate.wait()
                }
            }), sessionId: "sess-main")

        vm.syncSession(to: "other")
        let staleBootstrap = vm.bootstrapTask
        await staleSubscribeGate.waitUntilBlocked()
        #expect(await transport.calls.activeSessionKeys.last == "other")

        vm.syncSession(to: "main")
        await vm.bootstrapTask?.value
        #expect(vm.sessionKey == "main")
        #expect(await Array(transport.calls.activeSessionKeys.suffix(2)) == ["other", "main"])

        await staleSubscribeGate.release()

        await staleBootstrap?.value
        #expect(await Array(transport.calls.activeSessionKeys.suffix(3)) == ["other", "main", "main"])
    }

    @Test @MainActor func `stale subscribe failure reasserts current active session subscription`() async throws {
        let staleSubscribeGate = SessionSubscribeGate()
        let (transport, vm) = try await bootstrapped(makeViewModel(
            historyResponses: [
                historyPayload(),
                historyPayload(),
            ],
            setActiveSessionHook: { sessionKey in
                if sessionKey == "other" {
                    await staleSubscribeGate.wait()
                    throw NSError(
                        domain: "TestChatTransport",
                        code: 1,
                        userInfo: [NSLocalizedDescriptionKey: "stale subscribe failed after side effect"])
                }
            }), sessionId: "sess-main")

        vm.syncSession(to: "other")
        let staleBootstrap = vm.bootstrapTask
        await staleSubscribeGate.waitUntilBlocked()
        #expect(await transport.calls.activeSessionKeys.last == "other")

        vm.syncSession(to: "main")
        await vm.bootstrapTask?.value
        #expect(await Array(transport.calls.activeSessionKeys.suffix(2)) == ["other", "main"])

        await staleSubscribeGate.release()

        await staleBootstrap?.value
        #expect(await Array(transport.calls.activeSessionKeys.suffix(3)) == ["other", "main", "main"])
    }

    @Test @MainActor func `stale sync repair reasserts latest active session subscription`() async throws {
        let staleSubscribeGate = SessionSubscribeGate()
        let staleRepairGate = SessionSubscribeGate()
        let mainSubscribeCount = AsyncCounter()
        let (transport, vm) = try await bootstrapped(makeViewModel(
            historyResponses: [
                historyPayload(),
                historyPayload(),
                historyPayload(sessionKey: "final", sessionId: "sess-final"),
            ],
            setActiveSessionHook: { sessionKey in
                if sessionKey == "other" {
                    await staleSubscribeGate.wait()
                }
                if sessionKey == "main" {
                    let count = await mainSubscribeCount.increment()
                    if count == 3 {
                        await staleRepairGate.wait()
                    }
                }
            }), sessionId: "sess-main")

        vm.syncSession(to: "other")
        let staleBootstrap = vm.bootstrapTask
        await staleSubscribeGate.waitUntilBlocked()
        #expect(await transport.calls.activeSessionKeys.last == "other")

        vm.syncSession(to: "main")
        await vm.bootstrapTask?.value
        #expect(await Array(transport.calls.activeSessionKeys.suffix(2)) == ["other", "main"])

        await staleSubscribeGate.release()
        await staleRepairGate.waitUntilBlocked()
        #expect(await Array(transport.calls.activeSessionKeys.suffix(3)) == ["other", "main", "main"])

        vm.syncSession(to: "final")
        await vm.bootstrapTask?.value
        #expect(vm.sessionKey == "final")
        #expect(await transport.calls.activeSessionKeys.last == "final")

        await staleRepairGate.release()

        await staleBootstrap?.value
        #expect(await Array(transport.calls.activeSessionKeys.suffix(3)) == ["main", "final", "final"])
    }

    @Test func `switching sessions ignores late model patch completion from previous session`() async throws {
        let now = Date().timeIntervalSince1970 * 1000
        let sessions = sessionsResponse(
            [
                sessionEntry(key: "main", updatedAt: now, model: nil),
                sessionEntry(key: "other", updatedAt: now - 1000, model: nil),
            ],
            ts: now)
        let models = [
            modelChoice(id: "gpt-5.4", name: "GPT-5.4", provider: "openai"),
        ]

        let (transport, vm) = try await bootstrapped(makeViewModel(
            historyResponses: [
                historyPayload(),
                historyPayload(sessionKey: "other", sessionId: "sess-other"),
                historyPayload(),
                historyPayload(sessionKey: "other", sessionId: "sess-other"),
            ],
            sessionsResponses: [sessions, sessions],
            modelResponses: [models, models],
            setSessionModelHook: { model in
                if model == "openai/gpt-5.4" {
                    try await Task.sleep(for: .milliseconds(200))
                }
            }), sessionId: "sess-main")

        await MainActor.run { vm.selectModel("openai/gpt-5.4") }
        await transport.waitForState { $0.patchedModels.count >= 1 }
        #expect(await transport.calls.patchedModels == ["openai/gpt-5.4"])
        await MainActor.run { vm.switchSession(to: "other") }

        await vm.bootstrapTask?.value
        #expect(await MainActor.run { vm.sessionKey == "other" && vm.sessionId == "sess-other" })

        await MainActor.run { vm.switchSession(to: "main") }
        await vm.bootstrapTask?.value
        #expect(await MainActor.run { vm.sessionKey == "main" && vm.sessionId == "sess-main" })
        let send = try #require(await sendUserMessage(vm, text: "after late model patch"))
        await send.value
        _ = try await waitForLastSentRunId(transport)

        await MainActor.run { vm.switchSession(to: "other") }
        await vm.bootstrapTask?.value
        #expect(await MainActor.run { vm.sessionKey == "other" && vm.sessionId == "sess-other" })

        #expect(await MainActor.run { vm.modelSelectionID } == OpenClawChatViewModel.defaultModelSelectionID)
        #expect(await MainActor.run { vm.sessions.first(where: { $0.key == "other" })?.model } == nil)
    }

    @Test func `late model patch updates captured canonical alias after agent switch`() async throws {
        let patchGate = AsyncGate()
        let now = Date().timeIntervalSince1970 * 1000
        let sessions = sessionsResponse(
            sessionEntry(key: "agent:alpha:main", updatedAt: now, model: nil),
            ts: now)
        let models = [
            modelChoice(id: "gpt-5.4", name: "GPT-5.4", provider: "openai"),
        ]

        let (transport, vm) = try await bootstrapped(makeViewModel(
            activeAgentId: "alpha",
            historyResponses: [
                historyPayload(),
                historyPayload(sessionId: "sess-beta"),
            ],
            sessionsResponses: [sessions],
            modelResponses: [models],
            setSessionModelHook: { model in
                if model == "openai/gpt-5.4" {
                    await patchGate.wait()
                }
            }), sessionId: "sess-main")
        let patchTarget = await MainActor.run { vm.currentModelPatchTarget() }
        await MainActor.run { vm.selectModel("openai/gpt-5.4") }
        await transport.waitForState { $0.patchedModels.count >= 1 }
        #expect(await transport.calls.patchedModels == ["openai/gpt-5.4"])

        await MainActor.run { vm.syncActiveAgentId("beta") }
        await vm.bootstrapTask?.value
        #expect(await MainActor.run { vm.activeAgentId == "beta" && vm.sessionId == "sess-beta" && !vm.isLoading })
        await patchGate.open()
        await vm.waitForPendingSessionSettings(for: patchTarget)
        #expect(await MainActor.run {
            vm.sessions.first(where: { $0.key == "agent:alpha:main" })?.model
        } == "gpt-5.4")

        #expect(await MainActor.run { vm.sessions.contains(where: { $0.key == "main" }) } == false)
        #expect(await MainActor.run { vm.activeAgentId } == "beta")
        #expect(await MainActor.run { vm.modelSelectionID } == OpenClawChatViewModel.defaultModelSelectionID)
        let targets = await transport.calls.patchedModelTargets
        #expect(targets.count == 1)
        #expect(targets.first?.sessionKey == "agent:alpha:main")
        #expect(targets.first?.agentID == nil)
    }

    @Test func `Alpha model patch does not suppress Beta bootstrap session list`() async throws {
        let patchGate = AsyncGate()
        let now = Date().timeIntervalSince1970 * 1000
        let alphaSessions = sessionsResponse(
            sessionEntry(
                key: "agent:alpha:main",
                updatedAt: now,
                model: "gpt-alpha",
                modelProvider: "openai"))
        let betaSessions = sessionsResponse(
            sessionEntry(
                key: "agent:beta:main",
                updatedAt: now + 1,
                model: "gpt-beta",
                modelProvider: "openai"))
        let models = [
            modelChoice(id: "gpt-alpha-next", name: "Alpha Next", provider: "openai"),
            modelChoice(id: "gpt-beta", name: "Beta", provider: "openai"),
        ]
        let (transport, vm) = try await bootstrapped(makeViewModel(
            activeAgentId: "alpha",
            historyResponses: [
                historyPayload(sessionId: "sess-alpha"),
                historyPayload(sessionId: "sess-beta"),
            ],
            sessionsResponses: [alphaSessions, betaSessions],
            modelResponses: [models, models],
            setSessionModelHook: { model in
                if model == "openai/gpt-alpha-next" {
                    await patchGate.wait()
                }
            }), sessionId: "sess-alpha")
        let patchTarget = await MainActor.run { vm.currentModelPatchTarget() }
        await MainActor.run { vm.selectModel("openai/gpt-alpha-next") }
        await transport.waitForState { $0.patchedModels.count >= 1 }
        #expect(await transport.calls.patchedModels == ["openai/gpt-alpha-next"])

        await MainActor.run { vm.syncActiveAgentId("beta") }
        await vm.bootstrapTask?.value
        #expect(await MainActor.run {
            vm.activeAgentId == "beta" &&
                vm.sessionId == "sess-beta" &&
                vm.sessions.first?.key == "agent:beta:main" &&
                vm.modelSelectionID == "openai/gpt-beta"
        })

        await patchGate.open()
        await vm.waitForPendingSessionSettings(for: patchTarget)
        #expect(await MainActor.run {
            vm.sessions.first(where: { $0.key == "agent:alpha:main" })?.model
        } == "gpt-alpha-next")
        #expect(await MainActor.run {
            vm.sessions.first(where: { $0.key == "agent:beta:main" })?.model
        } == "gpt-beta")
        #expect(await MainActor.run { vm.modelSelectionID } == "openai/gpt-beta")
    }

    @Test func `Beta model patch and send do not wait for pending Alpha main patch`() async throws {
        let alphaGate = AsyncGate()
        let now = Date().timeIntervalSince1970 * 1000
        let alphaSessions = sessionsResponse(
            sessionEntry(key: "agent:alpha:main", updatedAt: now, model: nil))
        let betaSessions = sessionsResponse(
            sessionEntry(key: "agent:beta:main", updatedAt: now + 1, model: nil))
        let models = [
            modelChoice(id: "gpt-alpha", name: "Alpha", provider: "openai"),
            modelChoice(id: "gpt-beta", name: "Beta", provider: "openai"),
        ]
        let (transport, vm) = try await bootstrapped(makeViewModel(
            activeAgentId: "alpha",
            historyResponses: [
                historyPayload(sessionId: "sess-alpha"),
                historyPayload(sessionId: "sess-beta"),
            ],
            sessionsResponses: [alphaSessions, betaSessions],
            modelResponses: [models, models],
            modelPatchResults: [
                openAIModelPatchResult("gpt-alpha", thinking: "high"),
                openAIModelPatchResult("gpt-beta", thinking: "medium"),
            ],
            setSessionModelHook: { model in
                if model == "openai/gpt-alpha" {
                    await alphaGate.wait()
                }
            }), sessionId: "sess-alpha")
        let alphaTarget = await vm.currentModelPatchTarget()
        await MainActor.run { vm.selectModel("openai/gpt-alpha") }
        await transport.waitForState { $0.patchedModels.count >= 1 }
        #expect(await transport.calls.patchedModels == ["openai/gpt-alpha"])

        await MainActor.run { vm.syncActiveAgentId("beta") }
        await vm.bootstrapTask?.value
        #expect(await MainActor.run { vm.activeAgentId == "beta" && vm.sessionId == "sess-beta" && !vm.isLoading })
        await MainActor.run { vm.selectModel("openai/gpt-beta") }
        await vm.waitForPendingSessionSettings(in: "main")
        #expect(await MainActor.run {
            vm.modelSelectionID == "openai/gpt-beta" &&
                vm.sessions.first(where: { $0.key == "agent:beta:main" })?.model == "gpt-beta"
        })

        let send = try #require(await sendUserMessage(vm, text: "Beta stays independent"))
        await send.value
        _ = try await waitForLastSentRunId(transport)
        #expect(await transport.calls.sentSessionKeys.last == "main")
        #expect(await transport.calls.sentAgentIDs.last == "beta")

        await alphaGate.open()
        await vm.waitForPendingSessionSettings(for: alphaTarget)
        #expect(await MainActor.run {
            vm.sessions.first(where: { $0.key == "agent:alpha:main" })?.model == "gpt-alpha"
        })
        #expect(await MainActor.run { vm.modelSelectionID } == "openai/gpt-beta")
    }

    @Test func `routing contract change preserves model patch ordering for one canonical session`() async throws {
        let firstPatchGate = AsyncGate()
        let sessionKey = "agent:alpha:thread"
        let sessions = sessionsResponse(
            sessionEntry(key: sessionKey, updatedAt: 1, model: nil))
        let models = [
            modelChoice(id: "model-a", name: "Model A", provider: "openai"),
            modelChoice(id: "model-b", name: "Model B", provider: "openai"),
        ]
        let (transport, vm) = try await bootstrapped(makeViewModel(
            sessionKey: sessionKey,
            activeAgentId: "alpha",
            historyResponses: [historyPayload(sessionKey: sessionKey, sessionId: "sess-thread")],
            sessionRoutingContract: "per-sender|main|alpha",
            sessionsResponses: [sessions],
            modelResponses: [models],
            setSessionModelHook: { model in
                if model == "openai/model-a" {
                    await firstPatchGate.wait()
                }
            }), sessionId: "sess-thread")
        await MainActor.run { vm.selectModel("openai/model-a") }
        await transport.waitForState { $0.patchedModels.count >= 1 }
        #expect(await transport.calls.patchedModels == ["openai/model-a"])

        await MainActor.run {
            vm.syncSessionRoutingContract("per-sender|work|alpha")
            vm.selectModel("openai/model-b")
        }
        try await Task.sleep(for: .milliseconds(50))
        #expect(await transport.calls.patchedModels == ["openai/model-a"])

        await firstPatchGate.open()
        await vm.waitForPendingSessionSettings(in: sessionKey)
        #expect(await transport.calls.patchedModels == ["openai/model-a", "openai/model-b"])
        #expect(await MainActor.run { vm.modelSelectionID } == "openai/model-b")
    }

    @Test func `contract-sensitive route change keeps replacement model patch independent`() async throws {
        let firstPatchGate = AsyncGate()
        let sessionKey = "agent:alpha:work"
        let sessions = sessionsResponse(
            sessionEntry(key: sessionKey, updatedAt: 1, model: nil))
        let models = [
            modelChoice(id: "model-a", name: "Model A", provider: "openai"),
            modelChoice(id: "model-b", name: "Model B", provider: "openai"),
        ]
        let oldContract = "global|work|alpha"
        let newContract = "per-sender|work|alpha"
        let (transport, vm) = try await bootstrapped(makeViewModel(
            sessionKey: sessionKey,
            activeAgentId: "alpha",
            historyResponses: [
                historyPayload(sessionKey: sessionKey, sessionId: "sess-old"),
                historyPayload(sessionKey: sessionKey, sessionId: "sess-new"),
            ],
            sessionRoutingContract: oldContract,
            sessionsResponses: [sessions, sessions],
            modelResponses: [models, models],
            setSessionModelHook: { model in
                if model == "openai/model-a" {
                    await firstPatchGate.wait()
                }
            }), sessionId: "sess-old")
        await MainActor.run { vm.selectModel("openai/model-a") }
        await transport.waitForState { $0.patchedModels.count >= 1 }
        #expect(await transport.calls.patchedModels == ["openai/model-a"])

        await MainActor.run { vm.syncSessionRoutingContract(newContract) }
        await vm.bootstrapTask?.value
        #expect(await MainActor.run { vm.sessionId == "sess-new" && !vm.isLoading })
        await MainActor.run { vm.selectModel("openai/model-b") }
        await vm.waitForPendingSessionSettings(in: sessionKey)
        #expect(await transport.calls.patchedModels == ["openai/model-a", "openai/model-b"])
        #expect(await MainActor.run { vm.modelSelectionID } == "openai/model-b")

        await firstPatchGate.open()
        await vm.waitForPendingSessionSettings(
            in: sessionKey,
            canonicalSessionKey: sessionKey,
            agentID: nil,
            sessionRoutingContract: oldContract)
        #expect(await MainActor.run { vm.modelSelectionID } == "openai/model-b")
    }

    @Test func `late model completion does not replay current session selection into previous session`() async throws {
        let firstPatchGate = AsyncGate()
        let mainBootstrapListGate = AsyncGate()
        let listCount = AsyncCounter()
        let now = Date().timeIntervalSince1970 * 1000
        let initialSessions = sessionsResponse(
            [
                sessionEntry(key: "main", updatedAt: now, model: nil),
                sessionEntry(key: "other", updatedAt: now - 1000, model: nil),
            ],
            ts: now)
        let sessionsAfterOtherSelection = sessionsResponse(
            [
                sessionEntry(updatedAt: now, model: "gpt-5.4", modelProvider: "openai"),
                sessionEntry(key: "other", updatedAt: now - 1000, model: "openai/gpt-5.4-pro"),
            ],
            ts: now)
        let models = [
            modelChoice(id: "gpt-5.4", name: "GPT-5.4", provider: "openai"),
            modelChoice(id: "gpt-5.4-pro", name: "GPT-5.4 Pro", provider: "openai"),
        ]

        let (transport, vm) = try await bootstrapped(makeViewModel(
            historyResponses: [
                historyPayload(),
                historyPayload(sessionKey: "other", sessionId: "sess-other"),
                historyPayload(),
            ],
            sessionsResponses: [initialSessions, initialSessions, sessionsAfterOtherSelection],
            modelResponses: [models, models, models],
            setSessionModelHook: { model in
                if model == "openai/gpt-5.4" {
                    await firstPatchGate.wait()
                }
            },
            listSessionsHook: { _ in
                if await listCount.increment() == 3 {
                    await mainBootstrapListGate.wait()
                }
                return nil
            }), sessionId: "sess-main")

        await MainActor.run { vm.selectModel("openai/gpt-5.4") }
        await transport.waitForState { $0.patchedModels.count >= 1 }
        #expect(await transport.calls.patchedModels == ["openai/gpt-5.4"])
        await MainActor.run { vm.switchSession(to: "other") }
        await vm.bootstrapTask?.value
        #expect(await MainActor.run { vm.sessionKey == "other" && vm.sessionId == "sess-other" && !vm.isLoading })

        await MainActor.run { vm.selectModel("openai/gpt-5.4-pro") }
        await vm.waitForPendingSessionSettings(in: "other")
        #expect(await transport.calls.patchedModels == ["openai/gpt-5.4", "openai/gpt-5.4-pro"])
        await MainActor.run { vm.switchSession(to: "main") }
        await waitForObservedState { vm.sessionKey == "main" && vm.sessionId == "sess-main" }

        // Bootstrap waits for the pending patch before loading its catalog.
        // Refresh it independently so the nil reply still resolves through model choices.
        await vm.fetchModels()
        #expect(await MainActor.run { vm.modelChoices } == models)
        await firstPatchGate.open()
        await vm.waitForPendingSessionSettings(in: "main")
        #expect(await MainActor.run { vm.sessions.first(where: { $0.key == "main" })?.model } == "gpt-5.4")
        #expect(await MainActor.run { vm.sessions.first(where: { $0.key == "main" })?.modelProvider } == "openai")
        await mainBootstrapListGate.open()
        await vm.bootstrapTask?.value
        #expect(await MainActor.run { !vm.isLoading })
        transport.emit(.sessionsChanged(.init(sessionKey: "main", reason: "patch")))
        await waitForObservedState {
            vm.sessions.first(where: { $0.key == "other" })?.model == "openai/gpt-5.4-pro"
        }

        #expect(await MainActor.run { vm.modelSelectionID } == "openai/gpt-5.4")
        #expect(await MainActor.run { vm.sessions.first(where: { $0.key == "main" })?.model } == "gpt-5.4")
        #expect(await MainActor.run { vm.sessions.first(where: { $0.key == "main" })?.modelProvider } == "openai")
        #expect(await MainActor.run { vm.sessions.first(where: { $0.key == "other" })?.model } == "openai/gpt-5.4-pro")
        #expect(await MainActor.run { vm.sessions.first(where: { $0.key == "other" })?.modelProvider } == nil)
        #expect(await transport.calls.patchedModels == ["openai/gpt-5.4", "openai/gpt-5.4-pro"])
    }

    @Test func `explicit thinking level wins over history and persists changes`() async throws {
        let history = historyPayloadWithoutRunState()
        let callbackState = await MainActor.run { CallbackBox() }

        let (transport, vm) = try await bootstrapped(makeViewModel(
            historyResponses: [history],
            initialThinkingLevel: "high",
            onThinkingLevelChanged: { level in
                callbackState.values.append(level)
            }), sessionId: "sess-main")
        #expect(await MainActor.run { vm.thinkingLevel } == "high")

        await MainActor.run { vm.selectThinkingLevel("medium") }

        await vm.waitForPendingSessionSettings(in: "main")
        #expect(await transport.calls.patchedThinkingLevels == ["medium"])

        #expect(await MainActor.run { vm.thinkingLevel } == "medium")
        #expect(await MainActor.run { callbackState.values } == ["medium"])
    }

    @Test @MainActor func `Ultra is canonical while ultrathink remains a high alias`() {
        #expect(OpenClawChatViewModel.normalizedThinkingLevel("ultra") == "ultra")
        #expect(OpenClawChatViewModel.normalizedThinkingLevel("ULTRA") == "ultra")
        #expect(OpenClawChatViewModel.normalizedThinkingLevel("ultrathink") == "high")
        #expect(
            OpenClawChatViewModel.normalizedThinkingLevel(
                "ultra",
                options: [thinkingOption("off"), thinkingOption("high"), thinkingOption("max")],
                fallback: "max") == "max")
        #expect(
            OpenClawChatViewModel.normalizedThinkingLevel(
                "ultra",
                options: [thinkingOption("off"), thinkingOption("max"), thinkingOption("ultra")],
                fallback: "max") == "ultra")
        #expect(
            OpenClawChatViewModel.normalizedThinkingLevel(
                "ultra",
                options: [thinkingOption("off"), thinkingOption("low"), thinkingOption("medium")]) == "medium")
        for level in ["adaptive", "persistent"] {
            #expect(
                OpenClawChatViewModel.normalizedThinkingLevel(
                    level,
                    options: [thinkingOption("low"), thinkingOption("medium"), thinkingOption("high")],
                    defaultLevel: "high") == "high")
        }
    }

    @Test func `decodes authoritative model patch thinking state`() throws {
        let data = Data(
            #"{"entry":{"thinkingLevel":"max"},"resolved":{"modelProvider":"openai","model":"gpt-5.6-luna","thinkingLevel":"max","thinkingLevels":[{"id":"off","label":"off"},{"id":"max","label":"max"}],"effectiveFastMode":false}}"#
                .utf8)

        let result = try JSONDecoder().decode(OpenClawChatModelPatchResult.self, from: data)

        #expect(result.modelProvider == "openai")
        #expect(result.model == "gpt-5.6-luna")
        #expect(result.thinkingLevel == "max")
        #expect(result.thinkingLevels?.map(\.id) == ["off", "max"])
        #expect(result.effectiveFastMode == .off)
    }

    @Test func `model patch decoder falls back to entry when resolved is absent`() throws {
        let data = Data(
            #"{"key":"agent:main:main","entry":{"providerOverride":"openai","modelOverride":"gpt-5.6-luna","thinkingLevel":"high"}}"#
                .utf8)

        let result = try JSONDecoder().decode(OpenClawChatModelPatchResult.self, from: data)

        #expect(result.key == "agent:main:main")
        #expect(result.modelProvider == "openai")
        #expect(result.model == "gpt-5.6-luna")
        #expect(result.thinkingLevel == "high")
        #expect(result.thinkingLevels == nil)
    }

    @Test func `model patch decoder uses entry thinking when resolved omits it`() throws {
        let data = Data(
            #"{"entry":{"thinkingLevel":"high"},"resolved":{"modelProvider":"openai","model":"gpt-5.6-luna"}}"#.utf8)

        let result = try JSONDecoder().decode(OpenClawChatModelPatchResult.self, from: data)

        #expect(result.modelProvider == "openai")
        #expect(result.model == "gpt-5.6-luna")
        #expect(result.thinkingLevel == "high")
        #expect(result.thinkingLevels == nil)
    }

    @Test func `Sol Ultra round trip through Luna Max survives stale session list`() async throws {
        let staleListGate = AsyncGate()
        let gateNextList = AsyncCounter()
        let solLevels = ["off", "low", "medium", "high", "max", "ultra"].map {
            thinkingOption($0)
        }
        let lunaLevels = ["off", "low", "medium", "high", "max"].map { thinkingOption($0) }
        let initialSessions = sessionsResponse(
            sessionEntry(
                model: "gpt-5.6-sol",
                modelProvider: "openai",
                thinkingLevel: "ultra",
                thinkingLevels: solLevels))
        let models = [
            modelChoice(id: "gpt-5.6-sol", name: "GPT-5.6 Sol", provider: "openai", reasoning: true),
            modelChoice(id: "gpt-5.6-luna", name: "GPT-5.6 Luna", provider: "openai", reasoning: true),
            modelChoice(id: "gpt-5.6-terra", name: "GPT-5.6 Terra", provider: "openai", reasoning: true),
        ]
        let (transport, vm) = try await bootstrapped(makeViewModel(
            sessionsResponses: [initialSessions],
            modelResponses: [models],
            modelPatchResults: [
                openAIModelPatchResult("gpt-5.6-luna", thinking: "max", levels: lunaLevels),
                openAIModelPatchResult("gpt-5.6-terra", thinking: "max", levels: solLevels),
            ],
            listSessionsHook: { _ in
                guard await gateNextList.current() > 0 else { return nil }
                await staleListGate.wait()
                return initialSessions
            },
            initialThinkingLevel: "ultra"), sessionId: "sess-main")
        #expect(await MainActor.run {
            vm.modelSelectionID == "openai/gpt-5.6-sol" &&
                vm.thinkingLevel == "ultra" &&
                vm.thinkingLevelOptions.map(\.id) == solLevels.map(\.id)
        })

        let baselineListCount = await transport.calls.listSessionsQueries.count
        _ = await gateNextList.increment()
        let staleFetch = Task { await vm.fetchSessions(limit: 200) }
        await transport.waitForState { $0.listSessionsQueries.count > baselineListCount }
        #expect(await transport.calls.listSessionsQueries.count > baselineListCount)

        await MainActor.run { vm.selectModel("openai/gpt-5.6-luna") }
        await vm.waitForPendingSessionSettings(in: "main")
        #expect(await transport.calls.patchedModels == ["openai/gpt-5.6-luna"])
        await staleListGate.open()
        await staleFetch.value

        #expect(await MainActor.run { vm.modelSelectionID } == "openai/gpt-5.6-luna")
        #expect(await MainActor.run { vm.thinkingLevel } == "max")
        #expect(await MainActor.run { vm.thinkingLevelOptions.map(\.id) } == lunaLevels.map(\.id))
        _ = try await sendMessageAndEmitFinal(transport: transport, vm: vm, text: "use Luna Max")
        #expect(await transport.calls.sentThinkingLevels == ["max"])
        await waitForObservedState { vm.pendingRunCount == 0 }

        await MainActor.run { vm.selectModel("openai/gpt-5.6-terra") }
        await vm.waitForPendingSessionSettings(in: "main")
        #expect(await transport.calls.patchedModels == ["openai/gpt-5.6-luna", "openai/gpt-5.6-terra"])
        #expect(await MainActor.run { vm.modelSelectionID } == "openai/gpt-5.6-terra")
        #expect(await MainActor.run { vm.thinkingLevel } == "ultra")
        #expect(await MainActor.run { vm.thinkingLevelOptions.map(\.id) } == solLevels.map(\.id))
        _ = try await sendMessageAndEmitFinal(transport: transport, vm: vm, text: "restore Terra Ultra")
        #expect(await transport.calls.sentThinkingLevels == ["max", "ultra"])
    }

    @Test func `legacy model patch without thinking metadata advertises and sends High`() async throws {
        let levels = ["off", "high", "max", "ultra"].map { thinkingOption($0) }
        let sessions = sessionsResponse(
            sessionEntry(
                model: "gpt-5.6-sol",
                modelProvider: "openai",
                thinkingLevel: "ultra",
                thinkingLevels: levels))
        let models = [
            modelChoice(id: "gpt-5.6-sol", name: "Sol", provider: "openai", reasoning: true),
            modelChoice(id: "legacy-reasoning", name: "Legacy", provider: "openai", reasoning: true),
        ]
        let (transport, vm) = try await bootstrapped(makeViewModel(
            sessionsResponses: [sessions],
            modelResponses: [models],
            modelPatchResults: [
                openAIModelPatchResult("legacy-reasoning", thinking: nil),
            ],
            initialThinkingLevel: "ultra"), sessionId: "sess-main")
        await MainActor.run { vm.selectModel("openai/legacy-reasoning") }
        await vm.waitForPendingSessionSettings(in: "main")

        #expect(await MainActor.run { vm.thinkingLevel } == "high")
        #expect(await MainActor.run { vm.thinkingLevelOptions.map(\.id).contains("ultra") } == false)
        _ = try await sendMessageAndEmitFinal(transport: transport, vm: vm, text: "legacy Ultra")
        #expect(await transport.calls.sentThinkingLevels == ["high"])
    }

    @Test func `sessions changed model refresh ignores an older list response`() async throws {
        let staleListGate = AsyncGate()
        let listCallCount = AsyncCounter()
        let solLevels = ["off", "high", "max", "ultra"].map { thinkingOption($0) }
        let lunaLevels = ["off", "high", "max"].map { thinkingOption($0) }
        let solSessions = sessionsResponse(
            sessionEntry(
                model: "gpt-5.6-sol",
                modelProvider: "openai",
                thinkingLevel: "ultra",
                thinkingLevels: solLevels))
        let lunaSessions = sessionsResponse(
            sessionEntry(
                updatedAt: 2,
                model: "gpt-5.6-luna",
                modelProvider: "openai",
                thinkingLevel: "max",
                thinkingLevels: lunaLevels))
        let models = [
            modelChoice(id: "gpt-5.6-sol", name: "GPT-5.6 Sol", provider: "openai", reasoning: true),
            modelChoice(id: "gpt-5.6-luna", name: "GPT-5.6 Luna", provider: "openai", reasoning: true),
        ]
        let (transport, vm) = try await bootstrapped(makeViewModel(
            sessionsResponses: [solSessions],
            modelResponses: [models],
            listSessionsHook: { _ in
                let call = await listCallCount.increment()
                if call == 1 {
                    return nil
                }
                if call == 2 {
                    await staleListGate.wait()
                    return solSessions
                }
                return lunaSessions
            },
            initialThinkingLevel: "ultra"), sessionId: "sess-main")
        transport.emit(.sessionsChanged(.init(sessionKey: "main", reason: "command-metadata")))
        await listCallCount.wait { $0 >= 2 }
        transport.emit(.sessionsChanged(.init(sessionKey: "main", reason: "command-metadata")))
        await waitForObservedState {
            vm.modelSelectionID == "openai/gpt-5.6-luna" &&
                vm.thinkingLevel == "max" &&
                vm.thinkingLevelOptions.map(\.id) == lunaLevels.map(\.id)
        }

        await staleListGate.open()
        try await Task.sleep(for: .milliseconds(50))
        #expect(await MainActor.run { vm.modelSelectionID } == "openai/gpt-5.6-luna")
        #expect(await MainActor.run { vm.thinkingLevel } == "max")
    }

    @Test func `server provided thinking levels outside menu are preserved for send`() async throws {
        let history = historyPayloadWithoutRunState(thinkingLevel: "xhigh")

        let (transport, vm) = try await bootstrapped(makeViewModel(historyResponses: [history]), sessionId: "sess-main")
        #expect(await MainActor.run { vm.thinkingLevel } == "xhigh")

        let send = await sendUserMessage(vm, text: "hello")
        await send?.value
        #expect(await transport.calls.sentThinkingLevels == ["xhigh"])
    }

    @Test func `decodes gateway thinking metadata from session list`() throws {
        let json = """
        {
          "defaults": {
            "modelProvider": "anthropic",
            "model": "claude-opus-4-7",
            "thinkingLevels": [
              { "id": "off", "label": "off" },
              { "id": "adaptive", "label": "adaptive" },
              { "id": "max", "label": "maximum" }
            ],
            "thinkingOptions": ["off", "adaptive", "maximum"],
            "thinkingDefault": "adaptive"
          },
          "sessions": [
            {
              "key": "main",
              "modelProvider": "openrouter",
              "model": "deepseek/deepseek-v4",
              "totalTokens": 25000,
              "totalTokensFresh": false,
              "contextTokens": 100000,
              "thinkingLevel": "max",
              "thinkingLevels": [
                { "id": "off", "label": "off" },
                { "id": "xhigh", "label": "xhigh" },
                { "id": "max", "label": "max" }
              ],
              "thinkingOptions": ["off", "xhigh", "max"],
              "thinkingDefault": "max"
            }
          ]
        }
        """

        let decoded = try JSONDecoder().decode(
            OpenClawChatSessionsListResponse.self,
            from: Data(json.utf8))

        #expect(decoded.defaults?.modelProvider == "anthropic")
        #expect(decoded.defaults?.thinkingLevels?.map(\.id) == ["off", "adaptive", "max"])
        #expect(decoded.defaults?.thinkingLevels?.last?.label == "maximum")
        #expect(decoded.defaults?.thinkingDefault == "adaptive")
        #expect(decoded.sessions.first?.thinkingLevels?.map(\.id) == ["off", "xhigh", "max"])
        #expect(decoded.sessions.first?.thinkingDefault == "max")
        #expect(decoded.sessions.first?.totalTokensFresh == false)
    }

    @Test func `session thinking levels drive picker options`() async throws {
        let history = historyPayloadWithoutRunState(thinkingLevel: "adaptive")
        let sessions = sessionsResponse(
            sessionEntry(
                sessionId: "sess-main",
                model: "claude-opus-4-7",
                modelProvider: "anthropic",
                thinkingLevel: "adaptive",
                thinkingLevels: [
                    thinkingOption("off"),
                    thinkingOption("adaptive"),
                    thinkingOption("max", label: "maximum"),
                ],
                thinkingOptions: ["off", "adaptive", "maximum"],
                thinkingDefault: "adaptive"),
            defaults: OpenClawChatSessionsDefaults(
                modelProvider: "openai",
                model: "gpt-5.5",
                contextTokens: nil,
                thinkingLevels: [
                    thinkingOption("off"),
                    thinkingOption("low"),
                    thinkingOption("xhigh"),
                    thinkingOption("max", label: "maximum"),
                ],
                thinkingOptions: ["off", "low", "xhigh", "maximum"],
                thinkingDefault: "xhigh"))

        let (_, vm) = try await bootstrapped(makeViewModel(
            historyResponses: [history],
            sessionsResponses: [sessions]), sessionId: "sess-main")

        #expect(await MainActor.run { vm.thinkingLevel } == "adaptive")
        #expect(await MainActor.run { vm.thinkingLevelOptions.map(\.id) } == ["off", "adaptive", "max"])
        #expect(await MainActor.run { vm.thinkingLevelOptions.map(\.label) } == ["off", "adaptive", "maximum"])
    }

    @Test func `thinking picker uses only published choices`() async throws {
        let history = historyPayload()
        let offOnlySessions = sessionsResponse(
            sessionEntry(
                model: "reasoning-model",
                modelProvider: "openai",
                thinkingLevel: "medium",
                thinkingLevels: [thinkingOption("off")]))
        let reasoningValues: [Bool?] = [true, nil]
        for reasoning in reasoningValues {
            let models = [
                modelChoice(
                    id: "reasoning-model",
                    name: "Reasoning Model",
                    provider: "openai",
                    reasoning: reasoning),
            ]
            let (_, vm) = try await bootstrapped(makeViewModel(
                historyResponses: [history],
                sessionsResponses: [offOnlySessions],
                modelResponses: [models],
                initialThinkingLevel: "medium"), sessionId: "sess-main")
            #expect(await MainActor.run { vm.thinkingLevelOptions.map(\.id) } == ["off"])

            #expect(await MainActor.run { !vm.showsThinkingPicker })
        }

        let multiLevelSessions = sessionsResponse(
            sessionEntry(
                model: nil,
                thinkingLevels: [thinkingOption("off"), thinkingOption("high")]))
        let (_, multiLevelVM) = await makeViewModel(
            historyResponses: [history],
            sessionsResponses: [multiLevelSessions])

        try await loadAndWaitBootstrap(vm: multiLevelVM, sessionId: "sess-main")
        #expect(await MainActor.run { multiLevelVM.thinkingLevelOptions.map(\.id) } == ["off", "high"])

        #expect(await MainActor.run { multiLevelVM.showsThinkingPicker })

        let (_, legacyVM) = await makeViewModel(historyResponses: [history])
        try await loadAndWaitBootstrap(vm: legacyVM, sessionId: "sess-main")

        #expect(await MainActor.run { !legacyVM.showsThinkingPicker })
        #expect(await MainActor.run { legacyVM.thinkingLevelOptions.isEmpty })
    }

    @Test func `gated thinking picker sends off without changing stored level`() async throws {
        let history = historyPayload()
        let sessions = sessionsResponse(
            sessionEntry(
                model: "plain-model",
                modelProvider: "openai",
                thinkingLevels: [thinkingOption("off"), thinkingOption("medium")]))
        let models = [
            modelChoice(id: "plain-model", name: "Plain Model", provider: "openai", reasoning: false),
        ]
        let (transport, vm) = try await bootstrapped(makeViewModel(
            historyResponses: [history],
            sessionsResponses: [sessions],
            modelResponses: [models],
            initialThinkingLevel: "medium"), sessionId: "sess-main")
        #expect(await MainActor.run { !vm.showsThinkingPicker })

        let send = await sendUserMessage(vm, text: "hello")
        await send?.value
        #expect(await transport.calls.sentThinkingLevels == ["off"])

        #expect(await MainActor.run { vm.thinkingLevel } == "medium")
    }

    @Test func `reasoning opt-out does not force off when the gateway offers no off level`() async throws {
        let history = historyPayload()
        let levels = ["low", "medium", "high", "xhigh", "max", "ultra"].map { thinkingOption($0) }
        let sessions = sessionsResponse(
            sessionEntry(
                model: "claude-opus-5-5",
                modelProvider: "anthropic",
                thinkingLevels: levels,
                thinkingDefault: "medium"))
        let models = [
            modelChoice(id: "claude-opus-5-5", name: "Claude Opus 5.5", reasoning: false, thinkingLevels: levels),
        ]
        let (transport, vm) = try await bootstrapped(makeViewModel(
            historyResponses: [history],
            sessionsResponses: [sessions],
            modelResponses: [models]), sessionId: "sess-main")
        #expect(await MainActor.run { vm.showsThinkingPicker })
        #expect(await MainActor.run { vm.thinkingLevel } == "medium")

        let send = await sendUserMessage(vm, text: "hello")
        await send?.value
        #expect(await transport.calls.sentThinkingLevels == ["medium"])
    }

    @Test func `ungated thinking picker sends stored level`() async throws {
        let history = historyPayload()
        let sessions = sessionsResponse(
            sessionEntry(
                model: "reasoning-model",
                modelProvider: "openai",
                thinkingLevels: [thinkingOption("off"), thinkingOption("medium")]))
        let models = [
            modelChoice(
                id: "reasoning-model",
                name: "Reasoning Model",
                provider: "openai",
                reasoning: true),
        ]
        let (transport, vm) = try await bootstrapped(makeViewModel(
            historyResponses: [history],
            sessionsResponses: [sessions],
            modelResponses: [models],
            initialThinkingLevel: "medium"), sessionId: "sess-main")
        #expect(await MainActor.run { vm.showsThinkingPicker })

        let send = await sendUserMessage(vm, text: "hello")
        await send?.value
        #expect(await transport.calls.sentThinkingLevels == ["medium"])
    }

    @Test func `switching back to reasoning model restores stored thinking level for send`() async throws {
        let history = historyPayload()
        let sessions = sessionsResponse(
            sessionEntry(
                model: "reasoning-model",
                modelProvider: "openai",
                thinkingLevels: [thinkingOption("off"), thinkingOption("medium")]))
        let models = [
            modelChoice(
                id: "reasoning-model",
                name: "Reasoning Model",
                provider: "openai",
                reasoning: true,
                thinkingLevels: [thinkingOption("off"), thinkingOption("medium")]),
            modelChoice(id: "plain-model", name: "Plain Model", provider: "openai", reasoning: false),
        ]
        let (transport, vm) = try await bootstrapped(makeViewModel(
            historyResponses: [history],
            sessionsResponses: [sessions],
            modelResponses: [models],
            initialThinkingLevel: "medium"), sessionId: "sess-main")
        await MainActor.run { vm.selectModel("openai/plain-model") }
        await vm.waitForPendingSessionSettings(in: "main")
        #expect(await MainActor.run { vm.sessions.first?.model == "plain-model" && !vm.showsThinkingPicker })

        let plainSend = await sendUserMessage(vm, text: "plain send")
        await plainSend?.value
        #expect(await transport.calls.sentThinkingLevels == ["off"])
        #expect(await MainActor.run { !vm.isSending && vm.pendingRunCount == 0 })

        await MainActor.run { vm.selectModel("openai/reasoning-model") }
        await vm.waitForPendingSessionSettings(in: "main")
        #expect(await MainActor.run { vm.sessions.first?.model == "reasoning-model" && vm.showsThinkingPicker })
        let reasoningSend = await sendUserMessage(vm, text: "reasoning send")
        await reasoningSend?.value
        #expect(await transport.calls.sentThinkingLevels == ["off", "medium"])

        #expect(await MainActor.run { vm.thinkingLevel } == "medium")
    }

    @Test func `send reapplies thinking gate after model patch rollback`() async throws {
        let modelPatchGate = AsyncGate()
        let history = historyPayload()
        let sessions = sessionsResponse(
            sessionEntry(
                model: "plain-model",
                modelProvider: "openai",
                thinkingLevels: [thinkingOption("off"), thinkingOption("medium")]))
        let models = [
            modelChoice(id: "plain-model", name: "Plain Model", provider: "openai", reasoning: false),
            modelChoice(
                id: "reasoning-model",
                name: "Reasoning Model",
                provider: "openai",
                reasoning: true),
        ]
        let (transport, vm) = try await bootstrapped(makeViewModel(
            historyResponses: [history],
            sessionsResponses: [sessions],
            modelResponses: [models],
            setSessionModelHook: { model in
                if model == "openai/reasoning-model" {
                    await modelPatchGate.wait()
                    throw NSError(domain: "test", code: 1)
                }
            },
            initialThinkingLevel: "medium"), sessionId: "sess-main")
        #expect(await MainActor.run { !vm.isLoading })
        #expect(await MainActor.run { vm.modelSelectionID == "openai/plain-model" })
        #expect(await MainActor.run { !vm.showsThinkingPicker })
        await MainActor.run { vm.selectModel("openai/reasoning-model") }
        await transport.waitForState { $0.patchedModels.count == 1 }
        #expect(await MainActor.run { vm.showsThinkingPicker })
        #expect(await transport.calls.patchedModels == ["openai/reasoning-model"])

        let send = await sendUserMessage(vm, text: "send after rollback")
        await waitForObservedState { vm.isSending }
        #expect(await transport.calls.sentThinkingLevels.isEmpty)
        await modelPatchGate.open()
        await send?.value
        #expect(await transport.calls.patchedModels == ["openai/reasoning-model", "openai/reasoning-model"])
        #expect(await MainActor.run { vm.modelSelectionID == "openai/plain-model" && !vm.showsThinkingPicker })
        #expect(await transport.calls.sentThinkingLevels == ["off"])

        #expect(await MainActor.run { vm.thinkingLevel } == "medium")
    }

    @Test func `non-reasoning model selection hides picker before session refresh`() async throws {
        let modelPatchGate = SessionSubscribeGate()
        let history = historyPayload()
        let sessions = sessionsResponse(
            sessionEntry(
                model: "reasoning-model",
                modelProvider: "openai",
                thinkingLevels: [thinkingOption("off"), thinkingOption("high")]))
        let models = [
            modelChoice(
                id: "reasoning-model",
                name: "Reasoning Model",
                provider: "openai",
                reasoning: true),
            modelChoice(
                id: "plain-model",
                name: "Plain Model",
                provider: "openai",
                reasoning: false),
        ]
        let (_, vm) = try await bootstrapped(makeViewModel(
            historyResponses: [history],
            sessionsResponses: [sessions],
            modelResponses: [models],
            setSessionModelHook: { model in
                if model == "openai/plain-model" {
                    await modelPatchGate.wait()
                }
            }), sessionId: "sess-main")
        #expect(await MainActor.run { vm.modelSelectionID == "openai/reasoning-model" && vm.showsThinkingPicker })

        await MainActor.run { vm.selectModel("openai/plain-model") }
        await modelPatchGate.waitUntilBlocked()
        #expect(await MainActor.run {
            vm.modelSelectionID == "openai/plain-model" &&
                !vm.showsThinkingPicker &&
                vm.sessions.first?.model == "reasoning-model"
        })
        await modelPatchGate.release()
    }

    @Test func `reselecting the same model preserves thinking metadata`() async throws {
        let modelPatchGate = SessionSubscribeGate()
        let history = historyPayload()
        let sessions = sessionsResponse(
            sessionEntry(
                model: " model-x ",
                modelProvider: " openai ",
                thinkingLevels: [thinkingOption("off")],
                thinkingOptions: ["off"],
                thinkingDefault: "off"))
        let models = [
            modelChoice(id: "model-x", name: "Model X", provider: "openai", reasoning: true),
            modelChoice(id: "model-y", name: "Model Y", provider: "openai", reasoning: true),
        ]
        let (transport, vm) = try await bootstrapped(makeViewModel(
            historyResponses: [history],
            sessionsResponses: [sessions],
            modelResponses: [models],
            setSessionModelHook: { model in
                if model == "openai/model-y" {
                    await modelPatchGate.wait()
                }
            }), sessionId: "sess-main")
        #expect(await MainActor.run { !vm.showsThinkingPicker })

        await MainActor.run { vm.selectModel("openai/model-y") }
        await modelPatchGate.waitUntilBlocked()
        #expect(await transport.calls.patchedModels == ["openai/model-y"])
        await MainActor.run { vm.selectModel("openai/model-x") }
        #expect(await transport.calls.patchedModels == ["openai/model-y"])
        await modelPatchGate.release()
        await vm.waitForPendingSessionSettings(in: "main")
        #expect(await transport.calls.patchedModels == ["openai/model-y", "openai/model-x"])

        #expect(await MainActor.run { vm.sessions.first?.thinkingLevels?.map(\.id) } == ["off"])
        #expect(await MainActor.run { vm.sessions.first?.thinkingOptions } == ["off"])
        #expect(await MainActor.run { vm.sessions.first?.thinkingDefault } == "off")
        #expect(await MainActor.run { !vm.showsThinkingPicker })
    }

    @Test func `switching models drops stale thinking metadata`() async throws {
        let history = historyPayload()
        let sessions = sessionsResponse(
            sessionEntry(
                model: "model-x",
                modelProvider: "openai",
                thinkingLevels: [thinkingOption("off")],
                thinkingOptions: ["off"],
                thinkingDefault: "off",
                totalTokens: 100,
                totalTokensFresh: true,
                contextTokens: 1000))
        let models = [
            modelChoice(id: "model-x", name: "Model X", provider: "openai", reasoning: true),
            modelChoice(id: "model-y", name: "Model Y", provider: "openai", reasoning: true),
        ]
        let (transport, vm) = try await bootstrapped(makeViewModel(
            historyResponses: [history],
            sessionsResponses: [sessions],
            modelResponses: [models]), sessionId: "sess-main")
        #expect(await MainActor.run { !vm.showsThinkingPicker })
        #expect(await MainActor.run { vm.contextUsageFraction } == 0.1)

        await MainActor.run { vm.selectModel("openai/model-y") }
        await vm.waitForPendingSessionSettings(in: "main")
        #expect(await MainActor.run { vm.sessions.first?.model == "model-y" && !vm.showsThinkingPicker })

        #expect(await transport.calls.patchedModels == ["openai/model-y"])
        #expect(await MainActor.run { vm.thinkingLevelOptions.isEmpty })
        #expect(await MainActor.run { vm.sessions.first?.thinkingLevels == nil })
        #expect(await MainActor.run { vm.sessions.first?.thinkingOptions == nil })
        #expect(await MainActor.run { vm.sessions.first?.thinkingDefault == nil })
        #expect(await MainActor.run { vm.sessions.first?.thinkingLevel == nil })
        #expect(await MainActor.run { vm.sessions.first?.contextTokens == nil })
        #expect(await MainActor.run { vm.contextUsageFraction == nil })
    }

    @Test func `default model selection resolves published thinking choices`() async throws {
        let history = historyPayload()
        let models = [
            modelChoice(id: "plain-model", name: "Plain Model", provider: "openai", reasoning: false),
            modelChoice(
                id: "reasoning-model", name: "Reasoning Model", provider: "openai", reasoning: true,
                thinkingLevels: [thinkingOption("off"), thinkingOption("high")]),
        ]
        let (_, vm) = try await bootstrapped(makeViewModel(
            historyResponses: [history],
            modelResponses: [models]), sessionId: "sess-main")
        #expect(await MainActor.run {
            vm.modelChoices.count == 2 &&
                vm.modelSelectionID == OpenClawChatViewModel.defaultModelSelectionID
        })

        await MainActor.run {
            vm.sessions = [
                sessionEntry(
                    model: "plain-model",
                    modelProvider: "openai"),
            ]
            vm.syncThinkingLevelOptions()
        }
        #expect(await MainActor.run { !vm.showsThinkingPicker })

        await MainActor.run {
            vm.sessions = [
                sessionEntry(
                    model: "reasoning-model",
                    modelProvider: "openai"),
            ]
            vm.syncThinkingLevelOptions()
        }
        #expect(await MainActor.run { vm.showsThinkingPicker })
    }

    @Test func `published thinking options retain the saved level separately`() async throws {
        let history = historyPayloadWithoutRunState(thinkingLevel: "xhigh")
        let sessions = sessionsResponse(sessionEntry(
            sessionId: "sess-main",
            model: "deepseek/deepseek-v4",
            modelProvider: "openrouter",
            thinkingLevel: "xhigh",
            thinkingOptions: ["off", "max"],
            thinkingDefault: "max"))

        let (_, vm) = try await bootstrapped(makeViewModel(
            historyResponses: [history],
            sessionsResponses: [sessions]), sessionId: "sess-main")

        #expect(await MainActor.run { vm.sessions.first?.thinkingLevel } == "xhigh")
        #expect(await MainActor.run { vm.thinkingLevelOptions.map(\.id) } == ["off", "max"])
        #expect(await MainActor.run { vm.thinkingLevel } == "max")
        #expect(await MainActor.run { vm.thinkingLevelOptions.map(\.label) } == ["off", "max"])
    }

    @Test func `session thinking profile wins over matching defaults`() async throws {
        let history = historyPayloadWithoutRunState(thinkingLevel: "adaptive")
        let sessions = sessionsResponse(
            sessionEntry(
                sessionId: "sess-main",
                model: "claude-opus-4-7",
                modelProvider: "anthropic",
                thinkingLevel: "adaptive",
                thinkingOptions: ["off"],
                thinkingDefault: "off"),
            defaults: OpenClawChatSessionsDefaults(
                modelProvider: "anthropic",
                model: "claude-opus-4-7",
                contextTokens: nil,
                thinkingLevels: [
                    thinkingOption("off"),
                    thinkingOption("adaptive"),
                    thinkingOption("max"),
                ],
                thinkingOptions: ["off", "adaptive", "max"],
                thinkingDefault: "adaptive"))

        let (_, vm) = try await bootstrapped(makeViewModel(
            historyResponses: [history],
            sessionsResponses: [sessions]), sessionId: "sess-main")

        #expect(await MainActor.run { vm.thinkingLevelOptions.map(\.id) } == ["off"])
        #expect(await MainActor.run { vm.sessions.first?.thinkingLevel } == "adaptive")
        #expect(await MainActor.run { vm.thinkingLevel } == "off")
        #expect(await MainActor.run { !vm.showsThinkingPicker })
    }

    @Test func `default thinking levels do not leak to different session model`() async throws {
        let history = historyPayloadWithoutRunState(thinkingLevel: "max")
        let sessions = sessionsResponse(
            sessionEntry(
                sessionId: "sess-main",
                model: "gpt-5.4",
                modelProvider: "openai",
                thinkingLevel: "max"),
            defaults: OpenClawChatSessionsDefaults(
                modelProvider: "anthropic",
                model: "claude-opus-4-7",
                contextTokens: nil,
                thinkingLevels: [
                    thinkingOption("off"),
                    thinkingOption("adaptive"),
                    thinkingOption("max"),
                ],
                thinkingOptions: ["off", "adaptive", "max"],
                thinkingDefault: "adaptive"))

        let (_, vm) = try await bootstrapped(makeViewModel(
            historyResponses: [history],
            sessionsResponses: [sessions]), sessionId: "sess-main")

        #expect(await MainActor.run { vm.thinkingLevel } == "max")
        #expect(await MainActor.run { vm.thinkingLevelOptions.isEmpty })
    }

    @Test func `thinking patches are serialized without replay`() async throws {
        let history = historyPayloadWithoutRunState()

        let (transport, vm) = try await bootstrapped(makeViewModel(
            historyResponses: [history],
            setSessionThinkingHook: { level in
                if level == "medium" {
                    try await Task.sleep(for: .milliseconds(200))
                }
            }), sessionId: "sess-main")

        await MainActor.run { vm.selectThinkingLevel("medium") }
        await transport.waitForState { $0.patchedThinkingLevels.count >= 1 }
        #expect(await transport.calls.patchedThinkingLevels == ["medium"])
        await MainActor.run { vm.selectThinkingLevel("high") }

        await vm.waitForPendingSessionSettings(in: "main")
        #expect(await transport.calls.patchedThinkingLevels == ["medium", "high"])

        #expect(await MainActor.run { vm.thinkingLevel } == "high")
    }

    @Test func `quick effort changes send only the latest after the one in flight`() async throws {
        let (transport, vm) = try await bootstrapped(makeViewModel(
            historyResponses: [historyPayloadWithoutRunState()],
            setSessionThinkingHook: { level in
                if level == "medium" {
                    try await Task.sleep(for: .milliseconds(200))
                }
            }), sessionId: "sess-main")

        await MainActor.run { vm.selectThinkingLevel("medium") }
        await transport.waitForState { $0.patchedThinkingLevels.count >= 1 }
        await MainActor.run {
            vm.selectThinkingLevel("high")
            vm.selectThinkingLevel("low")
        }
        // The answer for medium arrives while low is waiting; the screen keeps low.
        #expect(await MainActor.run { vm.thinkingLevel } == "low")

        await vm.waitForPendingSessionSettings(in: "main")
        #expect(await transport.calls.patchedThinkingLevels == ["medium", "low"])
        #expect(await MainActor.run { vm.thinkingLevel } == "low")
    }

    @Test func `a send waits for a slow settings save only up to its bound`() async throws {
        let (transport, vm) = try await bootstrapped(makeViewModel(
            historyResponses: [historyPayloadWithoutRunState()],
            setSessionThinkingHook: { level in
                if level == "medium" {
                    try await Task.sleep(for: .seconds(5))
                }
            }), sessionId: "sess-main")

        await MainActor.run { vm.selectThinkingLevel("medium") }
        await transport.waitForState { $0.patchedThinkingLevels.count == 1 }
        let send = try #require(await sendUserMessage(vm, text: "while effort saves"))
        await send.value
        #expect(await transport.calls.sentThinkingLevels == ["medium"])
        #expect(await MainActor.run { vm.isUpdatingSessionSettings })
    }

    @Test func `default settings patch returns accepted thinking state`() async throws {
        let transport = TestChatTransport(historyResponses: [])

        let result = try await transport.patchSessionSettings(
            sessionKey: "main",
            agentID: nil,
            patch: OpenClawChatSessionSettingsPatch(thinkingLevel: .some("high")))

        #expect(result?.key == "main")
        #expect(result?.thinkingLevel == "high")
    }

    @Test func `default thinking selection clears override and adopts resolved level`() async throws {
        let preferenceChanges = await MainActor.run { OptionalCallbackBox() }
        let (_, vm) = try await bootstrapped(makeViewModel(
            sessionsResponses: [
                sessionsResponse(sessionEntry(
                    model: nil,
                    thinkingLevel: "high",
                    thinkingLevels: [thinkingOption("off"), thinkingOption("medium"), thinkingOption("high")],
                    thinkingDefault: "medium")),
            ],
            sessionSettingsPatchHook: { patch in
                #expect(patch.thinkingLevel != nil)
                #expect(patch.thinkingLevel! == nil)
                return OpenClawChatModelPatchResult(
                    modelProvider: nil,
                    model: nil,
                    thinkingLevel: "medium")
            },
            onThinkingPreferenceChanged: { preferenceChanges.values.append($0) }), sessionId: "sess-main")
        await MainActor.run {
            vm.selectThinkingLevel(OpenClawChatViewModel.inheritedThinkingSelectionID)
        }
        await vm.waitForPendingSessionSettings(in: "main")

        #expect(await MainActor.run { vm.thinkingSelectionID } ==
            OpenClawChatViewModel.inheritedThinkingSelectionID)
        #expect(await MainActor.run { vm.thinkingLevel } == "medium")
        #expect(await MainActor.run { vm.sessions.first?.thinkingLevel } == nil)
        #expect(await MainActor.run { preferenceChanges.values.last! } == nil)
    }

    @Test func `background thinking rejection restores persisted preference`() async throws {
        let patchStarted = AsyncGate()
        let patchGate = AsyncGate()
        let preferenceChanges = await MainActor.run { OptionalCallbackBox() }
        let sessions = sessionsResponse([
            sessionEntry(key: "main", updatedAt: 2, model: nil, thinkingLevel: "high"),
            sessionEntry(key: "other", updatedAt: 1, model: nil, thinkingLevel: "off"),
        ])
        let (_, vm) = try await bootstrapped(makeViewModel(
            historyResponses: mainAndOtherHistory(),
            sessionsResponses: [sessions, sessions],
            sessionSettingsPatchHook: { patch in
                guard patch.thinkingLevel != nil else { return nil }
                await patchStarted.open()
                await patchGate.wait()
                throw NSError(domain: "ChatViewModelTests", code: 1)
            },
            initialThinkingLevel: "high",
            onThinkingPreferenceChanged: { preferenceChanges.values.append($0) }), sessionId: "sess-main")
        await MainActor.run {
            vm.selectThinkingLevel(OpenClawChatViewModel.inheritedThinkingSelectionID)
        }
        await patchStarted.wait()
        await MainActor.run { vm.switchSession(to: "other") }
        await vm.bootstrapTask?.value
        #expect(await MainActor.run { vm.sessionKey == "other" && vm.sessionId == "sess-other" })
        await patchGate.open()
        await vm.waitForPendingSessionSettings(in: "main")

        #expect(await MainActor.run { preferenceChanges.values } == [nil, "high"])
        #expect(await MainActor.run {
            vm.sessions.first(where: { $0.key == "main" })?.thinkingLevel
        } == "high")
        #expect(await MainActor.run { vm.errorText } == nil)
    }

    @Test func `older pending thinking choice becomes preference fallback`() async throws {
        let firstPatchGate = AsyncGate()
        let callbacks = await MainActor.run { CallbackBox() }
        let sessions = sessionsResponse([
            sessionEntry(key: "main", updatedAt: 2, model: nil, thinkingLevel: "off"),
            sessionEntry(key: "other", updatedAt: 1, model: nil, thinkingLevel: "off"),
        ])
        let (_, vm) = try await bootstrapped(makeViewModel(
            historyResponses: mainAndOtherHistory(),
            sessionsResponses: [sessions, sessions],
            sessionSettingsPatchHook: { patch in
                let level = try #require(patch.thinkingLevel ?? nil)
                if level == "medium" {
                    await firstPatchGate.wait()
                } else if level == "high" {
                    throw NSError(domain: "ChatViewModelTests", code: 1)
                }
                return OpenClawChatModelPatchResult(
                    modelProvider: nil,
                    model: nil,
                    thinkingLevel: level)
            },
            onThinkingLevelChanged: { callbacks.values.append($0) }), sessionId: "sess-main")
        await MainActor.run { vm.selectThinkingLevel("medium") }
        await MainActor.run { vm.switchSession(to: "other") }
        await vm.bootstrapTask?.value
        #expect(await MainActor.run { vm.sessionKey == "other" && vm.sessionId == "sess-other" })
        await MainActor.run { vm.selectThinkingLevel("high") }
        await vm.waitForPendingSessionSettings(in: "other")

        #expect(await MainActor.run { callbacks.values } == ["medium", "high", "medium"])
        await firstPatchGate.open()
        await vm.waitForPendingSessionSettings(in: "main")
        #expect(await MainActor.run { callbacks.values.last } == "medium")
    }

    @Test func `inherited verbosity does not masquerade as persisted override`() async throws {
        let (_, vm) = try await bootstrapped(makeViewModel(
            sessionsResponses: [sessionsResponse(sessionEntry(model: nil))],
            initialVerboseLevel: "full"), sessionId: "sess-main")

        #expect(await MainActor.run { vm.verboseLevel } == OpenClawChatViewModel.inheritedThinkingSelectionID)
        #expect(await MainActor.run { vm.sessions.first?.verboseLevel } == nil)
    }

    @Test func `fast and verbosity rejection restores inherited overrides`() async throws {
        let (_, vm) = try await bootstrapped(makeViewModel(
            sessionsResponses: [
                sessionsResponse(sessionEntry(
                    model: "fast-model",
                    modelProvider: "fixture",
                    verboseLevel: nil,
                    fastMode: nil,
                    effectiveFastMode: .on)),
            ],
            modelResponses: [[modelChoice(
                id: "fast-model", name: "Fast Model", provider: "fixture", supportsFastMode: true)]],
            sessionSettingsPatchHook: { _ in
                throw NSError(
                    domain: "ChatViewModelTests",
                    code: 1,
                    userInfo: [NSLocalizedDescriptionKey: "rejected"])
            }), sessionId: "sess-main")
        await MainActor.run { vm.selectFastMode("off") }
        await vm.waitForPendingSessionSettings(in: "main")
        #expect(await MainActor.run { vm.errorText } == "Couldn’t change Fast mode.")
        #expect(await MainActor.run { vm.fastModeSelectionID } == OpenClawChatViewModel.inheritedThinkingSelectionID)
        #expect(await MainActor.run { vm.sessions.first?.fastMode } == nil)
        #expect(await MainActor.run { vm.sessions.first?.effectiveFastMode } == .on)
        #expect(await MainActor.run { vm.fastModeIsEnabled })

        await MainActor.run { vm.selectVerboseLevel("full") }
        await vm.waitForPendingSessionSettings(in: "main")
        #expect(await MainActor.run { vm.errorText } == "Couldn’t change the detail level.")
        #expect(await MainActor.run { vm.verboseLevel } == OpenClawChatViewModel.inheritedThinkingSelectionID)
        #expect(await MainActor.run { vm.sessions.first?.verboseLevel } == nil)
    }

    @Test func `fast and verbosity default selections clear overrides`() async throws {
        let callbacks = await MainActor.run { OptionalCallbackBox() }
        let (_, vm) = try await bootstrapped(makeViewModel(
            sessionsResponses: [
                sessionsResponse(sessionEntry(verboseLevel: "full", fastMode: .on, effectiveFastMode: .on)),
            ],
            sessionSettingsPatchHook: { patch in
                if patch.fastMode != nil {
                    #expect(patch.fastMode == .some(nil))
                    return OpenClawChatModelPatchResult(
                        modelProvider: nil,
                        model: nil,
                        thinkingLevel: nil,
                        fastMode: .off)
                }
                #expect(patch.verboseLevel == .some(nil))
                return OpenClawChatModelPatchResult(
                    modelProvider: nil,
                    model: nil,
                    thinkingLevel: nil)
            },
            initialVerboseLevel: "full",
            onVerbosePreferenceChanged: { callbacks.values.append($0) }), sessionId: "sess-main")
        await MainActor.run {
            vm.selectFastMode(OpenClawChatViewModel.inheritedThinkingSelectionID)
        }
        await vm.waitForPendingSessionSettings(in: "main")
        #expect(await MainActor.run { vm.sessions.first?.fastMode } == nil)
        #expect(await MainActor.run { vm.sessions.first?.effectiveFastMode } == .off)
        #expect(await MainActor.run { vm.fastModeSelectionID } == OpenClawChatViewModel.inheritedThinkingSelectionID)

        await MainActor.run {
            vm.selectVerboseLevel(OpenClawChatViewModel.inheritedThinkingSelectionID)
        }
        await vm.waitForPendingSessionSettings(in: "main")
        #expect(await MainActor.run { vm.sessions.first?.verboseLevel } == nil)
        #expect(await MainActor.run { vm.verboseLevel } == OpenClawChatViewModel.inheritedThinkingSelectionID)
        #expect(await MainActor.run { !vm.prefersExplicitVerboseLevel })
        #expect(await MainActor.run { callbacks.values } == [nil])
    }

    @Test func `legacy automatic fast override displays its effective state`() async throws {
        let (_, vm) = try await bootstrapped(makeViewModel(
            sessionsResponses: [
                sessionsResponse(sessionEntry(fastMode: .automatic, effectiveFastMode: .off)),
            ]), sessionId: "sess-main")

        #expect(await MainActor.run { vm.fastModeSelectionID } == "off")
        #expect(await MainActor.run { !vm.fastModeIsEnabled })
    }

    @Test func `stale fast rollback cannot mutate replacement agent target`() async throws {
        let patchStarted = AsyncGate()
        let patchGate = AsyncGate()
        let alphaSessions = sessionsResponse(sessionEntry(
            key: "agent:alpha:main",
            model: "fast-model",
            modelProvider: "fixture",
            fastMode: .on,
            effectiveFastMode: .on))
        let betaSessions = sessionsResponse(sessionEntry(
            key: "agent:beta:main",
            updatedAt: 2,
            model: "fast-model",
            modelProvider: "fixture",
            fastMode: .off,
            effectiveFastMode: .off))
        let (_, vm) = try await bootstrapped(makeViewModel(
            activeAgentId: "alpha",
            historyResponses: [
                historyPayload(sessionId: "sess-alpha"),
                historyPayload(sessionId: "sess-beta"),
            ],
            sessionsResponses: [alphaSessions, betaSessions],
            modelResponses: [[modelChoice(
                id: "fast-model", name: "Fast Model", provider: "fixture", supportsFastMode: true)]],
            sessionSettingsPatchHook: { patch in
                guard patch.fastMode != nil else { return nil }
                await patchStarted.open()
                await patchGate.wait()
                throw NSError(domain: "ChatViewModelTests", code: 1)
            }), sessionId: "sess-alpha")
        await MainActor.run { vm.selectFastMode("off") }
        await patchStarted.wait()
        await MainActor.run { vm.syncActiveAgentId("beta") }
        await vm.bootstrapTask?.value
        #expect(await MainActor.run { vm.activeAgentId == "beta" && vm.sessionId == "sess-beta" && !vm.isLoading })
        await patchGate.open()
        await vm.waitForPendingSessionSettings(
            in: "main",
            canonicalSessionKey: "agent:alpha:main",
            agentID: "alpha")

        #expect(await MainActor.run { vm.sessions.first?.key } == "agent:beta:main")
        #expect(await MainActor.run { vm.sessions.first?.fastMode } == .off)
        #expect(await MainActor.run { vm.sessions.first?.effectiveFastMode } == .off)
    }

    @Test func `late verbosity completion cannot replace newer session preference`() async throws {
        let firstPatchGate = AsyncGate()
        let patchCount = AsyncCounter()
        let callbacks = await MainActor.run { CallbackBox() }
        let sessions = sessionsResponse(
            [
                sessionEntry(key: "main", updatedAt: 2, model: nil, verboseLevel: "off"),
                sessionEntry(key: "other", updatedAt: 1, model: nil, verboseLevel: "off"),
            ],
            ts: 1)
        let (_, vm) = try await bootstrapped(makeViewModel(
            historyResponses: mainAndOtherHistory(),
            sessionsResponses: [sessions, sessions],
            sessionSettingsPatchHook: { patch in
                let level = try #require(patch.verboseLevel ?? nil)
                _ = await patchCount.increment()
                if level == "on" {
                    await firstPatchGate.wait()
                }
                return OpenClawChatModelPatchResult(
                    modelProvider: nil,
                    model: nil,
                    thinkingLevel: nil,
                    verboseLevel: level)
            },
            onVerboseLevelChanged: { callbacks.values.append($0) }), sessionId: "sess-main")
        await MainActor.run { vm.selectVerboseLevel("on") }
        await patchCount.wait { $0 >= 1 }
        #expect(await patchCount.current() == 1)
        await MainActor.run { vm.switchSession(to: "other") }
        await vm.bootstrapTask?.value
        #expect(await MainActor.run { vm.sessionKey == "other" && vm.sessionId == "sess-other" && !vm.isLoading })
        await MainActor.run { vm.selectVerboseLevel("full") }
        await vm.waitForPendingSessionSettings(in: "other")
        #expect(await patchCount.current() == 2)

        await firstPatchGate.open()
        await vm.waitForPendingSessionSettings(in: "main")

        #expect(await MainActor.run { vm.preferredVerboseLevel } == "full")
        #expect(await MainActor.run { callbacks.values.last } == "full")
        #expect(await MainActor.run { vm.sessions.first(where: { $0.key == "main" })?.verboseLevel } == "on")
        #expect(await MainActor.run { vm.sessions.first(where: { $0.key == "other" })?.verboseLevel } == "full")
    }

    @Test func `failed verbosity choices restore confirmed preference across sessions`() async throws {
        let firstPatchGate = AsyncGate()
        let callbacks = await MainActor.run { CallbackBox() }
        let sessions = sessionsResponse(
            [
                sessionEntry(key: "main", updatedAt: 2, model: nil),
                sessionEntry(key: "other", updatedAt: 1, model: nil),
            ],
            ts: 1)
        let (_, vm) = try await bootstrapped(makeViewModel(
            historyResponses: mainAndOtherHistory(),
            sessionsResponses: [sessions, sessions],
            sessionSettingsPatchHook: { patch in
                let level = try #require(patch.verboseLevel ?? nil)
                if level == "on" { await firstPatchGate.wait() }
                throw NSError(domain: "ChatViewModelTests", code: 1)
            },
            onVerboseLevelChanged: { callbacks.values.append($0) }), sessionId: "sess-main")
        await MainActor.run { vm.selectVerboseLevel("on") }
        await MainActor.run { vm.switchSession(to: "other") }
        await vm.bootstrapTask?.value
        #expect(await MainActor.run { vm.sessionKey == "other" && vm.sessionId == "sess-other" })
        #expect(await MainActor.run { vm.verboseLevel } == OpenClawChatViewModel.inheritedThinkingSelectionID)
        await MainActor.run { vm.selectVerboseLevel("full") }
        await vm.waitForPendingSessionSettings(in: "other")
        await firstPatchGate.open()
        await vm.waitForPendingSessionSettings(in: "main")

        #expect(await MainActor.run { vm.preferredVerboseLevel } == "off")
        #expect(await MainActor.run { callbacks.values.last } == "off")
        #expect(await MainActor.run { vm.sessions.allSatisfy { $0.verboseLevel == nil } })
    }

    @Test func `failed latest thinking patch restores older accepted result`() async throws {
        let firstPatchGate = AsyncGate()
        let (transport, vm) = try await bootstrapped(makeViewModel(
            sessionsResponses: [
                sessionsResponse(sessionEntry(model: nil, thinkingLevel: "off")),
            ],
            setSessionThinkingHook: { level in
                if level == "medium" {
                    await firstPatchGate.wait()
                } else if level == "high" {
                    throw NSError(
                        domain: "ChatViewModelTests",
                        code: 1,
                        userInfo: [NSLocalizedDescriptionKey: "rejected"])
                }
            }), sessionId: "sess-main")
        await MainActor.run { vm.selectThinkingLevel("medium") }
        await transport.waitForState { $0.patchedThinkingLevels.count >= 1 }
        #expect(await transport.calls.patchedThinkingLevels == ["medium"])
        await MainActor.run { vm.selectThinkingLevel("high") }

        await firstPatchGate.open()
        await vm.waitForPendingSessionSettings(in: "main")

        #expect(await transport.calls.patchedThinkingLevels == ["medium", "high", "high"])
        #expect(await MainActor.run { vm.thinkingLevel } == "medium")
        #expect(await MainActor.run { vm.preferredThinkingLevel } == "medium")
        #expect(await MainActor.run { vm.prefersExplicitThinkingLevel })
        #expect(await MainActor.run { vm.sessions.first?.thinkingLevel } == "medium")
    }

    @Test func `failed first thinking patch restores implicit preference state`() async throws {
        let callbackState = await MainActor.run { CallbackBox() }
        let (_, vm) = try await bootstrapped(makeViewModel(
            setSessionThinkingHook: { _ in
                throw NSError(
                    domain: "ChatViewModelTests",
                    code: 1,
                    userInfo: [NSLocalizedDescriptionKey: "rejected"])
            },
            onThinkingLevelChanged: { level in
                callbackState.values.append(level)
            }), sessionId: "sess-main")
        #expect(await MainActor.run { !vm.prefersExplicitThinkingLevel })

        await MainActor.run { vm.selectThinkingLevel("medium") }
        await vm.waitForPendingSessionSettings(in: "main")

        #expect(await MainActor.run { vm.thinkingLevel } == "off")
        #expect(await MainActor.run { vm.preferredThinkingLevel } == "off")
        #expect(await MainActor.run { !vm.prefersExplicitThinkingLevel })
        #expect(await MainActor.run { callbackState.values } == ["medium", "off"])
        #expect(await MainActor.run { vm.errorText } == "Couldn’t change the thinking level.")
    }

    @Test func `two failed queued thinking patches restore the confirmed level`() async throws {
        let (_, vm) = try await bootstrapped(makeViewModel(
            sessionsResponses: [
                sessionsResponse(sessionEntry(model: nil, thinkingLevel: "off")),
            ],
            setSessionThinkingHook: { _ in
                throw NSError(
                    domain: "ChatViewModelTests",
                    code: 1,
                    userInfo: [NSLocalizedDescriptionKey: "rejected"])
            }), sessionId: "sess-main")
        await MainActor.run {
            vm.selectThinkingLevel("medium")
            vm.selectThinkingLevel("high")
        }
        await vm.waitForPendingSessionSettings(in: "main")

        #expect(await MainActor.run { vm.thinkingLevel } == "off")
        #expect(await MainActor.run { vm.preferredThinkingLevel } == "off")
        #expect(await MainActor.run { !vm.prefersExplicitThinkingLevel })
        #expect(await MainActor.run { vm.sessions.first?.thinkingLevel } == "off")
    }

    @Test func `failed thinking patch uses refreshed authoritative level`() async throws {
        let initialSessions = sessionsResponse(
            sessionEntry(model: nil, thinkingLevel: "off"))
        let refreshedSessions = sessionsResponse(
            sessionEntry(key: "main", updatedAt: 2, model: nil, thinkingLevel: "high"))
        let (_, vm) = try await bootstrapped(makeViewModel(
            sessionsResponses: [initialSessions, refreshedSessions],
            setSessionThinkingHook: { level in
                if level == "max" {
                    throw NSError(
                        domain: "ChatViewModelTests",
                        code: 1,
                        userInfo: [NSLocalizedDescriptionKey: "rejected"])
                }
            }), sessionId: "sess-main")
        await MainActor.run { vm.selectThinkingLevel("medium") }
        await vm.waitForPendingSessionSettings(in: "main")

        await vm.fetchSessions(limit: nil)
        #expect(await MainActor.run { vm.sessions.first?.thinkingLevel } == "high")

        await MainActor.run { vm.selectThinkingLevel("max") }
        await vm.waitForPendingSessionSettings(in: "main")

        #expect(await MainActor.run { vm.thinkingLevel } == "high")
        #expect(await MainActor.run { vm.sessions.first?.thinkingLevel } == "high")
    }

    @Test func `sessions refresh waits for failing thinking patch before applying authoritative level`() async throws {
        let patchGate = AsyncGate()
        let patchStarted = AsyncGate()
        let initialSessions = sessionsResponse(
            sessionEntry(model: nil, thinkingLevel: "off"))
        let refreshedSessions = sessionsResponse(
            sessionEntry(key: "main", updatedAt: 2, model: nil, thinkingLevel: "high"))
        let (_, vm) = try await bootstrapped(makeViewModel(
            sessionsResponses: [initialSessions, refreshedSessions],
            setSessionThinkingHook: { level in
                guard level == "max" else { return }
                await patchStarted.open()
                await patchGate.wait()
                throw NSError(
                    domain: "ChatViewModelTests",
                    code: 1,
                    userInfo: [NSLocalizedDescriptionKey: "rejected"])
            }), sessionId: "sess-main")
        await MainActor.run { vm.selectThinkingLevel("max") }
        await patchStarted.wait()
        let refresh = Task { await vm.fetchSessions(limit: nil) }

        try await Task.sleep(for: .milliseconds(50))
        #expect(await MainActor.run { vm.thinkingLevel } == "max")

        await patchGate.open()
        await refresh.value

        #expect(await MainActor.run { vm.thinkingLevel } == "high")
        #expect(await MainActor.run { vm.sessions.first?.thinkingLevel } == "high")
    }

    @Test func `failed thinking overlap does not restore an older successful model`() async throws {
        let staleListGate = AsyncGate()
        let listCallCount = AsyncCounter()
        let levels = ["off", "high", "max"].map { thinkingOption($0) }
        let initialSessions = reasoningModelSessions(levels: levels)
        let refreshedSessions = sessionsResponse(
            sessionEntry(
                updatedAt: 2,
                model: "model-c",
                modelProvider: "openai",
                thinkingLevel: "high",
                thinkingLevels: levels))
        let models = [
            modelChoice(id: "model-a", name: "A", provider: "openai", reasoning: true),
            modelChoice(id: "model-b", name: "B", provider: "openai", reasoning: true),
            modelChoice(id: "model-c", name: "C", provider: "openai", reasoning: true),
        ]
        let (_, vm) = try await bootstrapped(makeViewModel(
            modelResponses: [models],
            modelPatchResults: [
                openAIModelPatchResult("model-b", thinking: "off", levels: levels),
            ],
            setSessionThinkingHook: { _ in
                throw NSError(
                    domain: "ChatViewModelTests",
                    code: 1,
                    userInfo: [NSLocalizedDescriptionKey: "rejected"])
            },
            listSessionsHook: { _ in
                let call = await listCallCount.increment()
                if call == 1 {
                    return initialSessions
                }
                if call == 2 {
                    await staleListGate.wait()
                    return initialSessions
                }
                return refreshedSessions
            }), sessionId: "sess-main")
        await MainActor.run { vm.selectModel("openai/model-b") }
        await vm.waitForPendingSessionSettings(in: "main")

        let refresh = Task { await vm.fetchSessions(limit: nil) }
        await listCallCount.wait { $0 >= 2 }
        #expect(await listCallCount.current() == 2)
        await MainActor.run { vm.selectThinkingLevel("max") }
        await vm.waitForPendingSessionSettings(in: "main")
        await staleListGate.open()
        await refresh.value

        #expect(await MainActor.run { vm.modelSelectionID } == "openai/model-c")
        #expect(await MainActor.run { vm.sessions.first?.model } == "model-c")
        #expect(await MainActor.run { vm.thinkingLevel } == "high")
    }

    @Test(arguments: [false, true])
    @MainActor func `a rejected pick after a refresh keeps the latest model and effort`(changeModel: Bool) async {
        let gate = AsyncGate()
        let levels = ["low", "medium", "high"].map { thinkingOption($0) }
        let session = sessionEntry(
            model: "a",
            modelProvider: "openai",
            thinkingLevel: "low",
            thinkingLevels: levels)
        let (transport, vm) = await makeViewModel(
            historyResponses: [],
            sessionsResponses: [sessionsResponse(session)],
            sessionSettingsPatchHook: { patch in
                guard let model = patch.model, model == "openai/b" else {
                    throw OpenClawChatTransportSendError.notDispatched
                }
                return openAIModelPatchResult("b", thinking: "high", levels: levels)
            },
            listSessionsHook: { _ in
                await gate.wait()
                return nil
            })
        vm.modelChoices = ["a", "b", "c"].map { modelChoice(id: $0, name: $0, provider: "openai", reasoning: true) }
        let refresh = Task { await vm.fetchSessions(limit: nil) }
        await transport.waitForState { !$0.listSessionsQueries.isEmpty }
        vm.selectModel("openai/b")
        await vm.waitForPendingSessionSettings(in: "main")
        await gate.open()
        await refresh.value
        #expect(vm.thinkingLevel == "high")

        await vm.fetchSessions(limit: nil)
        #expect(vm.thinkingLevel == "low")
        if changeModel {
            vm.selectModel("openai/c")
        } else {
            vm.selectThinkingLevel("medium")
        }
        await vm.waitForPendingSessionSettings(in: "main")
        #expect(await transport.calls.sessionSettingsPatches.count > 1)
        #expect(vm.sessions.first?.model == "a")
        #expect(vm.sessions.first?.thinkingLevel == "low")
        #expect(vm.thinkingLevel == "low")
    }

    @Test func `sessions refresh preserves a patch that succeeds while retry waits`() async throws {
        let staleListGate = AsyncGate()
        let modelPatchGate = AsyncGate()
        let modelPatchStarted = AsyncGate()
        let listCallCount = AsyncCounter()
        let levels = ["off", "high"].map { thinkingOption($0) }
        let initialSessions = reasoningModelSessions(levels: levels)
        let models = reasoningModelChoices()
        let (transport, vm) = try await bootstrapped(makeViewModel(
            modelResponses: [models],
            modelPatchResults: [
                openAIModelPatchResult("model-b", thinking: "high", levels: levels),
            ],
            setSessionModelHook: { _ in
                await modelPatchStarted.open()
                await modelPatchGate.wait()
            },
            listSessionsHook: { _ in
                let call = await listCallCount.increment()
                if call == 1 {
                    return initialSessions
                }
                if call == 2 {
                    await staleListGate.wait()
                }
                return initialSessions
            }), sessionId: "sess-main")
        let refresh = Task { await vm.fetchSessions(limit: nil) }
        await listCallCount.wait { $0 >= 2 }
        #expect(await listCallCount.current() == 2)
        await MainActor.run { vm.selectModel("openai/model-b") }
        await modelPatchStarted.wait()

        await staleListGate.open()
        try await Task.sleep(for: .milliseconds(50))
        await modelPatchGate.open()
        await vm.waitForPendingSessionSettings(in: "main")
        await refresh.value

        #expect(await transport.calls.listSessionsQueries.count == 3)
        #expect(await MainActor.run { vm.modelSelectionID } == "openai/model-b")
        #expect(await MainActor.run { vm.sessions.first?.model } == "model-b")
        #expect(await MainActor.run { vm.thinkingLevel } == "high")
    }

    @Test func `sessions refresh preserves consecutive patches that overlap its retry`() async throws {
        let staleListGate = AsyncGate()
        let thinkingPatchGate = AsyncGate()
        let thinkingPatchStarted = AsyncGate()
        let listCallCount = AsyncCounter()
        let levels = ["off", "high"].map { thinkingOption($0) }
        let initialSessions = reasoningModelSessions(levels: levels)
        let models = reasoningModelChoices()
        let (transport, vm) = try await bootstrapped(makeViewModel(
            modelResponses: [models],
            modelPatchResults: [
                openAIModelPatchResult("model-b", thinking: "off", levels: levels),
            ],
            thinkingPatchResults: [
                openAIModelPatchResult("model-b", thinking: "high", levels: levels),
            ],
            setSessionThinkingHook: { _ in
                await thinkingPatchStarted.open()
                await thinkingPatchGate.wait()
            },
            listSessionsHook: { _ in
                let call = await listCallCount.increment()
                if call == 1 {
                    return initialSessions
                }
                if call == 2 {
                    await staleListGate.wait()
                }
                return initialSessions
            }), sessionId: "sess-main")
        let refresh = Task { await vm.fetchSessions(limit: nil) }
        await listCallCount.wait { $0 >= 2 }
        #expect(await listCallCount.current() == 2)
        await MainActor.run { vm.selectModel("openai/model-b") }
        await vm.waitForPendingSessionSettings(in: "main")
        await MainActor.run { vm.selectThinkingLevel("high") }
        await thinkingPatchStarted.wait()

        await staleListGate.open()
        try await Task.sleep(for: .milliseconds(50))
        await thinkingPatchGate.open()
        await vm.waitForPendingSessionSettings(in: "main")
        await refresh.value

        #expect(await transport.calls.listSessionsQueries.count == 3)
        #expect(await MainActor.run { vm.modelSelectionID } == "openai/model-b")
        #expect(await MainActor.run { vm.sessions.first?.model } == "model-b")
        #expect(await MainActor.run { vm.thinkingLevel } == "high")
    }

    @Test func `thinking success preserves fast and verbosity across stale sessions refresh`() async throws {
        let staleListGate = AsyncGate()
        let listCallCount = AsyncCounter()
        let levels = ["off", "high"].map { thinkingOption($0) }
        let staleSessions = sessionsResponse(
            sessionEntry(
                model: "model-a",
                modelProvider: "openai",
                thinkingLevel: "off",
                thinkingLevels: levels,
                verboseLevel: "off",
                fastMode: .off,
                effectiveFastMode: .off))
        let (transport, vm) = try await bootstrapped(makeViewModel(
            modelResponses: [[modelChoice(
                id: "model-a", name: "Model A", provider: "openai", supportsFastMode: true)]],
            sessionSettingsPatchHook: { patch in
                if patch.fastMode != nil {
                    return OpenClawChatModelPatchResult(
                        modelProvider: nil,
                        model: nil,
                        thinkingLevel: nil,
                        fastMode: .on,
                        effectiveFastMode: .on)
                }
                if patch.verboseLevel != nil {
                    return OpenClawChatModelPatchResult(
                        modelProvider: nil,
                        model: nil,
                        thinkingLevel: nil,
                        verboseLevel: "full")
                }
                if patch.thinkingLevel != nil {
                    return OpenClawChatModelPatchResult(
                        modelProvider: nil,
                        model: nil,
                        thinkingLevel: "high")
                }
                Issue.record("unexpected empty settings patch")
                return nil
            },
            listSessionsHook: { _ in
                let call = await listCallCount.increment()
                if call == 2 { await staleListGate.wait() }
                return staleSessions
            }), sessionId: "sess-main")
        let refresh = Task { await vm.fetchSessions(limit: nil) }
        await listCallCount.wait { $0 >= 2 }
        #expect(await listCallCount.current() == 2)

        await MainActor.run { vm.selectFastMode("on") }
        await vm.waitForPendingSessionSettings(in: "main")
        await MainActor.run { vm.selectVerboseLevel("full") }
        await vm.waitForPendingSessionSettings(in: "main")
        await MainActor.run { vm.selectThinkingLevel("high") }
        await vm.waitForPendingSessionSettings(in: "main")

        await staleListGate.open()
        await refresh.value

        #expect(await transport.calls.listSessionsQueries.count == 3)
        #expect(await MainActor.run { vm.sessions.first?.thinkingLevel } == "high")
        #expect(await MainActor.run { vm.sessions.first?.fastMode } == .on)
        #expect(await MainActor.run { vm.sessions.first?.effectiveFastMode } == .on)
        #expect(await MainActor.run { vm.sessions.first?.verboseLevel } == "full")
    }

    @Test func `normalized thinking patch persists the accepted level`() async throws {
        let callbackState = await MainActor.run { CallbackBox() }
        let levels = ["off", "high", "ultra"].map { thinkingOption($0) }
        let sessions = sessionsResponse(
            sessionEntry(
                model: "gpt-sol",
                modelProvider: "openai",
                thinkingLevel: "off",
                thinkingLevels: levels))
        let (_, vm) = try await bootstrapped(makeViewModel(
            sessionsResponses: [sessions],
            thinkingPatchResults: [
                openAIModelPatchResult("gpt-sol", thinking: "high", levels: levels),
            ],
            onThinkingLevelChanged: { level in
                callbackState.values.append(level)
            }), sessionId: "sess-main")
        await MainActor.run { vm.selectThinkingLevel("ultra") }
        await vm.waitForPendingSessionSettings(in: "main")

        #expect(await MainActor.run { vm.preferredThinkingLevel } == "high")
        #expect(await MainActor.run { vm.thinkingLevel } == "high")
        #expect(await MainActor.run { callbackState.values } == ["ultra", "high"])
    }

    @Test func `failed thinking patch restores preferred level separately from applied level`() async throws {
        let solLevels = ["off", "high", "max", "ultra"].map { thinkingOption($0) }
        let lunaLevels = ["off", "high", "max"].map { thinkingOption($0) }
        let sessions = sessionsResponse(
            sessionEntry(
                model: "gpt-sol",
                modelProvider: "openai",
                thinkingLevel: "ultra",
                thinkingLevels: solLevels))
        let models = [
            modelChoice(id: "gpt-sol", name: "Sol", provider: "openai", reasoning: true),
            modelChoice(id: "gpt-luna", name: "Luna", provider: "openai", reasoning: true),
        ]
        let callbackState = await MainActor.run { CallbackBox() }
        let (_, vm) = try await bootstrapped(makeViewModel(
            sessionsResponses: [sessions],
            modelResponses: [models],
            modelPatchResults: [
                openAIModelPatchResult("gpt-luna", thinking: "max", levels: lunaLevels),
            ],
            setSessionThinkingHook: { _ in
                throw NSError(
                    domain: "ChatViewModelTests",
                    code: 1,
                    userInfo: [NSLocalizedDescriptionKey: "rejected"])
            },
            initialThinkingLevel: "ultra",
            onThinkingLevelChanged: { level in
                callbackState.values.append(level)
            }), sessionId: "sess-main")
        await MainActor.run { vm.selectModel("openai/gpt-luna") }
        await vm.waitForPendingSessionSettings(in: "main")
        #expect(await MainActor.run { vm.preferredThinkingLevel } == "ultra")
        #expect(await MainActor.run { vm.thinkingLevel } == "max")

        await MainActor.run { vm.selectThinkingLevel("medium") }
        await vm.waitForPendingSessionSettings(in: "main")

        #expect(await MainActor.run { vm.preferredThinkingLevel } == "ultra")
        #expect(await MainActor.run { vm.thinkingLevel } == "max")
        #expect(await MainActor.run { callbackState.values } == ["medium", "ultra"])
    }

    @Test func `thinking patch keeps refreshed model metadata after an older lane drains`() async throws {
        let oldLevels = ["off", "high"].map { thinkingOption($0) }
        let newLevels = ["off", "medium", "max"].map { thinkingOption($0) }
        let initialSessions = sessionsResponse(
            sessionEntry(
                model: "model-a",
                modelProvider: "openai",
                thinkingLevel: "high",
                thinkingLevels: oldLevels))
        let refreshedSessions = sessionsResponse(
            sessionEntry(
                updatedAt: 2,
                model: "model-c",
                modelProvider: "openai",
                thinkingLevel: "medium",
                thinkingLevels: newLevels))
        let models = [
            modelChoice(id: "model-a", name: "A", provider: "openai", reasoning: true),
            modelChoice(id: "model-b", name: "B", provider: "openai", reasoning: true),
            modelChoice(id: "model-c", name: "C", provider: "openai", reasoning: true),
        ]
        let (_, vm) = try await bootstrapped(makeViewModel(
            sessionsResponses: [initialSessions, refreshedSessions],
            modelResponses: [models],
            modelPatchResults: [
                openAIModelPatchResult("model-b", thinking: "high", levels: oldLevels),
            ]), sessionId: "sess-main")
        await MainActor.run { vm.selectModel("openai/model-b") }
        await vm.waitForPendingSessionSettings(in: "main")

        await vm.fetchSessions(limit: nil)
        #expect(await MainActor.run { vm.sessions.first?.model } == "model-c")
        #expect(await MainActor.run { vm.sessions.first?.thinkingLevels } == newLevels)

        await MainActor.run { vm.selectThinkingLevel("max") }
        await vm.waitForPendingSessionSettings(in: "main")

        #expect(await MainActor.run { vm.sessions.first?.model } == "model-c")
        #expect(await MainActor.run { vm.sessions.first?.thinkingLevels } == newLevels)
        #expect(await MainActor.run { vm.thinkingLevelOptions.map(\.id) } == newLevels.map(\.id))
    }

    @Test func `model accepted thinking advances queued implicit rollback preference`() async throws {
        let modelPatchGate = AsyncGate()
        let modelPatchStarted = AsyncGate()
        let levels = ["off", "high", "medium"].map { thinkingOption($0) }
        let sessions = reasoningModelSessions(levels: levels)
        let models = reasoningModelChoices()
        let callbackState = await MainActor.run { CallbackBox() }
        let (_, vm) = try await bootstrapped(makeViewModel(
            sessionsResponses: [sessions],
            modelResponses: [models],
            modelPatchResults: [
                openAIModelPatchResult("model-b", thinking: "high", levels: levels),
            ],
            setSessionModelHook: { model in
                guard model == "openai/model-b" else { return }
                await modelPatchStarted.open()
                await modelPatchGate.wait()
            },
            setSessionThinkingHook: { _ in
                throw NSError(
                    domain: "ChatViewModelTests",
                    code: 1,
                    userInfo: [NSLocalizedDescriptionKey: "rejected"])
            },
            onThinkingLevelChanged: { level in
                callbackState.values.append(level)
            }), sessionId: "sess-main")
        #expect(await MainActor.run { !vm.prefersExplicitThinkingLevel })
        await MainActor.run { vm.selectModel("openai/model-b") }
        await modelPatchStarted.wait()
        await MainActor.run { vm.selectThinkingLevel("medium") }

        await modelPatchGate.open()
        await vm.waitForPendingSessionSettings(in: "main")

        #expect(await MainActor.run { vm.preferredThinkingLevel } == "high")
        #expect(await MainActor.run { vm.thinkingLevel } == "high")
        #expect(await MainActor.run { !vm.prefersExplicitThinkingLevel })
        #expect(await MainActor.run { callbackState.values } == ["medium", "high"])
    }

    @Test func `settings route leases capture in enqueue order across reconnect`() async throws {
        let firstCaptureStarted = AsyncGate()
        let allowFirstCapture = AsyncGate()
        let captureCount = AsyncCounter()
        let levels = ["off", "medium"].map { thinkingOption($0) }
        let sessions = reasoningModelSessions(levels: levels)
        let models = reasoningModelChoices()
        let (transport, vm) = try await bootstrapped(makeViewModel(
            sessionsResponses: [sessions],
            modelResponses: [models],
            modelPatchResults: [
                openAIModelPatchResult("model-b", thinking: "off", levels: levels),
            ],
            acquireSessionSettingsRouteLeaseHook: {
                guard await captureCount.increment() == 1 else { return }
                await firstCaptureStarted.open()
                await allowFirstCapture.wait()
            }), sessionId: "sess-main")
        await MainActor.run { vm.selectModel("openai/model-b") }
        await firstCaptureStarted.wait()
        await MainActor.run { vm.selectThinkingLevel("medium") }
        try await Task.sleep(for: .milliseconds(50))
        #expect(await captureCount.current() == 1)

        await transport.replaceSessionSettingsRoute()
        await allowFirstCapture.open()
        await vm.waitForPendingSessionSettings(in: "main")

        #expect(await transport.calls.capturedSessionSettingsRouteGenerations == [1, 1])
        #expect(await transport.calls.patchedModels == ["openai/model-b"])
        #expect(await transport.calls.patchedThinkingLevels == ["medium"])
        #expect(await MainActor.run { vm.thinkingLevel } == "medium")
    }

    @Test func `reconnect retires queued settings from the previous connection`() async throws {
        let modelPatchGate = AsyncGate()
        let modelPatchStarted = AsyncGate()
        let sessions = sessionsResponse(
            sessionEntry(model: "model-a", thinkingLevel: "off"))
        let models = reasoningModelChoices()
        let (transport, vm) = try await bootstrapped(makeViewModel(
            sessionsResponses: [sessions],
            modelResponses: [models],
            modelPatchResults: [
                openAIModelPatchResult("model-b", thinking: "off"),
            ],
            setSessionModelHook: { model in
                guard model == "openai/model-b" else { return }
                await modelPatchStarted.open()
                await modelPatchGate.wait()
            }), sessionId: "sess-main")
        await MainActor.run { vm.selectModel("openai/model-b") }
        await modelPatchStarted.wait()
        await MainActor.run { vm.selectThinkingLevel("medium") }
        await transport.waitForState { $0.capturedSessionSettingsRouteGenerations.count >= 2 }
        #expect(await transport.calls.capturedSessionSettingsRouteGenerations == [0, 0])
        await transport.replaceSessionSettingsRoute()
        await MainActor.run { vm.selectThinkingLevel("high") }
        await modelPatchGate.open()
        await vm.waitForPendingSessionSettings(in: "main")

        #expect(await transport.calls.patchedThinkingLevels == ["high"])
        #expect(await MainActor.run { vm.thinkingLevel } == "high")
        #expect(await MainActor.run { vm.sessions.first?.model } == "model-b")
    }

    @Test func `reconnect restores accepted thinking before replacement failure`() async throws {
        let modelPatchGate = AsyncGate()
        let modelPatchStarted = AsyncGate()
        let levels = ["off", "medium", "high"].map { thinkingOption($0) }
        let sessions = reasoningModelSessions(levels: levels)
        let models = reasoningModelChoices()
        let callbackState = await MainActor.run { CallbackBox() }
        let (transport, vm) = try await bootstrapped(makeViewModel(
            sessionsResponses: [sessions],
            modelResponses: [models],
            modelPatchResults: [
                openAIModelPatchResult("model-b", thinking: "off", levels: levels),
            ],
            setSessionModelHook: { model in
                guard model == "openai/model-b" else { return }
                await modelPatchStarted.open()
                await modelPatchGate.wait()
            },
            setSessionThinkingHook: { level in
                if level == "high" {
                    throw NSError(
                        domain: "ChatViewModelTests",
                        code: 1,
                        userInfo: [NSLocalizedDescriptionKey: "rejected"])
                }
            },
            onThinkingLevelChanged: { level in
                callbackState.values.append(level)
            }), sessionId: "sess-main")
        await MainActor.run { vm.selectModel("openai/model-b") }
        await modelPatchStarted.wait()
        await MainActor.run { vm.selectThinkingLevel("medium") }
        await transport.waitForState { $0.capturedSessionSettingsRouteGenerations.count >= 2 }
        #expect(await transport.calls.capturedSessionSettingsRouteGenerations == [0, 0])
        await transport.replaceSessionSettingsRoute()
        await MainActor.run { vm.selectThinkingLevel("high") }
        await modelPatchGate.open()
        await vm.waitForPendingSessionSettings(in: "main")

        #expect(await transport.calls.patchedThinkingLevels == ["high", "high"])
        #expect(await MainActor.run { vm.preferredThinkingLevel } == "off")
        #expect(await MainActor.run { vm.thinkingLevel } == "off")
        #expect(await MainActor.run { vm.sessions.first?.thinkingLevel } == "off")
        #expect(await MainActor.run { callbackState.values } == ["medium", "high", "off"])
    }

    @Test func `stale settings lease rolls back an inactive session target`() async throws {
        let modelPatchGate = AsyncGate()
        let modelPatchStarted = AsyncGate()
        let sessions = sessionsResponse(
            [
                sessionEntry(updatedAt: 2, model: "model-a", modelProvider: "openai", thinkingLevel: "off"),
                sessionEntry(key: "other", updatedAt: 1, model: nil, thinkingLevel: "off"),
            ],
            ts: 2)
        let models = reasoningModelChoices()
        let (transport, vm) = try await bootstrapped(makeViewModel(
            historyResponses: mainAndOtherHistory(),
            sessionsResponses: [sessions, sessions],
            modelResponses: [models],
            modelPatchResults: [
                openAIModelPatchResult("model-b", thinking: "off"),
            ],
            setSessionModelHook: { model in
                guard model == "openai/model-b" else { return }
                await modelPatchStarted.open()
                await modelPatchGate.wait()
            }), sessionId: "sess-main")
        await MainActor.run { vm.selectModel("openai/model-b") }
        await modelPatchStarted.wait()
        await MainActor.run { vm.selectThinkingLevel("medium") }
        await transport.waitForState { $0.capturedSessionSettingsRouteGenerations.count >= 2 }
        #expect(await transport.calls.capturedSessionSettingsRouteGenerations == [0, 0])
        await MainActor.run { vm.switchSession(to: "other") }
        await vm.bootstrapTask?.value
        #expect(await MainActor.run { vm.sessionKey == "other" && vm.sessionId == "sess-other" })
        await transport.replaceSessionSettingsRoute()
        await modelPatchGate.open()
        await vm.waitForPendingSessionSettings(in: "main")

        let mainThinkingLevel = await MainActor.run {
            vm.sessions.first(where: { $0.key == "main" })?.thinkingLevel
        }
        #expect(mainThinkingLevel == "off")
        #expect(await MainActor.run { vm.sessionKey } == "other")
    }

    @Test func `failed thinking patch rolls back an inactive agent qualified row`() async throws {
        let patchGate = AsyncGate()
        let patchStarted = AsyncGate()
        let mainKey = "agent:alpha:main"
        let otherKey = "agent:alpha:other"
        let contract = "per-sender|main|alpha"
        let sessions = sessionsResponse([
            sessionEntry(key: mainKey, updatedAt: 2, model: nil, thinkingLevel: "off"),
            sessionEntry(key: otherKey, updatedAt: 1, model: nil, thinkingLevel: "off"),
        ])
        let (_, vm) = try await bootstrapped(makeViewModel(
            sessionKey: mainKey,
            activeAgentId: "alpha",
            historyResponses: [
                historyPayload(sessionKey: mainKey, sessionId: "sess-main"),
                historyPayload(sessionKey: otherKey, sessionId: "sess-other"),
            ],
            sessionRoutingContract: contract,
            sessionsResponses: [sessions, sessions],
            setSessionThinkingHook: { level in
                guard level == "medium" else { return }
                await patchStarted.open()
                await patchGate.wait()
                throw NSError(domain: "ChatViewModelTests", code: 1)
            }), sessionId: "sess-main")
        await MainActor.run { vm.selectThinkingLevel("medium") }
        await patchStarted.wait()
        await MainActor.run { vm.switchSession(to: otherKey) }
        await vm.bootstrapTask?.value
        #expect(await MainActor.run { vm.sessionKey == otherKey && vm.sessionId == "sess-other" })

        await patchGate.open()
        await vm.waitForPendingSessionSettings(
            in: mainKey,
            canonicalSessionKey: mainKey,
            agentID: nil,
            sessionRoutingContract: contract)

        #expect(await MainActor.run {
            vm.sessions.first(where: { $0.key == mainKey })?.thinkingLevel
        } == "off")
        #expect(await MainActor.run { vm.sessionKey } == otherKey)
    }

    @Test func `late thinking completion does not replace the current session choice`() async throws {
        let firstPatchGate = AsyncGate()
        let sessions = sessionsResponse(
            [
                sessionEntry(key: "main", updatedAt: 2, model: nil, thinkingLevel: "off"),
                sessionEntry(key: "other", updatedAt: 1, model: nil, thinkingLevel: "off"),
            ],
            ts: 2)
        let (transport, vm) = try await bootstrapped(makeViewModel(
            historyResponses: mainAndOtherHistory(),
            sessionsResponses: [sessions, sessions],
            setSessionThinkingHook: { level in
                if level == "medium" {
                    await firstPatchGate.wait()
                }
            }), sessionId: "sess-main")
        await MainActor.run { vm.selectThinkingLevel("medium") }
        await transport.waitForState { $0.patchedThinkingLevels.count >= 1 }
        #expect(await transport.calls.patchedThinkingLevels == ["medium"])
        await MainActor.run { vm.switchSession(to: "other") }
        await vm.bootstrapTask?.value
        #expect(await MainActor.run { vm.sessionKey == "other" && vm.sessionId == "sess-other" && !vm.isLoading })
        await MainActor.run { vm.selectThinkingLevel("high") }
        await vm.waitForPendingSessionSettings(in: "other")
        #expect(await transport.calls.patchedThinkingLevels == ["medium", "high"])
        #expect(await MainActor.run { vm.thinkingLevel } == "high")

        await firstPatchGate.open()
        await vm.waitForPendingSessionSettings(in: "main")
        #expect(await MainActor.run { vm.sessionKey == "other" && vm.thinkingLevel == "high" })
        let mainThinkingLevel = await MainActor.run {
            vm.sessions.first(where: { $0.key == "main" })?.thinkingLevel
        }
        #expect(mainThinkingLevel == "medium")
    }

    @Test func `failed thinking patch cannot roll back a replacement agent target`() async throws {
        let firstPatchGate = AsyncGate()
        let alphaSessions = sessionsResponse(
            sessionEntry(key: "agent:alpha:main", updatedAt: 1, model: nil, thinkingLevel: "off"))
        let betaSessions = sessionsResponse([
            sessionEntry(key: "agent:beta:main", updatedAt: 3, model: nil, thinkingLevel: "high"),
            sessionEntry(key: "agent:beta:other", updatedAt: 2, model: nil, thinkingLevel: "off"),
        ])
        let callbackState = await MainActor.run { CallbackBox() }
        let (transport, vm) = try await bootstrapped(makeViewModel(
            activeAgentId: "alpha",
            historyResponses: [
                historyPayload(sessionId: "sess-alpha"),
                historyPayload(sessionId: "sess-beta"),
                historyPayload(sessionKey: "other", sessionId: "sess-other"),
            ],
            sessionsResponses: [alphaSessions, betaSessions],
            setSessionThinkingHook: { level in
                guard level == "medium" else { return }
                await firstPatchGate.wait()
                throw NSError(
                    domain: "ChatViewModelTests",
                    code: 1,
                    userInfo: [NSLocalizedDescriptionKey: "rejected"])
            },
            onThinkingLevelChanged: { level in
                callbackState.values.append(level)
            }), sessionId: "sess-alpha")
        await MainActor.run { vm.selectThinkingLevel("medium") }
        await transport.waitForState { $0.patchedThinkingLevels.count >= 1 }
        #expect(await transport.calls.patchedThinkingLevels == ["medium"])

        await MainActor.run { vm.syncActiveAgentId("beta") }
        await vm.bootstrapTask?.value
        #expect(await MainActor.run { vm.activeAgentId == "beta" && vm.sessionId == "sess-beta" })
        await MainActor.run { vm.selectThinkingLevel("max") }
        await vm.waitForPendingSessionSettings(in: "main")
        #expect(await transport.calls.patchedThinkingLevels == ["medium", "max"])
        #expect(await MainActor.run { vm.thinkingLevel } == "max")
        await MainActor.run { vm.switchSession(to: "other") }
        await vm.bootstrapTask?.value
        #expect(await MainActor.run { vm.sessionKey == "other" && vm.sessionId == "sess-other" && !vm.isLoading })
        let betaLevelsBeforeOldFailure = await MainActor.run {
            vm.sessions.map { "\($0.key)=\($0.thinkingLevel ?? "nil")" }.sorted()
        }

        await firstPatchGate.open()
        await vm.waitForPendingSessionSettings(
            in: "main",
            canonicalSessionKey: "agent:alpha:main",
            agentID: "alpha")

        #expect(await MainActor.run { vm.thinkingLevel } == "max")
        #expect(await MainActor.run {
            vm.sessions.map { "\($0.key)=\($0.thinkingLevel ?? "nil")" }.sorted()
        } == betaLevelsBeforeOldFailure)
        #expect(await MainActor.run { callbackState.values } == ["medium", "max"])
    }

    @Test func `clears streaming on external error event`() async throws {
        let sessionId = "sess-main"
        let history = historyPayload(sessionId: sessionId)
        let (transport, vm) = try await bootstrapped(
            makeViewModel(historyResponses: [history, history]),
            sessionId: sessionId)

        emitAssistantText(transport: transport, runId: sessionId, text: "external stream")

        await waitForObservedState { vm.streamingAssistantText == "external stream" }

        transport.emit(
            .chat(
                OpenClawChatEventPayload(
                    runId: "other-run",
                    sessionKey: "main",
                    state: "error",
                    message: nil,
                    errorMessage: "boom")))

        await waitForObservedState { vm.streamingAssistantText == nil }
    }

    @Test func `strips inbound metadata from history messages`() async throws {
        let history = historyPayloadWithoutRunState(
            messages: [
                AnyCodable([
                    "role": "user",
                    "content": [["type": "text", "text": """
                    Conversation info: \u{27E6}openclaw:ctx\u{27E7}
                    ```json
                    { \"sender\": \"openclaw-ios\" }
                    ```

                    Hello?
                    """]],
                    "timestamp": Date().timeIntervalSince1970 * 1000,
                ]),
            ])
        let transport = TestChatTransport(historyResponses: [history])
        let vm = await MainActor.run { OpenClawChatViewModel(sessionKey: "main", transport: transport) }

        try await loadAndWaitBootstrap(vm: vm)
        #expect(await MainActor.run { !vm.messages.isEmpty })

        let sanitized = await MainActor.run { vm.messages.first?.content.first?.text }
        #expect(sanitized == "Hello?")
    }

    @Test func `history system facts survive sanitation and produce visible rows`() async throws {
        let history = historyPayloadWithoutRunState(
            messages: [
                AnyCodable([
                    "role": "user",
                    "content": [["type": "text", "text": "[System] Gateway restarted cleanly."]],
                    "timestamp": 1,
                    "provenance": [
                        "kind": "internal_system",
                        "sourceTool": "restart-sentinel",
                    ],
                ]),
                AnyCodable([
                    "role": "system",
                    "content": [],
                    "timestamp": 2,
                    "__openclaw": [
                        "kind": "compaction",
                        "id": "compact-history",
                        "tokensBefore": 20000,
                        "tokensAfter": 8000,
                    ],
                ]),
            ])
        let transport = TestChatTransport(historyResponses: [history])
        let vm = await MainActor.run { OpenClawChatViewModel(sessionKey: "main", transport: transport) }

        try await loadAndWaitBootstrap(vm: vm)
        #expect(await MainActor.run { vm.messages.count == 2 })

        let rows = await MainActor.run { ChatTranscriptRow.build(from: vm.messages) }
        #expect(rows.count == 2)
        guard let first = rows.first, case let .systemNotice(notice) = first else {
            Issue.record("Expected a restart notice")
            return
        }
        #expect(notice.body == "Gateway restarted cleanly.")
        guard let last = rows.last, case let .historyDivider(divider) = last else {
            Issue.record("Expected a compaction divider")
            return
        }
        #expect(divider.metric == "saved 12k tokens")
    }

    @Test func `stop cancels a run started outside the composer`() async throws {
        let sessionId = "sess-main"
        let history = historyPayload(sessionId: sessionId)
        let (transport, vm) = try await bootstrapped(
            makeViewModel(historyResponses: [history, history]),
            sessionId: sessionId)

        // A Talk consult starts its run outside this composer: only the Gateway advertises it.
        await MainActor.run { vm.updateActiveSessionRunIDs(["talk-consult-run"]) }
        #expect(await MainActor.run { vm.pendingRunCount == 0 })
        // The consult is mid tool call, the state the phone greyed Stop in.
        await MainActor.run {
            vm.turnToolCallsById["consult-tool"] = OpenClawChatPendingToolCall(
                toolCallId: "consult-tool", name: "exec", args: nil, startedAt: 1, isError: nil)
        }
        #expect(await MainActor.run { vm.hasAbortableRun })

        await MainActor.run { vm.abort() }
        await transport.waitForState { $0.abortedRunIds.count >= 1 }
        #expect(await transport.calls.abortedRunIds == ["talk-consult-run"])

        await MainActor.run { vm.updateActiveSessionRunIDs([]) }
        #expect(await MainActor.run { !vm.hasAbortableRun })
    }

    @Test(arguments: ["followed", "started", "snapshot", "queue", "off page", "alone"])
    func `stop leaves the messages waiting behind the reply`(known: String) async throws {
        let sessionId = "sess-main"
        let history = historyPayload(sessionId: sessionId)
        // A chat just opened knows the runs only from the session list, until its history arrives.
        var busyResponse: [String: Any] = [
            "sessionKey": "main",
            "sessionId": sessionId,
            "messages": [Any](),
            "pendingInputs": ["items": [["runId": "a-waiting", "state": "queued"]]],
        ]
        if known == "off page" {
            busyResponse["pendingInputs"] = nil
            busyResponse["inputReceipts"] = [["runId": "a-waiting", "state": "pending", "queued": true]]
        }
        if known == "snapshot" { busyResponse["inFlightRun"] = ["runId": "z-reply", "text": ""] }
        let busy = try JSONDecoder().decode(
            OpenClawChatHistoryPayload.self,
            from: JSONSerialization.data(withJSONObject: busyResponse))
        let stopping = AsyncCounter()
        let (transport, vm) = try await bootstrapped(
            makeViewModel(
                historyResponses: [history],
                historyResponseHook: { _, _, _ in await stopping.current() > 0 ? busy : nil }),
            sessionId: sessionId)

        _ = await stopping.increment()
        await MainActor.run {
            // The Gateway lists queued inputs with the reply, in ID order.
            vm.updateActiveSessionRunIDs(known == "alone" ? ["a-waiting"] : ["a-waiting", "z-reply"])
            if known == "followed" { vm.pendingRuns = ["z-reply"] }
            if known == "started" { vm.acceptLiveRunSequence(runID: "z-reply", sequence: 1) }
            vm.abort()
        }
        await waitForObservedState { !vm.isAborting }

        #expect(await transport.calls.abortedRunIds == (known == "alone" ? [] : ["z-reply"]))
        if known == "off page" {
            #expect(await transport.calls.historyInputRunIDs.last == ["a-waiting", "z-reply"])
        }
    }

    @Test func `abort requests do not clear pending until aborted event`() async throws {
        let sessionId = "sess-main"
        let history = historyPayload(sessionId: sessionId)
        let (transport, vm) = try await bootstrapped(makeViewModel(
            historyResponses: [history, history],
            sendMessageStatus: "pending"), sessionId: sessionId)

        let send = try #require(await sendUserMessage(vm))
        await send.value
        #expect(await MainActor.run { vm.pendingRunCount == 1 })

        let runId = try await waitForLastSentRunId(transport)
        await MainActor.run { vm.abort() }

        await transport.waitForState { $0.abortedRunIds.count >= 1 }
        #expect(await transport.calls.abortedRunIds == [runId])

        // Pending remains until the gateway broadcasts an aborted/final chat event.
        #expect(await MainActor.run { vm.pendingRunCount } == 1)

        let finalRefresh = await vm.handleTransportEvent(
            .chat(
                OpenClawChatEventPayload(
                    runId: runId,
                    sessionKey: "main",
                    state: "aborted",
                    message: nil,
                    errorMessage: nil)))

        await finalRefresh?.value
        #expect(await MainActor.run { vm.pendingRunCount == 0 })
    }
}

@Suite(.serialized)
struct ChatViewModelSessionManagementTests {
    @Test @MainActor func `session list organizer orders pinned first with key tiebreak`() {
        let organized = OpenClawChatSessionListOrganizer.organize([
            sessionEntry(key: "c-tie", updatedAt: 100),
            sessionEntry(key: "a-tie", updatedAt: 100),
            sessionEntry(key: "recent", updatedAt: 500),
            sessionEntry(key: "pinned-old", updatedAt: 10, pinned: true, pinnedAt: 1),
            sessionEntry(key: "pinned-new", updatedAt: 5, pinned: true, pinnedAt: 2),
        ])
        #expect(organized.map(\.key) == ["pinned-new", "pinned-old", "recent", "a-tie", "c-tie"])
    }

    @Test @MainActor func `session list organizer filters across display fields`() {
        let sessions = [
            sessionEntry(key: "agent:main:topic-a", updatedAt: 2, displayName: "Trip planning"),
            sessionEntry(key: "agent:main:topic-b", updatedAt: 1, displayName: "Groceries"),
            sessionEntry(key: "agent:main:trip-notes", updatedAt: 3, displayName: "Notes"),
        ]
        let matched = OpenClawChatSessionListOrganizer.filter(sessions, search: "TRIP")
        #expect(matched.map(\.key) == ["agent:main:topic-a", "agent:main:trip-notes"])
        #expect(OpenClawChatSessionListOrganizer.filter(sessions, search: "  ") == sessions)
    }

    @Test func `pin patches transport and reorders optimistically`() async {
        let initial = sessionsResponse([
            sessionEntry(key: "agent:main:topic-a", updatedAt: 200),
            sessionEntry(key: "agent:main:topic-b", updatedAt: 100),
        ])
        let pinned = sessionsResponse([
            sessionEntry(key: "agent:main:topic-b", updatedAt: 100, pinned: true, pinnedAt: 300),
            sessionEntry(key: "agent:main:topic-a", updatedAt: 200),
        ])
        let (transport, vm) = await makeViewModel(
            sessionsResponses: [initial, pinned])

        await MainActor.run { vm.refreshSessions() }
        await waitForObservedState { vm.sessions.count >= 2 }
        #expect(await MainActor.run { vm.sessions.map(\.key) } == ["agent:main:topic-a", "agent:main:topic-b"])

        await MainActor.run { vm.setSessionPinned(key: "agent:main:topic-b", pinned: true) }
        // Optimistic reorder happens before the transport call settles.
        #expect(await MainActor.run { vm.sessions.first?.key } == "agent:main:topic-b")

        await transport.waitForState { $0.pinnedChanges.count >= 1 }
        let changes = await transport.calls.pinnedChanges
        #expect(changes.count == 1 && changes[0].key == "agent:main:topic-b" && changes[0].pinned)
        // The server timestamp distinguishes the refresh from the optimistic pin.
        await waitForObservedState { vm.sessions.first?.pinnedAt == 300 }
        #expect(await MainActor.run { vm.sessions.first?.isPinned == true })
    }

    @Test func `rename patches label optimistically and reverts on failure`() async {
        let initial = sessionsResponse([
            sessionEntry(key: "agent:main:topic-a", updatedAt: 200, displayName: "Old name"),
        ])
        // The post-rename refresh must return the renamed row; otherwise the
        // refetch legitimately repaints the old name and races the assertions.
        let renamed = sessionsResponse([
            sessionEntry(
                key: "agent:main:topic-a",
                updatedAt: 201,
                displayName: "Trip planning",
                label: "Trip planning"),
        ])
        let (transport, vm) = await makeViewModel(
            sessionsResponses: [initial, renamed],
            renameSessionHook: { _, label in
                if label == "Bad name" {
                    throw NSError(domain: "test", code: 1, userInfo: [NSLocalizedDescriptionKey: "rename failed"])
                }
            })

        await MainActor.run { vm.refreshSessions() }
        await waitForObservedState { !vm.sessions.isEmpty }

        await MainActor.run { vm.renameSession(key: "agent:main:topic-a", label: " Trip planning ") }
        #expect(await MainActor.run { vm.sessions.first?.displayName } == "Trip planning")
        await transport.waitForState { $0.renamedLabelsByKey.count >= 1 }
        let renames = await transport.calls.renamedLabelsByKey
        #expect(renames.count == 1 && renames[0].label == "Trip planning")
        // The server timestamp proves the refresh settled before the failing rename.
        await waitForObservedState { vm.sessions.first?.updatedAt == 201 }
        #expect(await transport.calls.listSessionsQueries.count >= 2)

        await MainActor.run { vm.renameSession(key: "agent:main:topic-a", label: "Bad name") }
        // The failure path reverts the row and publishes the error in one MainActor step.
        await waitForObservedState { vm.errorText != nil }
        #expect(await MainActor.run { vm.sessions.first?.displayName } == "Trip planning")
        #expect(await MainActor.run { vm.errorText } == "Couldn’t update this chat.")
    }

    @Test(arguments: [true, false], [true, false])
    @MainActor func `archiving only requests navigation after the current chat is archived`(
        isCurrent: Bool,
        refused: Bool) async
    {
        for batch in [false, true] {
            let transport = TestChatTransport(
                historyResponses: [],
                setSessionArchivedHook: { key, archived in
                    #expect(key == "agent:main:side")
                    #expect(archived)
                    if refused { throw OpenClawChatTransportSendError.notDispatched }
                })
            let originalKey = isCurrent ? "agent:main:side" : "agent:main:topic"
            let model = OpenClawChatViewModel(sessionKey: originalKey, transport: transport)
            defer { model.detachTransport() }
            let side = sessionEntry(key: "agent:main:side", sessionId: "side-session")
            model.sessions = [side]
            var archivedCount = 0
            model.onCurrentSessionArchived = { archivedCount += 1 }
            if batch {
                let result = await model.performSessionBatch(sessions: [side], action: .archive)
                #expect(result.succeededKeys == (refused ? [] : [side.key]))
            } else {
                #expect(await model.setSessionArchived(side, archived: true)?.value == !refused)
            }
            #expect(model.sessions.contains { $0.key == side.key } == refused)
            #expect(archivedCount == (isCurrent && !refused ? 1 : 0))
            #expect(model.sessionKey == (isCurrent && !refused ? model.resolvedMainSessionKey : originalKey))
        }
    }

    @Test(arguments: [false, true])
    @MainActor func `a late archive reply leaves the chat opened after it alone`(isSameAgent: Bool) async {
        var openedSessions: [String] = []
        var archivedCount = 0
        let model = OpenClawChatViewModel(
            sessionKey: "agent:main:side",
            transport: TestChatTransport(historyResponses: []),
            onSessionChanged: { openedSessions.append($0) })
        defer { model.detachTransport() }
        model.onCurrentSessionArchived = { archivedCount += 1 }
        let side = sessionEntry(key: "agent:main:side", sessionId: "side-session")
        model.sessions = [side]
        let archive = model.setSessionArchived(side, archived: true)
        if isSameAgent {
            model.pendingCachedSelection = ("agent:main:next", Task {})
        } else {
            model.detachTransport()
        }
        #expect(await archive?.value == true)
        #expect(model.sessionKey == side.key)
        #expect(model.pendingCachedSelection?.key == (isSameAgent ? "agent:main:next" : nil))
        #expect(openedSessions.isEmpty)
        #expect(archivedCount == 0)
    }

    @Test @MainActor func `a failed chat rename keeps newer run activity`() async {
        let transport = TestChatTransport(
            historyResponses: [],
            renameSessionHook: { _, _ in throw OpenClawChatTransportSendError.notDispatched })
        let model = OpenClawChatViewModel(sessionKey: "agent:main:topic", transport: transport)
        defer { model.detachTransport() }
        let key = model.sessionKey
        model.sessions = [sessionEntry(
            key: key,
            displayName: "Original",
            hasActiveRun: true,
            activeRunIds: ["run"])]
        model.renameSession(key: key, label: "Proposed")
        model.handleTransportEvent(.sessionObserver(.init(
            sessionkey: key, runid: "run", revision: 1, updatedat: 2, headline: "Checking", health: .onTrack)))
        #expect(model.activeSessionEntry()?.observerDigest?.revision == 1)

        await waitForObservedState { model.errorText != nil }
        #expect(model.activeSessionEntry()?.displayName == "Original")
        #expect(model.activeSessionEntry()?.observerDigest?.revision == 1)
    }

    @Test func `archive removes the session from the active list`() async {
        let archivedSession = sessionEntry(
            key: "agent:main:topic-b",
            updatedAt: 100,
            sessionId: "session-topic-b")
        let initial = sessionsResponse([
            sessionEntry(key: "agent:main:topic-a", updatedAt: 200),
            archivedSession,
        ])
        let afterArchive = sessionsResponse([
            sessionEntry(key: "agent:main:topic-a", updatedAt: 200),
        ])
        let (transport, vm) = await makeViewModel(
            sessionsResponses: [initial, afterArchive])

        await MainActor.run { vm.refreshSessions() }
        await waitForObservedState { vm.sessions.count >= 2 }
        #expect(await MainActor.run { vm.sessions.count == 2 })

        await MainActor.run { vm.setSessionArchived(archivedSession, archived: true) }
        #expect(await MainActor.run { vm.sessions.map(\.key) } == ["agent:main:topic-a"])
        await transport.waitForState { $0.archivedChanges.count >= 1 }
        let changes = await transport.calls.archivedChanges
        #expect(changes.count == 1 &&
            changes[0].key == "agent:main:topic-b" &&
            changes[0].expectedSessionID == "session-topic-b" &&
            changes[0].archived)
    }

    @Test func `fetchSessionList sends search and archived to the server`() async {
        let archivedEntry = sessionEntry(key: "agent:main:old", updatedAt: 10, archived: true)
        let (transport, vm) = await makeViewModel(
            listSessionsHook: { query in
                query.archived == true ? sessionsResponse([archivedEntry]) : nil
            })

        let archivedRows = await vm.fetchSessionList(search: nil, archived: true)
        #expect(archivedRows.map(\.key) == ["agent:main:old"])

        _ = await vm.fetchSessionList(search: "  trip  ", archived: false)
        let queries = await transport.calls.listSessionsQueries
        #expect(queries.contains(TestSessionListQuery(limit: 200, search: nil, archived: true)))
        #expect(queries.contains(TestSessionListQuery(limit: 200, search: "trip", archived: false)))
    }

    @Test func `an archived chat can be restored and nothing is deleted`() async {
        let chat = sessionEntry(key: "agent:main:topic-b", updatedAt: 100, sessionId: "session-topic-b")
        let main = sessionEntry(key: "agent:main:topic-a", updatedAt: 200)
        let (transport, vm) = await makeViewModel(
            sessionsResponses: [
                sessionsResponse([main, chat]),
                sessionsResponse([main]),
                sessionsResponse([main, chat]),
            ])

        await MainActor.run { vm.refreshSessions() }
        await waitForObservedState { vm.sessions.count >= 2 }

        await MainActor.run { vm.setSessionArchived(chat, archived: true) }
        #expect(await MainActor.run { vm.sessions.map(\.key) } == ["agent:main:topic-a"])
        await transport.waitForState { $0.archivedChanges.count >= 1 }

        let archived = sessionEntry(key: chat.key, updatedAt: 100, sessionId: "session-topic-b", archived: true)
        #expect(await vm.restoreSession(archived))
        await waitForObservedState { vm.sessions.contains { $0.key == chat.key } }
        let changes = await transport.calls.archivedChanges
        #expect(changes.map(\.key) == [chat.key, chat.key])
        #expect(changes.map(\.archived) == [true, false])
        #expect(changes.allSatisfy { $0.expectedSessionID == "session-topic-b" })
    }

    @Test func `restore session only reports success when the patch lands`() async {
        let (transport, vm) = await makeViewModel(
            setSessionArchivedHook: { key, archived in
                if !archived, key == "agent:main:broken" {
                    throw NSError(domain: "test", code: 9, userInfo: [NSLocalizedDescriptionKey: "restore failed"])
                }
            })

        let restored = await vm.restoreSession(sessionEntry(
            key: "agent:main:old",
            sessionId: "session-old",
            archived: true))
        #expect(restored)
        let failed = await vm.restoreSession(sessionEntry(
            key: "agent:main:broken",
            sessionId: "session-broken",
            archived: true))
        #expect(!failed)
        #expect(await MainActor.run { vm.errorText } == "Couldn’t restore this chat.")
        let changes = await transport.calls.archivedChanges
        #expect(changes.map(\.key) == ["agent:main:old", "agent:main:broken"])
        #expect(changes.map(\.expectedSessionID) == ["session-old", "session-broken"])
        #expect(changes.allSatisfy { !$0.archived })
    }

    @Test func `fetchSessionList falls back to local filtering when the server is unreachable`() async {
        let cached = sessionsResponse([
            sessionEntry(key: "agent:main:topic-a", updatedAt: 2, displayName: "Trip planning"),
            sessionEntry(key: "agent:main:topic-b", updatedAt: 1, displayName: "Groceries"),
        ])
        let (_, vm) = await makeViewModel(
            sessionsResponses: [cached],
            listSessionsHook: { query in
                if query.search != nil || query.archived == true {
                    throw NSError(domain: "test", code: 7, userInfo: [NSLocalizedDescriptionKey: "offline"])
                }
                return nil
            })

        await MainActor.run { vm.refreshSessions() }
        await waitForObservedState { vm.sessions.count >= 2 }
        #expect(await MainActor.run { vm.sessions.count == 2 })

        let filtered = await vm.fetchSessionList(search: "trip", archived: false)
        #expect(filtered.map(\.key) == ["agent:main:topic-a"])
        // Archived rows only exist server-side; offline archived mode is empty.
        let archivedRows = await vm.fetchSessionList(search: nil, archived: true)
        #expect(archivedRows.isEmpty)
    }
}

struct ChatRunTelemetryObservationTests {
    @Test @MainActor func `a selected run keeps the working identity stable across snapshot invalidations`() {
        let vm = OpenClawChatViewModel(sessionKey: "main", transport: TestChatTransport(historyResponses: []))
        defer { vm.detachTransport() }
        vm.updateActiveSessionRunIDs(["run"])
        let changed = Mutex(false)
        withObservationTracking {
            _ = vm.workingIndicatorIdentity
        } onChange: {
            changed.withLock { $0 = true }
        }

        vm.invalidateRunSnapshots()
        #expect(!changed.withLock { $0 })
        vm.retireTerminalRun("run")
        #expect(changed.withLock { $0 })
    }

    @Test @MainActor func `token updates do not invalidate run lifecycle`() {
        final class Fired: @unchecked Sendable { var count = 0 }
        let vm = OpenClawChatViewModel(sessionKey: "main", transport: TestChatTransport(historyResponses: []))
        vm.updateActiveSessionRunIDs(["telemetry-run"])
        #expect(vm.acceptLiveRunSequence(runID: "telemetry-run", sequence: 1, outputTokens: 1))
        let lifecycle = Fired()
        let tokens = Fired()
        withObservationTracking {
            _ = vm.hasBlockingRunActivity
            _ = vm.workingIndicatorIdentity
            _ = vm.liveUsageRunID
        } onChange: { lifecycle.count += 1 }
        withObservationTracking { _ = vm.liveRunOutputTokens } onChange: { tokens.count += 1 }
        #expect(vm.acceptLiveRunSequence(runID: "telemetry-run", sequence: 2, outputTokens: 20))
        #expect(lifecycle.count == 0)
        #expect(tokens.count == 1)
        #expect(vm.liveRunOutputTokens == 20)
        #expect(vm.acceptLiveRunSequence(runID: "telemetry-run", sequence: 3))
        #expect(lifecycle.count == 0)
        vm.retireTerminalRun("telemetry-run")
        #expect(lifecycle.count == 1)
        #expect(!vm.hasBlockingRunActivity)
        #expect(vm.liveUsageRunID == nil)
    }

    @Test @MainActor func `first usage and assistant text leave transcript run membership unchanged`() {
        let vm = OpenClawChatViewModel(sessionKey: "main", transport: TestChatTransport(historyResponses: []))
        defer { vm.detachTransport() }
        vm.adoptRun(runId: "run", bufferedText: "Starting")
        let changed = Mutex(false)
        withObservationTracking {
            _ = vm.liveLocalRunIDs
        } onChange: {
            changed.withLock { $0 = true }
        }

        #expect(vm.acceptLiveRunSequence(runID: "run", sequence: 1, outputTokens: 2))
        vm.handleTransportEvent(.agent(.init(
            runId: "run", seq: 2, stream: "assistant", ts: 2, data: ["text": .init("Answer")])))
        #expect(vm.liveRunOutputTokens == 2)
        #expect(vm.streamingAssistantText == "Answer")
        #expect(!changed.withLock { $0 })
        vm.retireTerminalRun("run")
        #expect(changed.withLock { $0 })
    }
}

struct ChatHistoryObservationTests {
    @Test @MainActor func `live narration only wakes readers for accepted items`() throws {
        let model = OpenClawChatViewModel(sessionKey: "main", transport: TestChatTransport(historyResponses: []))
        defer { model.detachTransport() }
        model.adoptRun(runId: "run", bufferedText: "")
        func item(_ sequence: Int, _ phase: String, _ text: String) {
            model.handleTransportEvent(.agent(.init(
                runId: "run", seq: sequence, stream: "item", ts: sequence, data: [
                    "kind": .init("preamble"), "itemId": .init("step"), "phase": .init(phase),
                    "progressText": .init(text),
                ])))
        }
        item(2, "end", "Reading")
        let id = try #require(model.transcriptMessages.first?.id)
        let changed = Mutex(false)
        withObservationTracking {
            _ = model.transcriptMessages
            _ = model.timelineRevision
        } onChange: { changed.withLock { $0 = true } }
        item(1, "end", "Stale")
        item(3, "update", "Partial")
        #expect(!changed.withLock { $0 })
        #expect(model.transcriptMessages.map(\.rawText) == ["Reading"])
        item(4, "end", "Checked")
        #expect(changed.withLock { $0 })
        #expect(model.transcriptMessages.map(\.id) == [id])
        #expect(model.transcriptMessages.map(\.rawText) == ["Checked"])
        model.appendMessage(.init(role: "user", content: [.init(type: "text", text: "Next")], timestamp: 5))
        #expect(model.transcriptMessages.map(\.rawText) == ["Checked", "Next"])
        item(5, "end", "")
        #expect(model.transcriptMessages.map(\.rawText) == ["Next"])
    }

    @Test(arguments: [false, true]) @MainActor
    func `unchanged history does not invalidate transcript`(hasNarration: Bool) {
        final class Fired: @unchecked Sendable { var count = 0 }
        let vm = OpenClawChatViewModel(sessionKey: "main", transport: TestChatTransport(historyResponses: []))
        defer { vm.detachTransport() }
        let message = OpenClawChatMessage(
            id: UUID(), role: "user",
            content: [.init(type: "text", text: "Question", mimeType: nil, fileName: nil, content: nil)],
            timestamp: 1)
        vm.replaceMessages([message])
        if hasNarration {
            vm.pendingRuns.insert("narration-run")
            vm.handleAgentNarration(OpenClawAgentEventPayload(
                runId: "narration-run", seq: 1, stream: "item", ts: 2,
                data: [
                    "kind": AnyCodable("preamble"),
                    "itemId": AnyCodable("item"),
                    "phase": AnyCodable("end"),
                    "progressText": AnyCodable("Checking"),
                ]))
        }
        let before = vm.transcriptMessages
        let observed = Fired()
        withObservationTracking {
            _ = vm.transcriptMessages
        } onChange: { observed.count += 1 }
        vm.replaceMessages([message])
        #expect(observed.count == 0)
        #expect(vm.transcriptMessages == before)
        // Actual settlement still retires narration and invalidates its visible projection.
        if hasNarration {
            vm.replaceMessages([message], narrationSettled: true)
            #expect(observed.count == 1)
            #expect(vm.transcriptMessages == [message])
        } else {
            vm.replaceMessages([])
            #expect(observed.count == 1)
            #expect(vm.transcriptMessages.isEmpty)
        }
    }
}

struct ChatStreamPresentationTests {
    @Test @MainActor func `durable final retires a lagging stream only for its own new answer`() {
        let vm = OpenClawChatViewModel(sessionKey: "main", transport: TestChatTransport(historyResponses: []))
        defer { vm.detachTransport() }
        func message(_ text: String, run: String, phase: String = "final_answer") -> OpenClawChatMessage {
            OpenClawChatMessage(
                role: "assistant",
                content: [.init(type: "text", text: text)],
                timestamp: 1,
                transcriptRunID: run,
                phase: phase)
        }
        let prior = message("Answer complete", run: "run")
        let user = OpenClawChatMessage(role: "user", content: [.init(type: "text", text: "Again")], timestamp: 2)
        vm.replaceMessages([prior, user])
        vm.adoptRun(runId: "run", bufferedText: "Answer")
        #expect(vm.liveAssistantTextShape == "Answer")
        let other = message("Answer complete", run: "other")
        vm.replaceMessages([prior, user, other])
        #expect(vm.liveAssistantTextShape == "Answer")
        let commentary = message("Answer complete", run: "run", phase: "commentary")
        vm.replaceMessages([prior, user, other, commentary])
        #expect(vm.liveAssistantTextShape == "Answer")
        let prepended = message("Answer complete", run: "run")
        vm.replaceMessages([prepended, prior, user, other, commentary])
        #expect(vm.liveAssistantTextShape == "Answer")
        let final = message("Answer complete", run: "run")
        vm.replaceMessages([prepended, prior, user, other, commentary, final])
        // The display pacer has not caught up: text equality cannot retire this copy.
        #expect(vm.streamingAssistantText == "Answer")
        #expect(vm.liveAssistantTextShape == nil)
        vm.updateStreamingAssistantText("Different follow-up", runID: "run")
        if let scheduledID = vm.streamPacing.scheduledID {
            vm.flushStreamingAssistantDisplay(scheduledID: scheduledID)
        }
        #expect(vm.liveAssistantTextShape == "Different follow-up")
        vm.updateStreamingAssistantText(nil)
        vm.updateStreamingAssistantText("Answer", runID: "run")
        #expect(vm.liveAssistantTextShape == "Answer")
    }

    @Test @MainActor func `revised owned final retires its source once before matching delta`() {
        let vm = OpenClawChatViewModel(sessionKey: "main", transport: TestChatTransport(historyResponses: []))
        defer { vm.detachTransport() }
        let user = OpenClawChatMessage(role: "user", content: [.init(type: "text", text: "Go")], timestamp: 1)
        vm.replaceMessages([user])
        vm.adoptRun(runId: "run", bufferedText: "Original draft")
        let final = OpenClawChatMessage(
            role: "assistant",
            content: [.init(type: "text", text: "Revised answer")],
            timestamp: 2,
            transcriptRunID: "run",
            phase: "final_answer")
        vm.replaceMessages([user, final])
        #expect(vm.streamingAssistantText == "Original draft")
        #expect(vm.liveAssistantTextShape == nil)
        vm.updateStreamingAssistantText("Revised answer", runID: "run")
        if let id = vm.streamPacing.scheduledID { vm.flushStreamingAssistantDisplay(scheduledID: id) }
        #expect(vm.liveAssistantTextShape == nil)
        vm.updateStreamingAssistantText("Distinct follow-up", runID: "run")
        if let id = vm.streamPacing.scheduledID { vm.flushStreamingAssistantDisplay(scheduledID: id) }
        #expect(vm.liveAssistantTextShape == "Distinct follow-up")
        let tool = OpenClawChatMessage(role: "toolResult", content: [], timestamp: 3)
        vm.replaceMessages([user, final, tool])
        #expect(vm.liveAssistantTextShape == "Distinct follow-up")
    }

    @Test @MainActor func `paced words do not invalidate transcript shape or timeline`() throws {
        final class Fired: @unchecked Sendable { var count = 0 }
        let vm = OpenClawChatViewModel(sessionKey: "main", transport: TestChatTransport(historyResponses: []))
        defer { vm.detachTransport() }
        vm.updateStreamingAssistantText("First")
        let before = vm.timelineRevision
        let transcript = Fired()
        let bubble = Fired()
        withObservationTracking {
            _ = vm.liveAssistantTextShape
            _ = vm.hasStreamingAssistantText
            _ = vm.timelineRevision
        } onChange: { transcript.count += 1 }
        withObservationTracking { _ = vm.displayedStreamingAssistantText } onChange: { bubble.count += 1 }
        vm.updateStreamingAssistantText("First second")
        vm.updateStreamingAssistantText("First second third")
        #expect(vm.streamingAssistantText == "First second third")
        #expect(vm.displayedStreamingAssistantText == "First")
        #expect(bubble.count == 0)
        try vm.flushStreamingAssistantDisplay(scheduledID: #require(vm.streamPacing.scheduledID))
        #expect(vm.displayedStreamingAssistantText == "First second third")
        #expect(bubble.count == 1)
        #expect(transcript.count == 0)
        #expect(vm.timelineRevision == before)
        // The transcript hides the bubble on a clear; emptied in its own scope, the bubble laid out
        // at zero before the transcript changed and collapsed it.
        let cleared = Fired()
        withObservationTracking { _ = vm.displayedStreamingAssistantText } onChange: { cleared.count += 1 }
        vm.updateStreamingAssistantText(nil)
        #expect(transcript.count == 1)
        #expect(vm.liveAssistantTextShape == nil)
        #expect(cleared.count == 0)
    }

    @Test @MainActor func `retired callback cannot publish old or new session text`() throws {
        let vm = OpenClawChatViewModel(sessionKey: "main", transport: TestChatTransport(historyResponses: []))
        defer { vm.detachTransport() }
        vm.updateStreamingAssistantText("Old first")
        vm.updateStreamingAssistantText("Old queued")
        let retired = try #require(vm.streamPacing.scheduledID)
        vm.clearStreamingActivity()
        vm.updateStreamingAssistantText("New first")
        vm.updateStreamingAssistantText("New queued")
        let current = try #require(vm.streamPacing.scheduledID)
        vm.flushStreamingAssistantDisplay(scheduledID: retired)
        #expect(vm.displayedStreamingAssistantText == "New first")
        #expect(vm.streamPacing.scheduledID == current)
        vm.flushStreamingAssistantDisplay(scheduledID: current)
        #expect(vm.displayedStreamingAssistantText == "New queued")
    }

    @Test @MainActor func `visibility changes invalidate shape and durable history suppresses live duplicates`() throws {
        final class Fired: @unchecked Sendable { var count = 0 }
        let vm = OpenClawChatViewModel(sessionKey: "main", transport: TestChatTransport(historyResponses: []))
        defer { vm.detachTransport() }
        vm.updateStreamingAssistantText(" ")
        let transcript = Fired()
        withObservationTracking { _ = vm.liveAssistantTextShape } onChange: { transcript.count += 1 }
        vm.updateStreamingAssistantText("Ready")
        try vm.flushStreamingAssistantDisplay(scheduledID: #require(vm.streamPacing.scheduledID))
        #expect(transcript.count == 1)
        vm.replaceMessages([OpenClawChatMessage(
            role: "assistant", content: [.init(type: "text", text: "Ready")], timestamp: 1)])
        #expect(vm.liveAssistantTextShape == nil)
        let restored = Fired()
        withObservationTracking { _ = vm.liveAssistantTextShape } onChange: { restored.count += 1 }
        vm.updateStreamingAssistantText("Ready now")
        try vm.flushStreamingAssistantDisplay(scheduledID: #require(vm.streamPacing.scheduledID))
        #expect(vm.displayedStreamingAssistantText == "Ready now")
        #expect(restored.count == 1)
    }
}

private actor HistoryDeltaScript {
    var step = 0
    var resetNext = false
    var requests: [OpenClawChatGatewayRequest] = []
    var responseBytes = 0

    func bytesRead() -> Int {
        self.responseBytes
    }

    func advance(to step: Int) {
        self.step = step
    }

    func reset() {
        self.resetNext = true
    }

    func snapshot() -> [OpenClawChatGatewayRequest] {
        self.requests
    }

    func read(
        sessionKey: String,
        cursor: String?) throws -> OpenClawChatHistoryPayload
    {
        self.requests.append(OpenClawChatGatewayRequests.history(
            sessionKey: sessionKey,
            agentID: nil,
            cursor: cursor,
            maxBytes: cursor == nil ? nil : 256 * 1024))
        if cursor != nil, self.resetNext {
            self.resetNext = false
            return try JSONDecoder().decode(
                OpenClawChatHistoryPayload.self,
                from: Data(#"{"kind":"reset"}"#.utf8))
        }
        let start = cursor.flatMap(Int.init).map { $0 + 1 } ?? 0
        let rows: [AnyCodable] = start <= self.step ? (start...self.step).map { index in
            let message = chatTextMessage(
                role: index == 0 ? "user" : "assistant",
                text: "row-" + String(index),
                timestamp: Double(index + 1))
            var record = message.dictionaryValue ?? [:]
            var metadata = ["id": "message-" + String(index)]
            if index == 0 { metadata["idempotencyKey"] = "script:user" }
            record["__openclaw"] = AnyCodable(metadata)
            let canonical = AnyCodable(record)
            return cursor == nil ? canonical : AnyCodable(["message": canonical.value])
        } : []
        let payload = OpenClawChatHistoryPayload(
            sessionKey: sessionKey,
            sessionId: cursor == nil ? "script-session" : nil,
            messages: rows,
            thinkingLevel: nil,
            sessionInfo: OpenClawChatSessionInfo(hasActiveRun: self.step < 11),
            kind: cursor == nil ? nil : "delta",
            deltaCursor: String(self.step))
        let data = try JSONEncoder().encode(payload)
        self.responseBytes += data.count
        return try JSONDecoder().decode(OpenClawChatHistoryPayload.self, from: data)
    }
}

private actor HistoryDeltaCache: OpenClawChatTranscriptCache {
    private var canonicalKeys: Set<String> = []
    private var messages: [OpenClawChatMessage] = []
    func loadSessions() async -> [OpenClawChatSessionEntry] {
        []
    }

    func loadTranscript(sessionKey _: String) async -> [OpenClawChatMessage] {
        []
    }

    func storeSessions(_: [OpenClawChatSessionEntry]) async {}
    func storeCanonicalTranscript(
        sessionKey _: String,
        agentID _: String?,
        messages: [OpenClawChatMessage],
        canonicalMessageIdempotencyKeys: Set<String>) async
    {
        self.canonicalKeys = canonicalMessageIdempotencyKeys
        self.messages = messages
    }

    func keys() -> Set<String> {
        self.canonicalKeys
    }

    func rows() -> [OpenClawChatMessage] {
        self.messages
    }
}

struct ChatHistoryDeltaTests {
    @MainActor
    private func fixture() -> (HistoryDeltaScript, OpenClawChatViewModel) {
        let script = HistoryDeltaScript()
        let transport = TestChatTransport(
            historyResponses: [],
            historyCursorHook: { key, cursor in
                try await script.read(
                    sessionKey: key,
                    cursor: cursor)
            })
        let model = OpenClawChatViewModel(
            sessionKey: "main",
            transport: transport)
        return (script, model)
    }

    @Test(arguments: [false, true]) @MainActor
    func `prepared history identity survives publication`(isDelta: Bool) async throws {
        let (script, model) = self.fixture()
        defer { model.detachTransport() }
        #expect(await model.refreshHistoryAfterRun().applied)
        let request = model.beginHistoryRequest()
        await script.advance(to: 1)
        let payload = try await script.read(sessionKey: "main", cursor: isDelta ? "0" : nil)
        let prepared = if isDelta {
            try #require(await OpenClawChatViewModel.decodeHistoryDelta(payload))
        } else {
            await OpenClawChatViewModel.decodeMessages(payload.messages ?? [], activity: payload.activity)
        }
        let message = try #require(prepared.last)
        #expect(model.applyHistoryPayload(
            payload,
            for: request,
            preservingOptimisticLocalMessages: true,
            decodedMessages: prepared))
        #expect(model.messages.last?.id == message.id)
        #expect(model.historyDeltaCursor == "1")
    }

    @Test @MainActor func `busy run uses one page and eleven deltas`() async {
        let (script, model) = self.fixture()
        defer { model.detachTransport() }
        #expect(await model.refreshHistoryAfterRun().applied)
        for step in 1...10 {
            await script.advance(to: step)
            model.handleTransportEvent(.sessionMessage(.init(
                sessionKey: "main",
                message: cacheMessage(
                    role: "assistant",
                    text: "row-" + String(step),
                    timestamp: Double(step + 1)),
                messageId: "message-" + String(step),
                messageSeq: step)))
            model.handleTransportEvent(.sessionsChanged(.init(
                sessionKey: "main",
                phase: "message")))
            await model.historyInvalidationRefresh?.task.value
        }
        await script.advance(to: 11)
        await model.handleTransportEvent(.chat(.init(
            runId: "script-run",
            sessionKey: "main",
            state: "final",
            message: nil,
            errorMessage: nil)))?.value
        let requests = await script.snapshot()
        let full = requests.filter { $0.params["cursor"] == nil }.count
        let delta = requests.count - full
        let bytes = await script.bytesRead()
        print("HISTORY_SCRIPT total=", requests.count, "full=", full, "delta=", delta, "responseBytes=", bytes)
        #expect(full == 1, "Busy run must fetch exactly one full page, not the transcript at every tool step")
        #expect(delta == 11, "Ten persisted tool steps and run end must use incremental history")
        #expect(requests.count == 12)
        #expect(requests.allSatisfy { $0.params["limit"] == nil })
        #expect(requests.dropFirst().allSatisfy { $0.params["maxBytes"]?.intValue == 256 * 1024 })
        let actual = model.messages.flatMap { $0.content.compactMap(\.text) }
        let expected = (0...11).map { "row-" + String($0) }
        #expect(actual == expected)
        #expect(model.sessionId == "script-session")
    }

    @Test(arguments: ["reconnect", "gap", "foreground"])
    @MainActor func `missed messages recover incrementally`(trigger: String) async {
        let (script, model) = self.fixture()
        defer { model.detachTransport() }
        #expect(await model.refreshHistoryAfterRun().applied)
        await script.advance(to: 2)
        switch trigger {
        case "reconnect": await model.handleTransportEvent(.reconnected)?.value
        case "gap": await model.handleTransportEvent(.seqGap)?.value
        default:
            model.resumeFromForeground()
            await waitForObservedState { model.messages.count == 3 }
        }
        let requests = await script.snapshot()
        #expect(requests.count == 2)
        #expect(requests.last?.params["cursor"]?.stringValue == "0")
        #expect(model.messages.flatMap { $0.content.compactMap(\.text) } == ["row-0", "row-1", "row-2"])
        #expect(model.sessionId == "script-session")
    }

    @Test @MainActor func `anchored completion after accepted wait reloads canonical order`() async {
        let calls = AsyncCounter()
        func row(_ text: String, rawSeq: Int, activity: [String: AnyCodable]? = nil) -> AnyCodable {
            var record = assistantText(text, at: Double(rawSeq))
                .dictionaryValue ?? [:]
            var position: [String: AnyCodable] = [
                "source": AnyCodable("history"), "rawSeq": AnyCodable(rawSeq),
            ]
            if let activity { position["activity"] = AnyCodable(activity) }
            record["__openclaw"] = AnyCodable([
                "id": AnyCodable(text), "transcriptPosition": AnyCodable(position),
            ])
            return AnyCodable(record)
        }
        let exec = row("exec", rawSeq: 1)
        let wait = row("wait", rawSeq: 2)
        let completion = row("completion", rawSeq: 3, activity: [
            "afterRawSeq": AnyCodable(1), "scopeId": AnyCodable("nested"), "startOrder": AnyCodable(0),
        ])
        let transport = TestChatTransport(historyResponses: [], historyCursorHook: { _, cursor in
            let call = await calls.increment()
            let rows: [AnyCodable]
            let next: String
            switch call {
            case 1:
                #expect(cursor == nil)
                rows = [exec, wait]
                next = "after-wait"
            case 2:
                #expect(cursor == "after-wait")
                rows = [AnyCodable(["message": completion.value])]
                next = "after-completion"
            case 3:
                #expect(cursor == nil, "Anchored placement must trigger a canonical read")
                rows = [exec, completion, wait]
                next = "after-completion"
            default:
                #expect(cursor == "after-completion")
                rows = []
                next = "after-completion"
            }
            return OpenClawChatHistoryPayload(
                sessionKey: "main", sessionId: cursor == nil ? "history-session" : nil,
                messages: rows, thinkingLevel: nil,
                kind: cursor == nil ? nil : "delta", deltaCursor: next)
        })
        let model = OpenClawChatViewModel(sessionKey: "main", transport: transport)
        defer { model.detachTransport() }
        #expect(await model.refreshHistoryAfterRun().applied)
        #expect(model.historyDeltaCursor == "after-wait")
        #expect(model.messages.flatMap { $0.content.compactMap(\.text) } == ["exec", "wait"])
        #expect(await model.refreshHistoryAfterRun().applied)
        #expect(model.messages.flatMap { $0.content.compactMap(\.text) } == ["exec", "completion", "wait"])
        #expect(await calls.current() == 3, "Initial page, anchored delta, and canonical fallback")
        #expect(model.historyDeltaCursor == "after-completion")
        #expect(await model.refreshHistoryAfterRun().applied)
        #expect(model.messages.flatMap { $0.content.compactMap(\.text) } == ["exec", "completion", "wait"])
    }

    @Test(arguments: [false, true])
    @MainActor func `confirming a send reads only what is new`(resets: Bool) async {
        let (script, model) = self.fixture()
        defer { model.detachTransport() }
        #expect(await model.refreshHistoryAfterRun().applied)
        await script.advance(to: 3)
        if resets { await script.reset() }
        let lease = OpenClawChatTransportRouteLease(
            sendTargetedMessage: { _, _, _, _, _, _ in throw NSError(domain: "unused-send", code: 1) },
            requestHistoryWithReceipts: { sessionKey, _, cursor, _ in
                try await script.read(sessionKey: sessionKey, cursor: cursor)
            })
        await model.refreshHistoriesAfterOutboxFlush(
            targets: [OpenClawChatViewModel.OutboxDeliveryTarget(
                presentationSessionKey: "main",
                deliverySessionKey: "main",
                agentID: nil): ["sent"]],
            routeLease: lease)
        let cursors = await script.snapshot().map { $0.params["cursor"]?.stringValue }
        #expect(cursors == (resets ? [nil, "0", nil] : [nil, "0"]))
        #expect(model.messages.count == 4)
    }

    @Test @MainActor func `reset falls back to canonical page`() async {
        let (script, model) = self.fixture()
        defer { model.detachTransport() }
        #expect(await model.refreshHistoryAfterRun().applied)
        await script.advance(to: 3)
        await script.reset()
        #expect(await model.refreshHistoryAfterRun().applied)
        let requests = await script.snapshot()
        #expect(requests.count == 3)
        guard requests.count == 3 else { return }
        #expect(requests[1].params["cursor"]?.stringValue == "0")
        #expect(requests[2].params["cursor"] == nil)
        #expect(model.messages.count == 4)
    }

    @Test @MainActor func `delta orders missed predecessor before live row`() async {
        let (script, model) = self.fixture()
        defer { model.detachTransport() }
        #expect(await model.refreshHistoryAfterRun().applied)
        model.handleTransportEvent(.sessionMessage(.init(
            sessionKey: "main",
            message: cacheMessage(
                role: "assistant",
                text: "row-2",
                timestamp: 3),
            messageId: "message-2",
            messageSeq: 2)))
        await script.advance(to: 2)
        #expect(await model.refreshHistoryAfterRun().applied)
        #expect(model.messages.flatMap { $0.content.compactMap(\.text) } == ["row-0", "row-1", "row-2"])
        // No new rows is a valid refresh; it must not delete the canonical prefix.
        #expect(await model.refreshHistoryAfterRun().applied)
        #expect(model.messages.count == 3)
    }

    @Test @MainActor func `newer overlapping delta retries after older delta applies`() async throws {
        let script = HistoryDeltaScript()
        let gate = SessionSubscribeGate()
        let calls = AsyncCounter()
        let transport = TestChatTransport(historyResponses: [], historyCursorHook: { key, cursor in
            let payload = try await script.read(sessionKey: key, cursor: cursor)
            if await calls.increment() == 2 { await gate.wait() }
            return payload
        })
        let model = OpenClawChatViewModel(sessionKey: "main", transport: transport)
        defer { model.detachTransport() }
        #expect(await model.refreshHistoryAfterRun().applied)
        let older = model.beginHistoryRequest()
        await script.advance(to: 2)
        let newer = Task { await model.refreshHistoryAfterRun() }
        await gate.waitUntilBlocked()
        await script.advance(to: 1)
        let first = try await script.read(sessionKey: "main", cursor: "0")
        #expect(await model.applyHistoryPayload(
            first,
            for: older,
            preservingOptimisticLocalMessages: true,
            decodedMessages: OpenClawChatViewModel.decodeHistoryDelta(first)))
        await script.advance(to: 2)
        await gate.release()
        #expect(await newer.value.applied)
        #expect(model.historyDeltaCursor == "2")
        #expect(model.messages.flatMap { $0.content.compactMap(\.text) } == ["row-0", "row-1", "row-2"])
        let requests = await script.snapshot()
        #expect(requests.last?.params["cursor"]?.stringValue == "1")
    }

    @Test(arguments: [false, true])
    @MainActor func `malformed delta falls back without skipping a row`(missingMessage: Bool) async {
        let (script, model) = self.fixture()
        defer { model.detachTransport() }
        #expect(await model.refreshHistoryAfterRun().applied)
        let malformed = OpenClawChatHistoryPayload(
            sessionKey: "",
            sessionId: nil,
            messages: [AnyCodable(missingMessage ? [:] : ["message": ["content": []]])],
            thinkingLevel: nil,
            kind: "delta",
            deltaCursor: "broken-tip")
        #expect(await !model.applyHistoryPayload(
            malformed,
            for: model.beginHistoryRequest(),
            preservingOptimisticLocalMessages: true,
            decodedMessages: OpenClawChatViewModel.decodeHistoryDelta(malformed)))
        #expect(model.historyDeltaCursor == "0")
        // Exercise the refresh owner too: the invalid row is not accepted by the wire-to-transcript path.
        let transport = TestChatTransport(historyResponses: [], historyCursorHook: { key, cursor in
            if cursor != nil { return malformed }
            return try await script.read(sessionKey: key, cursor: nil)
        })
        let fallback = OpenClawChatViewModel(sessionKey: "main", transport: transport)
        defer { fallback.detachTransport() }
        #expect(await fallback.refreshHistoryAfterRun().applied)
        await script.advance(to: 1)
        #expect(await fallback.refreshHistoryAfterRun().applied)
        #expect(fallback.historyDeltaCursor == "1")
        #expect(fallback.messages.flatMap { $0.content.compactMap(\.text) } == ["row-0", "row-1"])
    }

    @Test(arguments: [
        #"{"kind":"delta","messages":{},"deltaCursor":"tip"}"#,
        #"{"kind":"delta","messages":[],"deltaCursor":42}"#,
    ])
    @MainActor func `malformed wire delta falls back to canonical history`(json: String) async {
        let script = HistoryDeltaScript()
        let transport = TestChatTransport(historyResponses: [], historyCursorHook: { key, cursor in
            if cursor != nil {
                return try JSONDecoder().decode(OpenClawChatHistoryPayload.self, from: Data(json.utf8))
            }
            return try await script.read(sessionKey: key, cursor: nil)
        })
        let model = OpenClawChatViewModel(sessionKey: "main", transport: transport)
        defer { model.detachTransport() }
        #expect(await model.refreshHistoryAfterRun().applied)
        await script.advance(to: 1)
        #expect(await model.refreshHistoryAfterRun().applied)
        #expect(model.historyDeltaCursor == "1")
        #expect(model.messages.flatMap { $0.content.compactMap(\.text) } == ["row-0", "row-1"])
        let requests = await script.snapshot()
        #expect(requests.count == 2)
        #expect(requests.last?.params["cursor"] == nil)
    }

    @Test(arguments: [0, 2])
    @MainActor func `reset removes canonical rows but retains a pending echo`(rowCount: Int) async {
        let (script, model) = self.fixture()
        defer { model.detachTransport() }
        await script.advance(to: 3)
        #expect(await model.refreshHistoryAfterRun().applied)
        let echo = OpenClawChatMessage(role: "user", content: [.init(type: "text", text: "local")], timestamp: 5)
        model.messages.append(echo)
        model.pendingLocalUserEchoMessageIDsByRunID["pending"] = echo.id
        await script.advance(to: rowCount - 1)
        await script.reset()
        #expect(await model.refreshHistoryAfterRun().applied)
        let expected = (0..<rowCount).map { "row-" + String($0) } + ["local"]
        #expect(model.messages.flatMap { $0.content.compactMap(\.text) } == expected)
        #expect(!model.messages.contains { $0.content.contains { $0.text == "row-3" } })
    }

    @Test @MainActor func `delta cache retains canonical user proof and excludes local echo`() async {
        let script = HistoryDeltaScript()
        let cache = HistoryDeltaCache()
        let transport = TestChatTransport(historyResponses: [], historyCursorHook: { key, cursor in
            try await script.read(sessionKey: key, cursor: cursor)
        })
        let model = OpenClawChatViewModel(sessionKey: "main", transport: transport, transcriptCache: cache)
        defer { model.detachTransport() }
        #expect(await model.refreshHistoryAfterRun().applied)
        let echo = OpenClawChatMessage(
            role: "user",
            content: [.init(type: "text", text: "local")],
            timestamp: 5,
            idempotencyKey: "local:user")
        model.messages.append(echo)
        model.pendingLocalUserEchoMessageIDsByRunID["pending"] = echo.id
        await script.advance(to: 1)
        #expect(await model.refreshHistoryAfterRun().applied)
        await model.pendingCacheWriteTask?.value
        let keys = await cache.keys()
        #expect(keys.contains("script:user"))
        #expect(!keys.contains("local:user"))
    }

    @Test @MainActor func `empty reset removes deleted cached rows`() async {
        let script = HistoryDeltaScript()
        let cache = HistoryDeltaCache()
        let transport = TestChatTransport(historyResponses: [], historyCursorHook: { key, cursor in
            try await script.read(sessionKey: key, cursor: cursor)
        })
        let model = OpenClawChatViewModel(sessionKey: "main", transport: transport, transcriptCache: cache)
        defer { model.detachTransport() }
        await script.advance(to: 3)
        #expect(await model.refreshHistoryAfterRun().applied)
        await model.pendingCacheWriteTask?.value
        #expect(await cache.rows().count == 4)
        await script.advance(to: -1)
        await script.reset()
        #expect(await model.refreshHistoryAfterRun().applied)
        await model.pendingCacheWriteTask?.value
        #expect(model.messages.isEmpty)
        #expect(await cache.rows().isEmpty)
    }

    @Test @MainActor func `route change rejects an in flight old delta`() async throws {
        let (script, model) = self.fixture()
        defer { model.detachTransport() }
        #expect(await model.refreshHistoryAfterRun().applied)
        let stale = model.beginHistoryRequest()
        await script.advance(to: 2)
        let delta = try await script.read(sessionKey: "main", cursor: "0")
        let decoded = await OpenClawChatViewModel.decodeHistoryDelta(delta)
        model.invalidateHistoryCursor()
        #expect(!model.applyHistoryPayload(
            delta,
            for: stale,
            preservingOptimisticLocalMessages: true,
            decodedMessages: decoded))
        #expect(model.historyDeltaCursor == nil)
        #expect(model.messages.count == 1)
    }

    @Test @MainActor func `route change uses canonical page`() async {
        let (script, model) = self.fixture()
        defer { model.detachTransport() }
        #expect(await model.refreshHistoryAfterRun().applied)
        await script.advance(to: 2)
        await model.handleTransportEvent(.routeChanged)?.value
        let requests = await script.snapshot()
        #expect(requests.count == 2)
        #expect(requests.last?.params["cursor"] == nil)
        #expect(model.messages.count == 3)
    }

    @Test func `missing session key is accepted only for cursor responses`() throws {
        let decoder = JSONDecoder()
        let page = Data(#"{"messages":[]}"#.utf8)
        #expect(throws: DecodingError.self) { try decoder.decode(OpenClawChatHistoryPayload.self, from: page) }
        let delta = Data(#"{"kind":"delta","messages":[],"deltaCursor":"tip"}"#.utf8)
        #expect(try decoder.decode(OpenClawChatHistoryPayload.self, from: delta).deltaCursor == "tip")
    }

    @Test @MainActor func `overlapping delta cannot roll back cursor`() async throws {
        let (script, model) = self.fixture()
        defer { model.detachTransport() }
        #expect(await model.refreshHistoryAfterRun().applied)
        let older = model.beginHistoryRequest()
        let newer = model.beginHistoryRequest()
        await script.advance(to: 2)
        let payload = try await script.read(
            sessionKey: "main",
            cursor: "0")
        #expect(await model.applyHistoryPayload(
            payload,
            for: newer,
            preservingOptimisticLocalMessages: true,
            decodedMessages: OpenClawChatViewModel.decodeHistoryDelta(payload)))
        #expect(await !model.applyHistoryPayload(
            payload,
            for: older,
            preservingOptimisticLocalMessages: true,
            decodedMessages: OpenClawChatViewModel.decodeHistoryDelta(payload)))
        #expect(model.messages.count == 3)
        #expect(model.historyDeltaCursor == "2")
    }
}

struct ChatHistoryCoalescingTests {
    @Test @MainActor func `outbox confirmation queues behind canonical route replacement`() async {
        let gate = SessionSubscribeGate()
        let reads = AsyncCounter()
        let confirmations = AsyncCounter()
        let entered = AsyncCounter()
        let before = historyPayload(messages: [
            userText("old question", at: 1),
            assistantText("old answer", at: 2),
        ], deltaCursor: "old-route")
        let transport = TestChatTransport(historyResponses: [], historyCursorHook: { _, _ in
            let count = await reads.increment()
            if count == 2 { await gate.wait() }
            return count == 1 ? before : historyPayload()
        })
        let cache = HistoryDeltaCache()
        let model = OpenClawChatViewModel(sessionKey: "main", transport: transport, transcriptCache: cache)
        defer { model.detachTransport() }
        #expect(await model.refreshHistoryAfterRun().applied)
        let replacement = model.handleTransportEvent(.routeChanged)
        await gate.waitUntilBlocked()
        let lease = OpenClawChatTransportRouteLease(
            sendTargetedMessage: { _, _, _, _, _, _ in throw NSError(domain: "unused-send", code: 1) },
            requestHistoryWithReceipts: { _, _, _, _ in
                _ = await confirmations.increment()
                return historyPayload()
            })
        let confirmation = Task {
            Task { @MainActor in _ = await entered.increment() }
            await model.refreshHistoriesAfterOutboxFlush(
                targets: [.init(presentationSessionKey: "main", deliverySessionKey: "main", agentID: nil): []],
                routeLease: lease)
        }
        await entered.wait { $0 == 1 }
        #expect(await confirmations.current() == 0)
        await gate.release()
        await replacement?.value
        await confirmation.value
        await model.pendingCacheWriteTask?.value
        #expect(await reads.current() == 2)
        #expect(await confirmations.current() == 1)
        #expect(model.messages.isEmpty)
        #expect(await cache.rows().isEmpty)
        #expect(!model.historyRequiresCanonicalReplacement)
    }

    @Test @MainActor func `publication honors replacement captured by the request`() async {
        let cache = HistoryDeltaCache()
        let before = textHistory(userText("old question", at: 1), assistantText("old answer", at: 2))
        let model = OpenClawChatViewModel(
            sessionKey: "main", transport: TestChatTransport(historyResponses: [before]), transcriptCache: cache)
        defer { model.detachTransport() }
        #expect(await model.refreshHistoryAfterRun().applied)
        model.invalidateHistoryCursor(replacingCanonicalHistory: true)
        let request = model.beginHistoryRequest()
        #expect(model.applyHistoryPayload(
            historyPayload(),
            for: request,
            preservingOptimisticLocalMessages: true,
            decodedMessages: []))
        await model.pendingCacheWriteTask?.value
        #expect(model.messages.isEmpty)
        #expect(await cache.rows().isEmpty)
        #expect(!model.historyRequiresCanonicalReplacement)
    }

    @Test(arguments: [false, true])
    @MainActor func `route replacement keeps unconfirmed local users without old canonical anchors`(empty: Bool) async {
        let before = textHistory(userText("old question", at: 1), assistantText("old answer", at: 2))
        let after = historyPayload(messages: empty ? [] : [
            assistantText("replacement", at: 3),
        ])
        let confirmed = textHistory(userText("submitted question", at: 4, idempotencyKey: "local:user"))
        let cache = HistoryDeltaCache()
        let transport = TestChatTransport(historyResponses: [before, after, after, confirmed])
        let model = OpenClawChatViewModel(sessionKey: "main", transport: transport, transcriptCache: cache)
        defer { model.detachTransport() }
        #expect(await model.refreshHistoryAfterRun().applied)
        let local = cacheMessage(role: "user", text: "submitted question", timestamp: 4, idempotencyKey: "local:user")
        model.appendMessage(local)
        model.pendingRuns.insert("local")
        model.pendingLocalUserEchoMessageIDsByRunID["local"] = local.id
        await model.handleTransportEvent(.routeChanged)?.value
        #expect(model.pendingRuns.isEmpty)
        let expected = (empty ? [] : ["replacement"]) + ["submitted question"]
        #expect(model.messages.flatMap { $0.content.compactMap(\.text) } == expected)
        #expect(model.historyRouteLocalUserEchoIDs == [local.id])
        #expect(await model.refreshHistoryAfterRun().applied)
        #expect(model.messages.flatMap { $0.content.compactMap(\.text) } == expected)
        await model.pendingCacheWriteTask?.value
        #expect(await !cache.keys().contains("local:user"))
        #expect(await model.refreshHistoryAfterRun().applied)
        #expect(model.messages.filter { $0.id == local.id }.count == 1)
        #expect(model.historyRouteLocalUserEchoIDs.isEmpty)
    }

    @Test(arguments: [false, true])
    @MainActor func `route replacement removes the previous gateways answered turn and cache`(empty: Bool) async {
        let before = historyPayload(messages: [
            userText("route A question", at: 1),
            assistantText("route A answer", at: 2),
        ], deltaCursor: "route-A")
        let after = historyPayload(messages: empty ? [] : [
            assistantText("route B history", at: 3),
        ], deltaCursor: "route-B")
        let cache = HistoryDeltaCache()
        let transport = TestChatTransport(historyResponses: [before, after])
        let model = OpenClawChatViewModel(sessionKey: "main", transport: transport, transcriptCache: cache)
        defer { model.detachTransport() }
        #expect(await model.refreshHistoryAfterRun().applied)
        await model.pendingCacheWriteTask?.value
        #expect(await cache.rows().count == 2)
        await model.handleTransportEvent(.routeChanged)?.value
        await model.pendingCacheWriteTask?.value
        let expected = empty ? [] : ["route B history"]
        #expect(model.messages.flatMap { $0.content.compactMap(\.text) } == expected)
        #expect(await cache.rows().flatMap { $0.content.compactMap(\.text) } == expected)
        #expect(model.historyDeltaCursor == "route-B")
    }

    @Test @MainActor func `a completed history refresh releases the replaced rows`() async {
        let live = assistantText("Live", at: 2)
        let transport = TestChatTransport(historyResponses: [
            .init(sessionKey: "main", sessionId: "main", messages: [live], thinkingLevel: "off"),
        ])
        let model = OpenClawChatViewModel(sessionKey: "main", transport: transport)
        defer { model.detachTransport() }
        weak var oldDetails: NSString?
        autoreleasepool {
            let detail = NSString(string: UUID().uuidString)
            oldDetails = detail
            let cached = OpenClawChatMessage(
                role: "assistant",
                content: [.init(type: "text", text: "Cached")],
                timestamp: 1,
                details: AnyCodable(detail))
            model.paintCachedTranscript([cached], session: model.currentSessionSnapshot())
        }
        #expect(oldDetails != nil)
        model.load()
        await model.bootstrapTask?.value
        #expect(model.messages.flatMap { $0.content.compactMap(\.text) } == ["Live"])
        #expect(oldDetails == nil)
    }

    @Test @MainActor func `equivalent overlapping refreshes share one wire read and publication`() async {
        let script = HistoryDeltaScript()
        let gate = SessionSubscribeGate()
        let calls = AsyncCounter()
        let entered = AsyncCounter()
        let transport = TestChatTransport(historyResponses: [], historyCursorHook: { key, cursor in
            let payload = try await script.read(sessionKey: key, cursor: cursor)
            if await calls.increment() == 2 { await gate.wait() }
            return payload
        })
        let model = OpenClawChatViewModel(sessionKey: "main", transport: transport)
        defer { model.detachTransport() }
        #expect(await model.refreshHistoryAfterRun().applied)
        await script.advance(to: 1)
        let first = Task { await model.refreshHistoryAfterRun() }
        await gate.waitUntilBlocked()
        let followers = (0..<8).map { _ in
            Task {
                // This MainActor child runs after its parent suspends in the refresh owner.
                Task { @MainActor in _ = await entered.increment() }
                return await model.refreshHistoryAfterRun()
            }
        }
        await entered.wait { $0 == 8 }
        #expect(await calls.current() == 2)
        await gate.release()
        #expect(await first.value.applied)
        for follower in followers {
            #expect(await follower.value.applied)
        }
        #expect(await calls.current() == 2)
        #expect(model.messages.flatMap { $0.content.compactMap(\.text) } == ["row-0", "row-1"])
        #expect(model.historyDeltaCursor == "1")
    }

    @Test @MainActor func `invalidations during a read share one trailing read from accepted cursor`() async {
        let script = HistoryDeltaScript()
        let gate = SessionSubscribeGate()
        let calls = AsyncCounter()
        let entered = AsyncCounter()
        let transport = TestChatTransport(historyResponses: [], historyCursorHook: { key, cursor in
            let payload = try await script.read(sessionKey: key, cursor: cursor)
            if await calls.increment() == 2 { await gate.wait() }
            return payload
        })
        let model = OpenClawChatViewModel(sessionKey: "main", transport: transport)
        defer { model.detachTransport() }
        #expect(await model.refreshHistoryAfterRun().applied)
        await script.advance(to: 1)
        let first = Task { await model.refreshHistoryAfterRun() }
        await gate.waitUntilBlocked()
        model.invalidateHistorySnapshots()
        let followers = (0..<3).map { _ in
            Task {
                Task { @MainActor in _ = await entered.increment() }
                return await model.refreshHistoryAfterRun()
            }
        }
        await entered.wait { $0 == 3 }
        await script.advance(to: 2)
        #expect(await calls.current() == 2)
        await gate.release()
        #expect(await first.value.applied)
        for follower in followers {
            #expect(await follower.value.applied)
        }
        let requests = await script.snapshot()
        #expect(requests.count == 3)
        #expect(requests.last?.params["cursor"]?.stringValue == "1")
        #expect(model.messages.flatMap { $0.content.compactMap(\.text) } == ["row-0", "row-1", "row-2"])
    }

    @Test @MainActor func `route replacement does not wait for an old unresponsive read`() async {
        let script = HistoryDeltaScript()
        let gate = SessionSubscribeGate()
        let calls = AsyncCounter()
        let transport = TestChatTransport(historyResponses: [], historyCursorHook: { key, cursor in
            let payload = try await script.read(sessionKey: key, cursor: cursor)
            if await calls.increment() == 2 { await gate.wait() }
            return payload
        })
        let model = OpenClawChatViewModel(sessionKey: "main", transport: transport)
        defer { model.detachTransport() }
        #expect(await model.refreshHistoryAfterRun().applied)
        await script.advance(to: 1)
        let stale = Task { await model.refreshHistoryAfterRun() }
        await gate.waitUntilBlocked()
        await script.advance(to: 2)
        await model.handleTransportEvent(.routeChanged)?.value
        #expect(model.historyDeltaCursor == "2")
        #expect(await script.snapshot().last?.params["cursor"] == nil)
        await gate.release()
        #expect(await !(stale.value).applied)
        #expect(model.historyDeltaCursor == "2")
    }

    @Test @MainActor func `detach rejects both owner and waiting refresh results`() async {
        let script = HistoryDeltaScript()
        let gate = SessionSubscribeGate()
        let entered = AsyncCounter()
        let transport = TestChatTransport(historyResponses: [], historyCursorHook: { key, cursor in
            let payload = try await script.read(sessionKey: key, cursor: cursor)
            await gate.wait()
            return payload
        })
        let model = OpenClawChatViewModel(sessionKey: "main", transport: transport)
        let first = Task { await model.refreshHistoryAfterRun() }
        await gate.waitUntilBlocked()
        let follower = Task {
            Task { @MainActor in _ = await entered.increment() }
            return await model.refreshHistoryAfterRun()
        }
        await entered.wait { $0 == 1 }
        model.detachTransport()
        await gate.release()
        #expect(await !(first.value).applied)
        #expect(await !(follower.value).applied)
        #expect(model.messages.isEmpty)
        #expect(model.historyDeltaCursor == nil)
    }

    @Test(arguments: [false, true])
    @MainActor func `chat opening retries a retryable access facts refusal`(retryable: Bool) async {
        let calls = AsyncCounter()
        let reply = assistantText("Resumed reply", at: 1)
        let transport = TestChatTransport(
            historyResponses: [historyPayload(messages: [reply])],
            requestHistoryHook: { _ in
                if await calls.increment() == 1 {
                    throw GatewayResponseError(
                        method: "chat.history", code: "UNAVAILABLE",
                        message: "Session access facts are unavailable; retry after session storage is ready.",
                        details: ["retryable": AnyCodable(retryable), "retryAfterMs": AnyCodable(250)])
                }
            })
        let model = OpenClawChatViewModel(sessionKey: "main", transport: transport)
        defer { model.detachTransport() }

        model.load()
        await model.bootstrapTask?.value
        #expect(!model.isLoading)
        #expect(await calls.current() == (retryable ? 2 : 1))
        if retryable {
            #expect(model.messages.contains { $0.content.contains { $0.text == "Resumed reply" } })
            #expect(model.errorText == nil)
        } else {
            #expect(model.messages.isEmpty)
            #expect(model.errorText == "Couldn’t load this chat.")
        }
    }

    @Test(arguments: [
        (NSError(domain: "OpenClawGateway", code: 0, userInfo: [
            NSLocalizedDescriptionKey: "chat.history timed out after 15000ms",
        ]), ChatLoadFailure.Reason.timedOut),
        (URLError(.timedOut) as NSError, .timedOut),
        (NSError(domain: "OpenClawGateway", code: 0, userInfo: [
            NSLocalizedDescriptionKey: "INVALID_REQUEST: session store returned 500",
        ]), .unrecognized),
    ])
    @MainActor func `a failed history read keeps its reason for the empty chat`(
        error: NSError,
        reason: ChatLoadFailure.Reason) async
    {
        let transport = TestChatTransport(historyResponses: [], requestHistoryHook: { _ in throw error })
        let model = OpenClawChatViewModel(sessionKey: "main", transport: transport)
        defer { model.detachTransport() }

        model.load()
        await model.bootstrapTask?.value
        #expect(model.errorText == "Couldn’t load this chat.")
        #expect(model.chatLoadFailure?.errorText == model.errorText)
        #expect(model.chatLoadFailure?.reason == reason)

        // A lost socket keeps the connection's own wording and is not a failed read the card describes.
        let lost = TestChatTransport(historyResponses: [], requestHistoryHook: { _ in
            throw URLError(.networkConnectionLost)
        })
        let disconnected = OpenClawChatViewModel(sessionKey: "main", transport: lost)
        defer { disconnected.detachTransport() }
        disconnected.load()
        await disconnected.bootstrapTask?.value
        #expect(disconnected.errorText == "not connected")
        #expect(disconnected.chatLoadFailure == nil)
    }

    @Test(arguments: [
        (URLError(.cannotConnectToHost) as any Error, false, "not connected"),
        (CancellationError(), false, "not connected"),
        (CancellationError(), true, nil),
        (
            GatewayResponseError(
                method: "chat.history", code: "INVALID_REQUEST", message: "Rejected", details: nil),
            true,
            "Couldn’t load this chat."),
    ] as [(any Error, Bool, String?)])
    @MainActor func `a chat blames its load only while its connection is up`(
        error: any Error, connected: Bool, expected: String?) async
    {
        let refused = AsyncCounter()
        let transport = TestChatTransport(
            historyResponses: [historyPayload(messages: [assistantText("Saved reply", at: 1)])],
            requestHistoryHook: { _ in if await refused.increment() > 1 { throw error } },
            liveConnection: connected)
        let model = OpenClawChatViewModel(sessionKey: "main", transport: transport)
        defer { model.detachTransport() }
        model.load()
        await model.bootstrapTask?.value
        let rows = model.messages.map(\.id)
        #expect(!rows.isEmpty)

        model.refresh()
        await model.bootstrapTask?.value
        #expect(model.errorText == expected)
        #expect(model.messages.map(\.id) == rows)
        #expect(!model.isLoading)
    }

    @Test @MainActor func `bootstrap shares the history owner and reports read failures`() async {
        let gate = SessionSubscribeGate()
        let calls = AsyncCounter()
        let entered = AsyncCounter()
        let transport = TestChatTransport(historyResponses: [], requestHistoryHook: { _ in
            if await calls.increment() == 1 { await gate.wait() }
            throw NSError(domain: "history-test", code: 1, userInfo: [NSLocalizedDescriptionKey: "History unavailable"])
        })
        let model = OpenClawChatViewModel(sessionKey: "main", transport: transport)
        defer { model.detachTransport() }
        model.load()
        await gate.waitUntilBlocked()
        let follower = Task {
            Task { @MainActor in _ = await entered.increment() }
            return await model.refreshHistoryAfterRun()
        }
        await entered.wait { $0 == 1 }
        #expect(await calls.current() == 1)
        await gate.release()
        await model.bootstrapTask?.value
        #expect(await !(follower.value).applied)
        #expect(model.errorText == "Couldn’t load this chat.")
        #expect(!model.isLoading)
    }
}

struct ChatHistoryMutationTests {
    @Test(arguments: [false, true])
    @MainActor func `explicit mutation discards route retained local users from empty history`(compact: Bool) async {
        let before = textHistory(assistantText("old history", at: 1))
        let cache = HistoryDeltaCache()
        let transport = TestChatTransport(historyResponses: [before, historyPayload(), historyPayload()])
        let model = OpenClawChatViewModel(sessionKey: "main", transport: transport, transcriptCache: cache)
        defer { model.detachTransport() }
        #expect(await model.refreshHistoryAfterRun().applied)
        let local = cacheMessage(role: "user", text: "submitted question", timestamp: 2, idempotencyKey: "local:user")
        model.appendMessage(local)
        model.pendingRuns.insert("local")
        model.pendingLocalUserEchoMessageIDsByRunID["local"] = local.id
        await model.handleTransportEvent(.routeChanged)?.value
        #expect(model.messages.map(\.id) == [local.id])
        #expect(model.historyRouteLocalUserEchoIDs == [local.id])
        if compact { await model.performCompact() } else { await model.performReset() }
        await model.bootstrapTask?.value
        await model.pendingCacheWriteTask?.value
        #expect(model.messages.isEmpty)
        #expect(model.historyRouteLocalUserEchoIDs.isEmpty)
        #expect(await cache.rows().isEmpty)
        #expect(await model.refreshHistoryAfterRun().applied)
        #expect(model.messages.isEmpty)
    }

    @Test @MainActor func `route change retains pending reset replacement and clears cached rows`() async {
        let gate = SessionSubscribeGate()
        let calls = AsyncCounter()
        let cache = HistoryDeltaCache()
        let before = textHistory(userText("old question", at: 1), assistantText("old answer", at: 2))
        let transport = TestChatTransport(historyResponses: [], historyCursorHook: { _, _ in
            let call = await calls.increment()
            if call == 2 { await gate.wait() }
            return call == 1 ? before : historyPayload()
        })
        let model = OpenClawChatViewModel(sessionKey: "main", transport: transport, transcriptCache: cache)
        defer { model.detachTransport() }
        model.load()
        await model.bootstrapTask?.value
        await model.pendingCacheWriteTask?.value
        #expect(await cache.rows().count == 2)
        await model.performReset()
        await gate.waitUntilBlocked()
        #expect(model.historyRequiresCanonicalReplacement)
        let recovery = model.handleTransportEvent(.routeChanged)
        await gate.release()
        await recovery?.value
        await model.bootstrapTask?.value
        await model.pendingCacheWriteTask?.value
        #expect(model.messages.isEmpty)
        #expect(await cache.rows().isEmpty)
        #expect(!model.historyRequiresCanonicalReplacement)
    }

    @Test(arguments: [0, 1])
    @MainActor func `manual bootstrap retains session identity across delta history`(step: Int) async {
        let script = HistoryDeltaScript()
        let transport = TestChatTransport(historyResponses: [], historyCursorHook: { key, cursor in
            try await script.read(sessionKey: key, cursor: cursor)
        })
        let model = OpenClawChatViewModel(sessionKey: "main", transport: transport)
        defer { model.detachTransport() }
        model.load()
        await model.bootstrapTask?.value
        #expect(model.sessionId == "script-session")
        await script.advance(to: step)
        model.load()
        await model.bootstrapTask?.value
        #expect(await script.snapshot().last?.params["cursor"]?.stringValue == "0")
        #expect(model.sessionId == "script-session")
        #expect(model.messages.count == step + 1)
    }

    @Test(arguments: [false, true], [false, true])
    @MainActor func `explicit mutation replaces cursorless history and its cache`(
        compact: Bool,
        empty: Bool) async
    {
        let before = textHistory(userText("old question", at: 1), assistantText("old answer", at: 2))
        let after = historyPayload(messages: empty ? [] : [
            assistantText("replacement", at: 3),
        ])
        let cache = HistoryDeltaCache()
        let transport = TestChatTransport(historyResponses: [before, after])
        let model = OpenClawChatViewModel(sessionKey: "main", transport: transport, transcriptCache: cache)
        defer { model.detachTransport() }
        model.load()
        await model.bootstrapTask?.value
        await model.pendingCacheWriteTask?.value
        #expect(await cache.rows().count == 2)
        if compact { await model.performCompact() } else { await model.performReset() }
        await model.bootstrapTask?.value
        await model.pendingCacheWriteTask?.value
        let expected = empty ? [] : ["replacement"]
        #expect(model.messages.flatMap { $0.content.compactMap(\.text) } == expected)
        #expect(await cache.rows().flatMap { $0.content.compactMap(\.text) } == expected)
    }

    @Test @MainActor func `reset fences an outstanding cursorless read`() async {
        let gate = SessionSubscribeGate()
        let calls = AsyncCounter()
        let before = textHistory(userText("old question", at: 1), assistantText("old answer", at: 2))
        let transport = TestChatTransport(historyResponses: [], historyCursorHook: { _, _ in
            let call = await calls.increment()
            if call == 2 { await gate.wait() }
            return call <= 2 ? before : historyPayload()
        })
        let model = OpenClawChatViewModel(sessionKey: "main", transport: transport)
        defer { model.detachTransport() }
        model.load()
        await model.bootstrapTask?.value
        let oldRead = Task { await model.refreshHistoryAfterRun() }
        await gate.waitUntilBlocked()
        await model.performReset()
        // Release the old network read after reset succeeds, regardless of cancellation support.
        await gate.release()
        await model.bootstrapTask?.value
        #expect(await !(oldRead.value).applied)
        #expect(model.messages.isEmpty)
    }
}

#if os(macOS)
struct ChatObscuredStreamPacingTests {
    @Test @MainActor func `covered chat paces live text slower until it is revealed`() {
        _ = NSApplication.shared
        let vm = OpenClawChatViewModel(sessionKey: "main", transport: TestChatTransport(historyResponses: []))
        let window = NSWindow(
            contentRect: NSRect(x: 0, y: 0, width: 480, height: 640),
            styleMask: [.borderless],
            backing: .buffered,
            defer: false)
        window.isReleasedWhenClosed = false
        func content(obscured: Bool) -> some View {
            OpenClawChatView(viewModel: vm, showsComposer: false)
                .environment(\.openClawChatIsObscured, obscured)
        }
        let host = NSHostingView(rootView: content(obscured: true))
        window.contentView = host
        defer {
            vm.detachTransport()
            window.contentView = nil
            window.close()
        }
        host.layoutSubtreeIfNeeded()
        #expect(vm.streamPacing.interval == 0.5)

        host.rootView = content(obscured: false)
        host.layoutSubtreeIfNeeded()
        #expect(vm.streamPacing.interval == 0.15)
    }
}
#endif

private actor TestFlag {
    private var value = false

    func set() {
        self.value = true
    }

    /// Returns whether the flag was set, and clears it.
    func take() -> Bool {
        defer { self.value = false }
        return self.value
    }
}
