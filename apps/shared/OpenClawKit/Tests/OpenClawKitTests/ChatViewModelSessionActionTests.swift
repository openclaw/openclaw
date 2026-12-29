import Foundation
import OpenClawKit
import Testing
@testable import OpenClawChatUI

private func makeSessionActionOutboxDirectory() throws -> URL {
    let directory = FileManager.default.temporaryDirectory
        .appendingPathComponent("chat-session-action-tests-\(UUID().uuidString)", isDirectory: true)
    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    return directory
}

private func sessionActionOutboxCommand(
    id: String,
    text: String) -> OpenClawChatOutboxCommand
{
    OpenClawChatOutboxCommand(
        id: id,
        sessionKey: "main",
        text: text,
        thinking: "off",
        createdAt: Date().timeIntervalSince1970,
        status: .queued,
        retryCount: 0,
        lastError: nil)
}

private actor LegacyForkTransportState {
    var parentKeys: [String] = []

    func record(_ parentKey: String) {
        self.parentKeys.append(parentKey)
    }
}

private final class LegacyForkTransport: @unchecked Sendable, CancellingChatTransportStub {
    let state = LegacyForkTransportState()

    func forkSession(parentKey: String) async throws -> String {
        await self.state.record(parentKey)
        return "legacy-child"
    }

    func requestHealth(timeoutMs _: Int) async throws -> Bool {
        false
    }
}

private actor SessionActionTransportState {
    var forkedParentKeys: [String] = []
    var forkedFromLastCompleted: [Bool] = []
    var rewoundMessages: [(sessionKey: String, entryID: String)] = []
    var forkedMessages: [(sessionKey: String, entryID: String)] = []
    var branchListSessionKeys: [String] = []
    var branchListCallCount = 0
    var switchedBranches: [(sessionKey: String, leafEntryID: String)] = []
    var sentSessionKeys: [String] = []
    var historySessionKeys: [String] = []
    var historyCallCount = 0
    var patchedKeys: [String] = []
    var patchIdentities: [(key: String, expectedSessionID: String?)] = []
    var deletedKeys: [String] = []
    var groupPuts: [[String]] = []
    var createdKeys: [String] = []
    var createdAgentIDs: [String?] = []
    var createdParentKeys: [String?] = []
    var resetSessionKeys: [String] = []
    var sessionListRequestCount = 0

    func recordFork(_ key: String, fromLastCompleted: Bool) {
        self.forkedParentKeys.append(key)
        self.forkedFromLastCompleted.append(fromLastCompleted)
    }

    func recordRewind(sessionKey: String, entryID: String) {
        self.rewoundMessages.append((sessionKey, entryID))
    }

    func recordForkAtMessage(sessionKey: String, entryID: String) {
        self.forkedMessages.append((sessionKey, entryID))
    }

    func recordBranchList(_ sessionKey: String) -> Int {
        self.branchListSessionKeys.append(sessionKey)
        defer { self.branchListCallCount += 1 }
        return self.branchListCallCount
    }

    func recordBranchSwitch(sessionKey: String, leafEntryID: String) {
        self.switchedBranches.append((sessionKey, leafEntryID))
    }

    func recordSend(sessionKey: String) {
        self.sentSessionKeys.append(sessionKey)
    }

    func recordHistory(_ sessionKey: String) -> Int {
        self.historySessionKeys.append(sessionKey)
        defer { self.historyCallCount += 1 }
        return self.historyCallCount
    }

    func recordPatch(_ key: String, expectedSessionID: String?) {
        self.patchedKeys.append(key)
        self.patchIdentities.append((key: key, expectedSessionID: expectedSessionID))
    }

    func recordGroupPut(_ names: [String]) {
        self.groupPuts.append(names)
    }

    func recordDelete(_ key: String) {
        self.deletedKeys.append(key)
    }

    func recordCreate(key: String, agentID: String?, parentKey: String?) -> Int {
        let index = self.createdKeys.count
        self.createdKeys.append(key)
        self.createdAgentIDs.append(agentID)
        self.createdParentKeys.append(parentKey)
        return index
    }

    func recordReset(_ sessionKey: String) {
        self.resetSessionKeys.append(sessionKey)
    }

    func recordSessionListRequest() {
        self.sessionListRequestCount += 1
    }
}

/// Signals the exact suspension point before an action completes, then holds it so
/// navigation can advance deterministically before the stale result resumes.
private struct SessionActionCompletionGate: Sendable {
    private let startedStream: AsyncStream<Void>
    private let startedContinuation: AsyncStream<Void>.Continuation
    private let releaseStream: AsyncStream<Void>
    private let releaseContinuation: AsyncStream<Void>.Continuation

    init() {
        let started = AsyncStream<Void>.makeStream(bufferingPolicy: .bufferingNewest(1))
        self.startedStream = started.stream
        self.startedContinuation = started.continuation
        let release = AsyncStream<Void>.makeStream(bufferingPolicy: .bufferingNewest(1))
        self.releaseStream = release.stream
        self.releaseContinuation = release.continuation
    }

    func suspendCompletion() async {
        self.startedContinuation.yield()
        var iterator = self.releaseStream.makeAsyncIterator()
        _ = await iterator.next()
    }

    func waitUntilStarted() async {
        var iterator = self.startedStream.makeAsyncIterator()
        _ = await iterator.next()
    }

    func release() {
        self.releaseContinuation.yield()
    }
}

private final class SessionActionTransport: @unchecked Sendable, ChatTransportStub {
    private let state = SessionActionTransportState()
    private let createGate: SessionActionCompletionGate?
    private let resetGate: SessionActionCompletionGate?
    private let createFailure: GatewayResponseError?
    private let createIsUnsupported: Bool
    private let directCreateSupported: Bool
    private let forkGate: SessionActionCompletionGate?
    private let rewindGate: SessionActionCompletionGate?
    private let forkAtMessageGate: SessionActionCompletionGate?
    private let branchSwitchGate: SessionActionCompletionGate?
    private let branchListGates: [SessionActionCompletionGate]
    private let rewindEditorText: String?
    private let rewindEditorAttachments: [OpenClawChatEditorAttachment]?
    private let forkAtMessageSessionKey: String
    private let forkAtMessageEditorText: String?
    private let forkAtMessageEditorAttachments: [OpenClawChatEditorAttachment]?
    private let forkAtMessageAttachmentsIncomplete: Bool
    private let branches: [OpenClawChatSessionBranch]
    private let branchListResponses: [[OpenClawChatSessionBranch]]
    private let branchListFailureIndices: Set<Int>
    private let historyGates: [Int: SessionActionCompletionGate]
    private let historyFailureIndices: Set<Int>
    private let sendGate: SessionActionCompletionGate?
    private let sessionListGate: SessionActionCompletionGate?
    private let sendSucceeds: Bool

    init(
        createGate: SessionActionCompletionGate? = nil,
        resetGate: SessionActionCompletionGate? = nil,
        createFailure: GatewayResponseError? = nil,
        createIsUnsupported: Bool = false,
        directCreateSupported: Bool = false,
        forkGate: SessionActionCompletionGate? = nil,
        rewindGate: SessionActionCompletionGate? = nil,
        forkAtMessageGate: SessionActionCompletionGate? = nil,
        branchSwitchGate: SessionActionCompletionGate? = nil,
        branchListGates: [SessionActionCompletionGate] = [],
        rewindEditorText: String? = "rewound draft",
        rewindEditorAttachments: [OpenClawChatEditorAttachment]? = nil,
        forkAtMessageSessionKey: String = "forked-at-message",
        forkAtMessageEditorText: String? = "forked draft",
        forkAtMessageEditorAttachments: [OpenClawChatEditorAttachment]? = nil,
        forkAtMessageAttachmentsIncomplete: Bool = false,
        branches: [OpenClawChatSessionBranch] = [],
        branchListResponses: [[OpenClawChatSessionBranch]] = [],
        branchListFailureIndices: Set<Int> = [],
        historyGates: [Int: SessionActionCompletionGate] = [:],
        historyFailureIndices: Set<Int> = [],
        sendGate: SessionActionCompletionGate? = nil,
        sessionListGate: SessionActionCompletionGate? = nil,
        sendSucceeds: Bool = false)
    {
        self.createGate = createGate
        self.resetGate = resetGate
        self.createFailure = createFailure
        self.createIsUnsupported = createIsUnsupported
        self.directCreateSupported = directCreateSupported
        self.forkGate = forkGate
        self.rewindGate = rewindGate
        self.forkAtMessageGate = forkAtMessageGate
        self.branchSwitchGate = branchSwitchGate
        self.branchListGates = branchListGates
        self.rewindEditorText = rewindEditorText
        self.rewindEditorAttachments = rewindEditorAttachments
        self.forkAtMessageSessionKey = forkAtMessageSessionKey
        self.forkAtMessageEditorText = forkAtMessageEditorText
        self.forkAtMessageEditorAttachments = forkAtMessageEditorAttachments
        self.forkAtMessageAttachmentsIncomplete = forkAtMessageAttachmentsIncomplete
        self.branches = branches
        self.branchListResponses = branchListResponses
        self.branchListFailureIndices = branchListFailureIndices
        self.historyGates = historyGates
        self.historyFailureIndices = historyFailureIndices
        self.sendGate = sendGate
        self.sessionListGate = sessionListGate
        self.sendSucceeds = sendSucceeds
    }

    func requestHistory(sessionKey: String) async throws -> OpenClawChatHistoryPayload {
        let callIndex = await self.state.recordHistory(sessionKey)
        await self.historyGates[callIndex]?.suspendCompletion()
        if self.historyFailureIndices.contains(callIndex) {
            throw NSError(
                domain: "SessionActionTransport",
                code: 2,
                userInfo: [NSLocalizedDescriptionKey: "history unavailable"])
        }
        return OpenClawChatHistoryPayload(
            sessionKey: sessionKey,
            sessionId: "session-\(sessionKey)",
            messages: [],
            thinkingLevel: "off")
    }

    func sendMessage(
        sessionKey: String,
        message _: String,
        thinking _: String,
        idempotencyKey: String,
        attachments _: [OpenClawChatAttachmentPayload]) async throws -> OpenClawChatSendResponse
    {
        await self.state.recordSend(sessionKey: sessionKey)
        await self.sendGate?.suspendCompletion()
        if self.sendSucceeds {
            return OpenClawChatSendResponse(runId: idempotencyKey, status: "accepted")
        }
        throw NSError(domain: "SessionActionTransport", code: 1)
    }

    func forkSession(parentKey: String, fromLastCompleted: Bool) async throws -> String {
        await self.state.recordFork(parentKey, fromLastCompleted: fromLastCompleted)
        await self.forkGate?.suspendCompletion()
        return "forked"
    }

    func rewindSession(
        sessionKey: String,
        entryId: String) async throws -> OpenClawChatRewindResponse
    {
        await self.state.recordRewind(sessionKey: sessionKey, entryID: entryId)
        await self.rewindGate?.suspendCompletion()
        return OpenClawChatRewindResponse(
            editorText: self.rewindEditorText,
            editorAttachments: self.rewindEditorAttachments)
    }

    func forkSessionAtMessage(
        sessionKey: String,
        entryId: String) async throws -> OpenClawChatForkAtMessageResponse
    {
        await self.state.recordForkAtMessage(sessionKey: sessionKey, entryID: entryId)
        await self.forkAtMessageGate?.suspendCompletion()
        return OpenClawChatForkAtMessageResponse(
            sessionKey: self.forkAtMessageSessionKey,
            editorText: self.forkAtMessageEditorText,
            editorAttachments: self.forkAtMessageEditorAttachments,
            editorAttachmentsIncomplete: self.forkAtMessageAttachmentsIncomplete)
    }

    func listSessionBranches(
        sessionKey: String,
        agentID _: String?) async throws -> OpenClawChatSessionBranchesResponse
    {
        let callIndex = await self.state.recordBranchList(sessionKey)
        if self.branchListGates.indices.contains(callIndex) {
            await self.branchListGates[callIndex].suspendCompletion()
        }
        if self.branchListFailureIndices.contains(callIndex) {
            throw NSError(domain: "SessionActionTransport", code: 3)
        }
        let branches = self.branchListResponses.indices.contains(callIndex)
            ? self.branchListResponses[callIndex]
            : self.branches
        return OpenClawChatSessionBranchesResponse(branches: branches)
    }

    func switchSessionBranch(sessionKey: String, agentID _: String?, leafEntryId: String) async throws {
        await self.state.recordBranchSwitch(sessionKey: sessionKey, leafEntryID: leafEntryId)
        await self.branchSwitchGate?.suspendCompletion()
    }

    func patchSession(
        key: String,
        expectedSessionID: String?,
        label _: String??,
        category _: String??,
        color _: String?? = nil,
        pinned _: Bool?,
        archived _: Bool?,
        unread _: Bool?) async throws
    {
        await self.state.recordPatch(key, expectedSessionID: expectedSessionID)
    }

    func createSession(
        key: String,
        label _: String?,
        agentID: String?,
        parentSessionKey: String?,
        worktree _: Bool?,
        worktreeBaseRef: String?) async throws -> OpenClawChatCreateSessionResponse
    {
        guard self.directCreateSupported else {
            // Mirror the protocol default so direct-path expectations stay fail-closed.
            let message = agentID == nil && worktreeBaseRef == nil
                ? "sessions.create not supported by this transport"
                : "sessions.create agent/base-ref options not supported by this transport"
            throw NSError(
                domain: "OpenClawChatTransport",
                code: 0,
                userInfo: [NSLocalizedDescriptionKey: message])
        }
        _ = await self.state.recordCreate(key: key, agentID: agentID, parentKey: parentSessionKey)
        return OpenClawChatCreateSessionResponse(ok: true, key: key, sessionId: nil)
    }

    func acquireSessionGroupsRouteLease() async -> OpenClawChatSessionGroupsRouteLease? {
        let state = self.state
        return OpenClawChatSessionGroupsRouteLease(
            listGroups: {
                OpenClawChatSessionGroupsResponse(groups: [
                    OpenClawChatSessionGroup(name: "Existing", position: 0),
                ])
            },
            putGroups: { names in
                await state.recordGroupPut(names)
                return OpenClawChatSessionGroupsMutationResponse(
                    ok: true,
                    groups: names.enumerated().map {
                        OpenClawChatSessionGroup(name: $0.element, position: $0.offset)
                    },
                    updatedSessions: nil)
            },
            renameGroup: { _, _ in
                OpenClawChatSessionGroupsMutationResponse(ok: true, groups: [], updatedSessions: nil)
            },
            deleteGroup: { _ in
                OpenClawChatSessionGroupsMutationResponse(ok: true, groups: [], updatedSessions: nil)
            })
    }

    func acquireNewSessionRouteLease() async -> OpenClawChatNewSessionRouteLease? {
        let state = self.state
        let createGate = self.createGate
        let createFailure = self.createFailure
        let createIsUnsupported = self.createIsUnsupported
        return OpenClawChatNewSessionRouteLease(
            loadAgents: { onUpdate in
                await onUpdate(OpenClawChatAgentsListResponse(
                    defaultId: "worker",
                    agents: [OpenClawChatAgentChoice(id: "worker", workspaceGit: true)]))
            },
            createSession: { key, _, agentID, parentKey, _, _ in
                let index = await state.recordCreate(key: key, agentID: agentID, parentKey: parentKey)
                if index == 0 {
                    await createGate?.suspendCompletion()
                }
                if let createFailure { throw createFailure }
                if createIsUnsupported {
                    throw NSError(
                        domain: "OpenClawChatTransport",
                        code: 0,
                        userInfo: [NSLocalizedDescriptionKey: "sessions.create not supported by this transport"])
                }
                return OpenClawChatCreateSessionResponse(ok: true, key: key, sessionId: nil)
            })
    }

    func resetSession(sessionKey: String) async throws {
        await self.state.recordReset(sessionKey)
        await self.resetGate?.suspendCompletion()
    }

    func listSessions(
        limit _: Int?,
        search _: String?,
        archived _: Bool) async throws -> OpenClawChatSessionsListResponse
    {
        await self.state.recordSessionListRequest()
        await self.sessionListGate?.suspendCompletion()
        throw NSError(
            domain: "OpenClawChatTransport",
            code: 0,
            userInfo: [NSLocalizedDescriptionKey: "sessions.list not supported by this transport"])
    }

    func deleteSession(key: String) async throws {
        await self.state.recordDelete(key)
    }

    func forkedParentKeys() async -> [String] {
        await self.state.forkedParentKeys
    }

    func stableForkFlags() async -> [Bool] {
        await self.state.forkedFromLastCompleted
    }

    func rewoundMessages() async -> [(sessionKey: String, entryID: String)] {
        await self.state.rewoundMessages
    }

    func forkedMessages() async -> [(sessionKey: String, entryID: String)] {
        await self.state.forkedMessages
    }

    func branchListSessionKeys() async -> [String] {
        await self.state.branchListSessionKeys
    }

    func switchedBranches() async -> [(sessionKey: String, leafEntryID: String)] {
        await self.state.switchedBranches
    }

    func sentSessionKeys() async -> [String] {
        await self.state.sentSessionKeys
    }

    func historySessionKeys() async -> [String] {
        await self.state.historySessionKeys
    }

    func patchedKeys() async -> [String] {
        await self.state.patchedKeys
    }

    func patchIdentities() async -> [(key: String, expectedSessionID: String?)] {
        await self.state.patchIdentities
    }

    func groupPuts() async -> [[String]] {
        await self.state.groupPuts
    }

    func deletedKeys() async -> [String] {
        await self.state.deletedKeys
    }

    func createdAgentIDs() async -> [String?] {
        await self.state.createdAgentIDs
    }

    func createdKeys() async -> [String] {
        await self.state.createdKeys
    }

    func createdParentKeys() async -> [String?] {
        await self.state.createdParentKeys
    }

    func resetSessionKeys() async -> [String] {
        await self.state.resetSessionKeys
    }

    func sessionListRequestCount() async -> Int {
        await self.state.sessionListRequestCount
    }
}

private actor BatchMutationProbe {
    private(set) var active = 0
    private(set) var maximumActive = 0
    private(set) var visited: [String] = []

    func begin(_ key: String) {
        self.active += 1
        self.maximumActive = max(self.maximumActive, self.active)
        self.visited.append(key)
    }

    func end() {
        self.active -= 1
    }
}

private struct BatchTestError: LocalizedError {
    var errorDescription: String? {
        "rejected"
    }
}

@MainActor
struct ChatViewModelSessionActionTests {
    @Test(arguments: [nil, "FORBIDDEN", "UNAVAILABLE"] as [String?])
    func `a private draft never sends before its own incognito session exists`(code: String?) async throws {
        let failure = code.map {
            GatewayResponseError(
                method: "sessions.create",
                code: $0,
                message: $0 == "FORBIDDEN" ? "missing scope: operator.admin" : "temporarily unavailable",
                details: nil)
        }
        let transport = SessionActionTransport(createFailure: failure, sendSucceeds: true)
        let chat = OpenClawChatViewModel(sessionKey: "agent:bravo:dashboard:incognito-source", transport: transport)
        defer { chat.detachTransport() }
        chat.usesIncognitoDrafts = true
        try #require(chat.startNewChatDraft(fallbackAgentID: "charlie"))
        let key = chat.sessionKey
        #expect(key.hasPrefix("agent:charlie:dashboard:incognito-"))
        let request = OpenClawChatGatewayRequests.createSession(
            key: key, agentID: "charlie", label: nil, parentSessionKey: nil, worktree: nil)
        #expect(request.params["incognito"]?.value as? Bool == true)
        await chat.bootstrapTask?.value
        #expect(await transport.historySessionKeys().isEmpty)
        #expect(!chat.isLoading)
        #expect(chat.errorText == nil)
        #expect(await transport.createdKeys().isEmpty)
        chat.input = "Private follow-up"
        await chat.send()?.value
        #expect(await transport.createdKeys() == [key])
        #expect(await transport.sentSessionKeys() == (code == nil ? [key] : []))
        #expect(await transport.resetSessionKeys().isEmpty)
        if let code {
            #expect(await transport.historySessionKeys().isEmpty)
            #expect(chat.input == "Private follow-up")
            let message = try #require(chat.errorText)
            #expect(message.contains("administrator") == (code == "FORBIDDEN"))
            #expect(message.contains("Try again") == (code == "UNAVAILABLE"))
        }
    }

    @Test func `batch mutations continue after per-row failure with bounded fan-out`() async {
        let probe = BatchMutationProbe()
        let result = await ChatSessionBatchMutationRunner.run(
            keys: ["a", "b", "c", "d", "e"],
            maxConcurrent: 2)
        { key in
            await probe.begin(key)
            try? await Task.sleep(for: .milliseconds(10))
            await probe.end()
            if key == "c" { throw BatchTestError() }
        }

        #expect(result.succeededKeys == ["a", "b", "d", "e"])
        #expect(result.errorsByKey == ["c": "rejected"])
        #expect(await probe.maximumActive == 2)
        #expect(await Set(probe.visited) == Set(["a", "b", "c", "d", "e"]))
    }

    @Test func `batch mutation includes selected server-search entry outside live roster`() async {
        let transport = SessionActionTransport()
        let viewModel = OpenClawChatViewModel(sessionKey: "main", transport: transport)
        let searchResult = OpenClawChatSessionEntry(key: "older-search-result")

        let result = await viewModel.performSessionBatch(sessions: [searchResult], action: .pin)

        #expect(result.succeededKeys == ["older-search-result"])
        #expect(result.errorsByKey.isEmpty)
        #expect(await transport.patchedKeys() == ["older-search-result"])
    }

    @Test func `batch archive carries each observed identity and rejects missing identity`() async {
        let transport = SessionActionTransport()
        let viewModel = OpenClawChatViewModel(sessionKey: "main", transport: transport)

        let result = await viewModel.performSessionBatch(
            sessions: [
                OpenClawChatSessionEntry(key: "durable", sessionId: "session-durable"),
                OpenClawChatSessionEntry(key: "missing"),
            ],
            action: .archive)

        #expect(result.succeededKeys == ["durable"])
        #expect(result.errorsByKey["missing"] != nil)
        #expect(await transport.patchIdentities().map(\.key) == ["durable"])
        #expect(await transport.patchIdentities().map(\.expectedSessionID) == ["session-durable"])
    }

    @Test func `group create lists and replaces through one captured route lease`() async throws {
        let transport = SessionActionTransport()
        let viewModel = OpenClawChatViewModel(sessionKey: "main", transport: transport)
        let lease = try await viewModel.sessionGroupsRouteLease()

        let groups = try await viewModel.createSessionGroup(named: "New", using: lease)

        #expect(groups.map(\.name) == ["Existing", "New"])
        #expect(await transport.groupPuts() == [["Existing", "New"]])
        // Catalog-only mutations must bump the revision so sidebar group fetches
        // keyed on it refetch instead of staying stale until reconnect.
        #expect(viewModel.sessionGroupsRevision == 1)
    }

    @Test func `remote group mutations bump the catalog revision`() async {
        let transport = SessionActionTransport()
        let viewModel = await MainActor.run {
            OpenClawChatViewModel(sessionKey: "main", transport: transport)
        }

        await MainActor.run {
            viewModel.handleTransportEvent(.sessionsChanged(.init(sessionKey: nil, reason: "groups")))
            viewModel.handleTransportEvent(.sessionsChanged(.init(sessionKey: nil, reason: "unrelated")))
        }

        #expect(await MainActor.run { viewModel.sessionGroupsRevision } == 1)
    }

    @Test func `batch delete rejects current session while attachment owner is pinned`() async {
        let transport = SessionActionTransport()
        let viewModel = OpenClawChatViewModel(sessionKey: "worker", transport: transport)
        viewModel.attachments = [OpenClawPendingAttachment(
            url: nil,
            data: Data([1]),
            fileName: "draft.png",
            mimeType: "image/png",
            preview: nil)]

        let result = await viewModel.performSessionBatch(
            sessions: [OpenClawChatSessionEntry(key: "worker")],
            action: .delete)

        #expect(result.succeededKeys.isEmpty)
        #expect(result.errorsByKey["worker"] != nil)
        #expect(await transport.deletedKeys().isEmpty)
    }

    @Test func `new session options list and create through one captured route lease`() async throws {
        let transport = SessionActionTransport()
        let viewModel = OpenClawChatViewModel(sessionKey: "main", transport: transport)
        let lease = try await viewModel.newSessionRouteLease()
        var response: OpenClawChatAgentsListResponse?
        try await lease.loadAgents { response = $0 }

        await viewModel.startNewSession(
            agentID: response?.defaultId ?? "",
            worktree: true,
            worktreeBaseRef: "main",
            using: lease)

        #expect(await transport.createdAgentIDs() == ["worker"])
    }

    @Test func `new session creation rejects a duplicate while its gateway mutation is in flight`() async throws {
        let createGate = SessionActionCompletionGate()
        let transport = SessionActionTransport(createGate: createGate)
        var observedSelections: [String] = []
        let viewModel = OpenClawChatViewModel(
            sessionKey: "main",
            transport: transport,
            onSessionChanged: { observedSelections.append($0) })
        let lease = try await viewModel.newSessionRouteLease()

        let firstCreate = Task {
            await viewModel.startNewSession(agentID: "", worktree: false, worktreeBaseRef: nil, using: lease)
        }
        await createGate.waitUntilStarted()

        let duplicateCreated = await viewModel.startNewSession(
            agentID: "",
            worktree: false,
            worktreeBaseRef: nil,
            using: lease)

        #expect(duplicateCreated == false)
        #expect(await transport.createdKeys().count == 1)
        createGate.release()
        #expect(await firstCreate.value)
        #expect(await viewModel.sessionKey == (transport.createdKeys()).first)
        #expect(observedSelections == [viewModel.sessionKey])
    }

    @Test(arguments: [false, true])
    func `stale new session completion cannot replace or reset newer navigation`(
        createIsUnsupported: Bool) async throws
    {
        let createGate = SessionActionCompletionGate()
        let transport = SessionActionTransport(
            createGate: createGate,
            createIsUnsupported: createIsUnsupported)
        let viewModel = OpenClawChatViewModel(sessionKey: "main", transport: transport)
        let lease = try await viewModel.newSessionRouteLease()

        let create = Task {
            await viewModel.startNewSession(agentID: "", worktree: false, worktreeBaseRef: nil, using: lease)
        }
        await createGate.waitUntilStarted()
        viewModel.switchSession(to: "other")
        let newerSession = viewModel.currentSessionSnapshot()
        let newerHistoryGeneration = viewModel.lastIssuedHistoryRequestID

        createGate.release()
        let created = await create.value

        #expect(created == false)
        #expect(viewModel.currentSessionSnapshot() == newerSession)
        #expect(viewModel.lastIssuedHistoryRequestID == newerHistoryGeneration)
        #expect(viewModel.errorText == nil)
        #expect(await transport.createdKeys().count == 1)
        #expect(await transport.resetSessionKeys().isEmpty)
    }

    @Test(arguments: [false, true])
    func `new session completion preserves attachment ownership acquired during creation`(
        createIsUnsupported: Bool) async throws
    {
        let createGate = SessionActionCompletionGate()
        let sessionListGate = SessionActionCompletionGate()
        let transport = SessionActionTransport(
            createGate: createGate,
            createIsUnsupported: createIsUnsupported,
            sessionListGate: createIsUnsupported ? nil : sessionListGate)
        let viewModel = OpenClawChatViewModel(sessionKey: "main", transport: transport)
        let lease = try await viewModel.newSessionRouteLease()

        let create = Task {
            await viewModel.startNewSession(agentID: "", worktree: false, worktreeBaseRef: nil, using: lease)
        }
        await createGate.waitUntilStarted()
        viewModel.beginAttachmentStaging()
        defer { viewModel.endAttachmentStaging() }

        createGate.release()
        #expect(await create.value == false)
        #expect(viewModel.sessionKey == "main" && viewModel.isAttachmentOwnerPinned)
        #expect(viewModel.errorText ==
            "Remove attachments or wait for delivery to resolve before starting a new chat.")
        #expect(await transport.createdKeys().count == 1)
        #expect(await transport.resetSessionKeys().isEmpty)

        if !createIsUnsupported {
            await sessionListGate.waitUntilStarted()
            sessionListGate.release()
            #expect(await transport.sessionListRequestCount() == 1)
        }
    }

    @Test func `navigation during unsupported new session reset preserves the newer selection`() async throws {
        let resetGate = SessionActionCompletionGate()
        let transport = SessionActionTransport(resetGate: resetGate, createIsUnsupported: true)
        let viewModel = OpenClawChatViewModel(sessionKey: "main", transport: transport)
        let lease = try await viewModel.newSessionRouteLease()

        let create = Task {
            await viewModel.startNewSession(agentID: "", worktree: false, worktreeBaseRef: nil, using: lease)
        }
        await resetGate.waitUntilStarted()
        viewModel.switchSession(to: "other")
        let newerSession = viewModel.currentSessionSnapshot()
        let newerHistoryGeneration = viewModel.lastIssuedHistoryRequestID

        resetGate.release()
        let created = await create.value

        #expect(created == false)
        #expect(viewModel.currentSessionSnapshot() == newerSession)
        #expect(viewModel.lastIssuedHistoryRequestID == newerHistoryGeneration)
        #expect(viewModel.errorText == nil)
        #expect(await transport.resetSessionKeys() == ["main"])
    }

    @Test func `unsupported create with advanced options fails without resetting`() async {
        // SessionActionTransport relies on the protocol's default createSession,
        // which throws the canonical unsupported error; the worktree request must
        // surface it instead of taking the plain-new reset fallback.
        let transport = SessionActionTransport()
        let viewModel = OpenClawChatViewModel(sessionKey: "main", transport: transport)

        let created = await viewModel.startNewSession(worktree: true)

        #expect(created == false)
        #expect(viewModel.sessionKey == "main")
        #expect(viewModel.errorText != nil)
    }

    @Test(arguments: ["agent:worker:ordinary", "agent:worker:main"], [false, true])
    func `sidebar new chat does not inherit the selected conversation`(key: String, captured: Bool) async throws {
        let transport = SessionActionTransport(directCreateSupported: !captured)
        let viewModel = OpenClawChatViewModel(sessionKey: key, transport: transport)
        if captured {
            let lease = try await viewModel.newSessionRouteLease()
            #expect(await viewModel.startNewSession(
                agentID: "worker", worktree: false, worktreeBaseRef: nil, using: lease))
        } else {
            #expect(await viewModel.startNewSession())
        }
        #expect(await transport.createdParentKeys() == [nil])
    }

    @Test(arguments: ["agent:worker:ordinary", "agent:worker:main"])
    func `slash new retains parent for gateway settings inheritance`(key: String) async {
        let transport = SessionActionTransport(directCreateSupported: true)
        let viewModel = OpenClawChatViewModel(sessionKey: key, transport: transport)
        viewModel.input = "/new"
        await viewModel.send()?.value
        // The parent is the request-level contract for Gateway model, auth,
        // effort, fast-mode, tool, and communication settings inheritance.
        #expect(await transport.createdParentKeys() == [key])
    }

    @Test(arguments: [true, false])
    func `slash new waits for host acceptance without creating a session`(accept: Bool) async {
        let transport = SessionActionTransport(directCreateSupported: true)
        let viewModel = OpenClawChatViewModel(sessionKey: "agent:worker:ordinary", transport: transport)
        var openedNewChat = 0
        viewModel.openNewChatDraft = { [weak viewModel] focus in
            openedNewChat += 1
            return accept && viewModel?.startNewChatDraft(
                agentID: nil, fallbackAgentID: "worker", focusComposer: focus) == true
        }
        viewModel.input = "/new"
        await viewModel.send()?.value
        #expect(openedNewChat == 1)
        #expect(viewModel.input == (accept ? "" : "/new"))
        #expect(viewModel.isNewChatDraft == accept)
        #expect((viewModel.sessionKey == "agent:worker:ordinary") == !accept)
        #expect(await transport.createdParentKeys().isEmpty)
    }

    @Test(arguments: ["worker", "other"])
    func `inheriting creation respects authoritative agent ownership`(agentID: String) async {
        let transport = SessionActionTransport(directCreateSupported: true)
        let viewModel = OpenClawChatViewModel(
            sessionKey: "agent:worker:ordinary", transport: transport)
        #expect(await viewModel.performStartNewSession(
            agentID: agentID, inheritCurrentSession: true, worktree: false))
        #expect(await transport.createdAgentIDs() == [agentID])
        #expect(await transport.createdParentKeys() == [agentID == "worker" ? "agent:worker:ordinary" : nil])
    }

    @Test func `ambiguous agent ownership omits the parent session`() async throws {
        let transport = SessionActionTransport()
        let viewModel = OpenClawChatViewModel(sessionKey: "main", transport: transport)
        // Roster entries must not decide the current agent: "main" is unscoped and
        // no active agent is set, so agent selection crosses an ownership boundary.
        viewModel.sessions = [OpenClawChatSessionEntry(key: "agent:worker:main")]
        let lease = try await viewModel.newSessionRouteLease()

        await viewModel.startNewSession(
            agentID: "worker",
            worktree: false,
            worktreeBaseRef: nil,
            using: lease)

        #expect(await transport.createdParentKeys() == [nil])
    }

    @Test func `active agent identity keeps ordinary creation standalone`() async throws {
        let transport = SessionActionTransport()
        let viewModel = OpenClawChatViewModel(
            sessionKey: "main",
            transport: transport,
            activeAgentId: "worker")
        let lease = try await viewModel.newSessionRouteLease()

        await viewModel.startNewSession(
            agentID: "worker",
            worktree: false,
            worktreeBaseRef: nil,
            using: lease)

        #expect(await transport.createdParentKeys() == [nil])
        #expect(await transport.createdAgentIDs() == ["worker"])
    }

    @Test func `same-agent creation from a non-main session omits the parent through a route lease`() async throws {
        // The selected conversation must not become the persisted parent of
        // an ordinary new chat; nested lineage hid the new session in the PWA sidebar.
        let transport = SessionActionTransport()
        let viewModel = OpenClawChatViewModel(
            sessionKey: "agent:main:pinned-dashboard-thread",
            transport: transport)
        let lease = try await viewModel.newSessionRouteLease()

        await viewModel.startNewSession(
            agentID: "main",
            worktree: false,
            worktreeBaseRef: nil,
            using: lease)

        #expect(await transport.createdParentKeys() == [nil])
    }

    @Test func `plain new chat from a non-main session omits the parent on the direct transport path`() async throws {
        // Cover the lease-less call path (new-chat button, /new command).
        let transport = SessionActionTransport(directCreateSupported: true)
        let viewModel = OpenClawChatViewModel(
            sessionKey: "agent:main:pinned-dashboard-thread",
            transport: transport)

        let created = await viewModel.startNewSession()

        #expect(created)
        #expect(await transport.createdParentKeys() == [nil])
        let createdKeys = await transport.createdKeys()
        #expect(createdKeys.count == 1)
        #expect(createdKeys[0].hasPrefix("agent:main:ios-"))
    }

    @Test func `rewind seeds editor and refreshes history`() async {
        let imageData = Data("rewound image".utf8)
        let transport = SessionActionTransport(
            rewindEditorText: "edit this turn",
            rewindEditorAttachments: [
                OpenClawChatEditorAttachment(
                    mimeType: "image/png",
                    data: imageData.base64EncodedString()),
                OpenClawChatEditorAttachment(mimeType: "image/png", data: "%%%"),
            ])
        let viewModel = OpenClawChatViewModel(sessionKey: "main", transport: transport)
        viewModel.input = "old draft"
        viewModel.attachments = [OpenClawPendingAttachment(
            url: nil,
            data: Data("old image".utf8),
            fileName: "old.png",
            mimeType: "image/png",
            preview: nil)]
        self.retainCompletedNarration(in: viewModel)

        await viewModel.rewindToMessage(self.userMessage(entryID: "message-42"))

        #expect(viewModel.transcriptMessages.isEmpty)
        #expect(viewModel.input == "edit this turn")
        #expect(viewModel.attachments.count == 1)
        #expect(viewModel.attachments.first?.data == imageData)
        #expect(viewModel.attachments.first?.mimeType == "image/png")
        #expect(await transport.rewoundMessages().map { [$0.sessionKey, $0.entryID] } == [["main", "message-42"]])
        #expect(await transport.historySessionKeys() == ["main"])
    }

    @Test(arguments: [nil, "Keep my draft", "Check the planting dates."] as [String?])
    func `rewind restores the whole prompt unless the text was edited while waiting`(retyped: String?) async {
        let gate = SessionActionCompletionGate()
        let transport = SessionActionTransport(
            rewindGate: gate,
            rewindEditorText: "Plan the garden beds.",
            branches: self.branches())
        let viewModel = OpenClawChatViewModel(sessionKey: "main", transport: transport)
        viewModel.input = "Check the planting dates."

        let rewind = Task { await viewModel.rewindToMessage(self.userMessage(entryID: "message-42")) }
        await gate.waitUntilStarted()
        let image = OpenClawPendingAttachment(
            url: nil, data: Data("new image".utf8), fileName: "new.png", mimeType: "image/png", preview: nil)
        viewModel.attachments = [image]
        if let retyped {
            viewModel.input = ""
            viewModel.input = retyped
        }
        gate.release()
        await rewind.value

        #expect(viewModel.input == (retyped ?? "Plan the garden beds."))
        #expect(viewModel.attachments.map(\.id) == (retyped == nil ? [] : [image.id]))
        #expect(await transport.historySessionKeys() == ["main"])
        #expect(await transport.branchListSessionKeys() == ["main"])
    }

    @Test func `rewind does not dispatch while busy`() async {
        let transport = SessionActionTransport()
        let viewModel = OpenClawChatViewModel(sessionKey: "main", transport: transport)
        viewModel.isSending = true

        await viewModel.rewindToMessage(self.userMessage(entryID: "message-42"))

        #expect(await transport.rewoundMessages().isEmpty)
        #expect(await transport.historySessionKeys().isEmpty)
    }

    @Test func `rewind waits for current session outbox confirmation`() async throws {
        let directory = try makeSessionActionOutboxDirectory()
        defer { try? FileManager.default.removeItem(at: directory) }
        let databases = try OpenClawClientDatabases(directoryURL: directory)
        let store = databases.store(gatewayID: "gw-test")
        let scope = OpenClawChatOutboxScope(sessionKey: "main", agentID: nil)
        #expect(await store.updateLastActiveLeafEntryID("leaf-active", expectedEpoch: 0, for: scope))
        #expect(await store.enqueueCommand(sessionActionOutboxCommand(
            id: "rewind-pending",
            text: "wait before rewind")))
        let transport = SessionActionTransport(branches: self.branches())
        let viewModel = OpenClawChatViewModel(
            sessionKey: "main",
            transport: transport,
            outbox: store)
        await viewModel.restoreOutboxMessages(session: viewModel.currentSessionSnapshot())?.value
        #expect(viewModel.hasRestoredOutboxMessages)
        #expect(viewModel.hasPendingOutboxCommandsForCurrentSession)

        await viewModel.rewindToMessage(self.userMessage(entryID: "message-42"))

        #expect(viewModel.canPerformMessageSessionAction == false)
        #expect(await transport.rewoundMessages().isEmpty)
        await viewModel.confirmOutboxCommandsNow(in: [self.confirmingMessage(commandID: "rewind-pending")])
        #expect(viewModel.canPerformMessageSessionAction)

        await viewModel.rewindToMessage(self.userMessage(entryID: "message-42"))

        #expect(await transport.rewoundMessages().map { [$0.sessionKey, $0.entryID] } == [
            ["main", "message-42"],
        ])
    }

    @Test func `fork at message waits for current session outbox confirmation`() async throws {
        let directory = try makeSessionActionOutboxDirectory()
        defer { try? FileManager.default.removeItem(at: directory) }
        let store = try OpenClawClientDatabases(directoryURL: directory).store(gatewayID: "gw-test")
        #expect(await store.enqueueCommand(sessionActionOutboxCommand(
            id: "fork-pending",
            text: "wait before fork")))
        let transport = SessionActionTransport()
        let viewModel = OpenClawChatViewModel(
            sessionKey: "main",
            transport: transport,
            outbox: store)
        await viewModel.restoreOutboxMessages(session: viewModel.currentSessionSnapshot())?.value
        #expect(viewModel.hasRestoredOutboxMessages)
        #expect(viewModel.hasPendingOutboxCommandsForCurrentSession)

        await viewModel.forkAtMessage(self.userMessage(entryID: "message-42"))

        #expect(viewModel.canPerformMessageSessionAction == false)
        #expect(await transport.forkedMessages().isEmpty)
        await viewModel.confirmOutboxCommandsNow(in: [self.confirmingMessage(commandID: "fork-pending")])
        #expect(viewModel.canPerformMessageSessionAction)

        await viewModel.forkAtMessage(self.userMessage(entryID: "message-42"))

        #expect(await transport.forkedMessages().map { [$0.sessionKey, $0.entryID] } == [
            ["main", "message-42"],
        ])
    }

    @Test func `rewind bumps branch epoch and parks a racing enqueue`() async throws {
        let directory = try makeSessionActionOutboxDirectory()
        defer { try? FileManager.default.removeItem(at: directory) }
        let databases = try OpenClawClientDatabases(directoryURL: directory)
        let store = databases.store(gatewayID: "gw-test")
        let siblingStore = databases.store(gatewayID: "gw-test")
        let scope = OpenClawChatOutboxScope(sessionKey: "main", agentID: nil)
        #expect(await store.updateLastActiveLeafEntryID("leaf-active", expectedEpoch: 0, for: scope))
        let rewindGate = SessionActionCompletionGate()
        let transport = SessionActionTransport(
            rewindGate: rewindGate,
            branches: self.branches(activeLeafEntryID: "leaf-new"))
        let viewModel = OpenClawChatViewModel(
            sessionKey: "main",
            transport: transport,
            outbox: store)
        viewModel.hasRestoredOutboxMessages = true

        let rewind = Task {
            await viewModel.rewindToMessage(self.userMessage(entryID: "message-42"))
        }
        await rewindGate.waitUntilStarted()
        #expect(await siblingStore.enqueueCommand(sessionActionOutboxCommand(
            id: "racing-rewind",
            text: "belongs to the old transcript")))
        #expect(await siblingStore.claimNextCommand() == nil)

        rewindGate.release()
        await rewind.value

        let state = try #require(await store.branchState(for: scope))
        #expect(state.epoch == 1)
        #expect(state.lastActiveLeafEntryID == "leaf-new")
        #expect(state.switchPendingSince == nil)
        let racedCommand = try #require(await store.loadCommands().first)
        #expect(racedCommand.id == "racing-rewind")
        #expect(racedCommand.status == .failed)
        #expect(OpenClawChatSQLiteTranscriptCache.outboxDisplayError(racedCommand.lastError) ==
            "Session branch changed; review and retry this message.")
    }

    @Test func `rewind list failure clears lease and later reconcile delivers`() async throws {
        let directory = try makeSessionActionOutboxDirectory()
        defer { try? FileManager.default.removeItem(at: directory) }
        let databases = try OpenClawClientDatabases(directoryURL: directory)
        let store = databases.store(gatewayID: "gw-test")
        let siblingStore = databases.store(gatewayID: "gw-test")
        let scope = OpenClawChatOutboxScope(sessionKey: "main", agentID: nil)
        #expect(await store.updateLastActiveLeafEntryID("leaf-active", expectedEpoch: 0, for: scope))
        let sendGate = SessionActionCompletionGate()
        let transport = SessionActionTransport(
            branches: self.branches(),
            branchListFailureIndices: [0],
            sendGate: sendGate,
            sendSucceeds: true)
        let viewModel = OpenClawChatViewModel(
            sessionKey: "main",
            transport: transport,
            outbox: store)
        viewModel.hasRestoredOutboxMessages = true

        await viewModel.rewindToMessage(self.userMessage(entryID: "message-42"))

        #expect(await store.branchState(for: scope)?.switchPendingSince == nil)
        #expect(await store.branchState(for: scope)?.needsReconciliation == true)
        #expect(viewModel.reconciledOutboxBranchScopes.contains(scope) == false)
        #expect(await store.enqueueCommand(sessionActionOutboxCommand(
            id: "after-rewind-list-failure",
            text: "send after reconcile")))
        #expect(await siblingStore.claimNextCommand() == nil)
        viewModel.healthOK = true
        viewModel.readySessionMetadataGeneration = viewModel.sessionMetadataGeneration
        viewModel.flushOutboxIfNeeded()

        // The branch reconcile pass starts this flush; awaiting it covers the post-send outbox status write.
        await sendGate.waitUntilStarted()
        let flush = try #require(viewModel.outboxFlushTask)
        sendGate.release()
        await flush.value
        #expect(await transport.branchListSessionKeys().suffix(2) == ["main", "main"])
        #expect(await transport.sentSessionKeys() == ["main"])
        #expect(await store.loadCommands().map(\.status) == [.awaitingConfirmation])
    }

    @Test func `branch refresh populates state`() async {
        let branches = self.branches()
        let transport = SessionActionTransport(branches: branches)
        let viewModel = OpenClawChatViewModel(sessionKey: "main", transport: transport)

        await viewModel.refreshSessionBranches()

        #expect(viewModel.sessionBranches == branches)
        #expect(viewModel.isLoadingSessionBranches == false)
        #expect(await transport.branchListSessionKeys() == ["main"])
    }

    @Test func `opening branch menu refreshes conversation stale metadata once`() async {
        let staleBranches = self.branches()
        let freshBranches = self.branches(activeLeafEntryID: "leaf-new")
        let transport = SessionActionTransport(branches: freshBranches)
        let viewModel = OpenClawChatViewModel(sessionKey: "main", transport: transport)
        viewModel.sessionBranches = staleBranches

        await viewModel.refreshSessionBranches()

        #expect(viewModel.sessionBranches == freshBranches)
        #expect(await transport.branchListSessionKeys() == ["main"])
    }

    @Test func `branch message count uses localized singular and plural forms`() {
        #expect(OpenClawChatComposer.branchMessageCount(1) == "1 message")
        #expect(OpenClawChatComposer.branchMessageCount(2) == "2 messages")
    }

    @Test func `branch refresh failure preserves cached branches`() async {
        let branches = self.branches()
        let transport = SessionActionTransport(branchListFailureIndices: [0])
        let viewModel = OpenClawChatViewModel(sessionKey: "main", transport: transport)
        viewModel.sessionBranches = branches

        await viewModel.refreshSessionBranches()

        #expect(viewModel.sessionBranches == branches)
        #expect(viewModel.isLoadingSessionBranches == false)
        #expect(await transport.branchListSessionKeys() == ["main"])
    }

    @Test func `read only branch refresh failure preserves replay eligibility`() async throws {
        let directory = try makeSessionActionOutboxDirectory()
        defer { try? FileManager.default.removeItem(at: directory) }
        let store = try OpenClawClientDatabases(directoryURL: directory).store(gatewayID: "gw-test")
        let scope = OpenClawChatOutboxScope(sessionKey: "main", agentID: nil)
        let transport = SessionActionTransport(branchListFailureIndices: [0])
        let viewModel = OpenClawChatViewModel(
            sessionKey: "main",
            transport: transport,
            outbox: store)
        viewModel.reconciledOutboxBranchScopes.insert(scope)

        await viewModel.refreshSessionBranches()

        #expect(viewModel.reconciledOutboxBranchScopes.contains(scope))
        #expect(await store.branchState(for: scope)?.switchPendingSince == nil)
    }

    @Test func `newer branch refresh supersedes an older response`() async {
        let firstGate = SessionActionCompletionGate()
        let oldBranches = self.branches()
        let newBranches = self.branches(activeLeafEntryID: "leaf-new")
        let transport = SessionActionTransport(
            branchListGates: [firstGate],
            branchListResponses: [oldBranches, newBranches])
        let viewModel = OpenClawChatViewModel(sessionKey: "main", transport: transport)

        let firstRefresh = Task { await viewModel.refreshSessionBranches() }
        await firstGate.waitUntilStarted()
        await viewModel.refreshSessionBranches()

        #expect(viewModel.sessionBranches == newBranches)
        firstGate.release()
        _ = await firstRefresh.value

        #expect(viewModel.sessionBranches == newBranches)
        #expect(viewModel.isLoadingSessionBranches == false)
        #expect(await transport.branchListSessionKeys() == ["main", "main"])
    }

    @Test func `branch switch refreshes history and branch state`() async {
        let branches = self.branches()
        let transport = SessionActionTransport(branches: branches)
        let viewModel = OpenClawChatViewModel(sessionKey: "main", transport: transport)
        viewModel.sessionBranches = branches
        self.retainCompletedNarration(in: viewModel)

        await viewModel.switchToBranch("leaf-new")

        #expect(viewModel.transcriptMessages.isEmpty)
        #expect(await transport.switchedBranches().map { [$0.sessionKey, $0.leafEntryID] } == [
            ["main", "leaf-new"],
        ])
        #expect(await transport.historySessionKeys() == ["main"])
        #expect(await transport.branchListSessionKeys() == ["main"])
        #expect(viewModel.sessionBranches == branches)
    }

    @Test(arguments: [false, true])
    func `branch change failure funnels through full session reload`(remoteEvent: Bool) async {
        let historyReloadGate = SessionActionCompletionGate()
        let branchesReloadGate = SessionActionCompletionGate()
        let remoteConfirmationGate = SessionActionCompletionGate()
        let staleBranches = self.branches()
        let freshBranches = self.branches(activeLeafEntryID: "leaf-new")
        let transport = SessionActionTransport(
            branchListGates: remoteEvent
                ? [remoteConfirmationGate, branchesReloadGate]
                : [branchesReloadGate],
            branches: freshBranches,
            historyGates: [2: historyReloadGate],
            historyFailureIndices: [0, 1])
        let viewModel = OpenClawChatViewModel(sessionKey: "main", transport: transport)
        viewModel.sessionBranches = staleBranches
        viewModel.messages = [self.userMessage(entryID: "pre-switch")]
        let originalSession = viewModel.currentSessionSnapshot()
        #expect(!viewModel.didRecoverBranch(from: originalSession))

        if remoteEvent {
            viewModel.handleTransportEvent(.sessionsChanged(.init(
                sessionKey: "main",
                reason: "branch-switch")))
            await remoteConfirmationGate.waitUntilStarted()
            remoteConfirmationGate.release()
        } else {
            await viewModel.switchToBranch("leaf-new")
        }

        await historyReloadGate.waitUntilStarted()
        await branchesReloadGate.waitUntilStarted()
        #expect(await transport.historySessionKeys() == ["main", "main", "main"])
        #expect(await transport.branchListSessionKeys() == (remoteEvent ? ["main", "main"] : ["main"]))
        #expect(viewModel.messages.isEmpty)
        #expect(viewModel.sessionBranches.isEmpty)
        #expect(viewModel.hasAppliedLiveHistory == false)
        #expect(viewModel.isLoading)
        #expect(viewModel.didRecoverBranch(from: originalSession))
        var otherRoute = originalSession
        otherRoute.sessionRoutingContract = "another-route"
        #expect(!viewModel.didRecoverBranch(from: otherRoute))

        historyReloadGate.release()
        branchesReloadGate.release()
        await viewModel.bootstrapTask?.value
        #expect(viewModel.sessionBranches == freshBranches)
        #expect(viewModel.isLoading == false)
        #expect(viewModel.sessionBranches.first(where: \.active)?.leafEntryId == "leaf-new")
        viewModel.switchSession(to: "other")
        #expect(!viewModel.didRecoverBranch(from: originalSession))
    }

    @Test func `branch switch does not dispatch while busy`() async {
        let branches = self.branches()
        let transport = SessionActionTransport(branches: branches)
        let viewModel = OpenClawChatViewModel(sessionKey: "main", transport: transport)
        viewModel.sessionBranches = branches
        viewModel.isSending = true

        await viewModel.switchToBranch("leaf-new")

        #expect(await transport.switchedBranches().isEmpty)
        #expect(await transport.historySessionKeys().isEmpty)
        #expect(await transport.branchListSessionKeys().isEmpty)
    }

    @Test func `branch switch does not overlap an in flight switch`() async {
        let gate = SessionActionCompletionGate()
        let branches = self.branches()
        let transport = SessionActionTransport(branchSwitchGate: gate, branches: branches)
        let viewModel = OpenClawChatViewModel(sessionKey: "main", transport: transport)
        viewModel.sessionBranches = branches

        let firstSwitch = Task { await viewModel.switchToBranch("leaf-new") }
        await gate.waitUntilStarted()
        await viewModel.switchToBranch("leaf-new")

        #expect(await transport.switchedBranches().count == 1)
        gate.release()
        await firstSwitch.value
    }

    @Test func `branch switch blocks sends and rewinds until refresh completes`() async {
        let gate = SessionActionCompletionGate()
        let branches = self.branches()
        let transport = SessionActionTransport(branchSwitchGate: gate, branches: branches)
        let viewModel = OpenClawChatViewModel(sessionKey: "main", transport: transport)
        viewModel.sessionBranches = branches
        viewModel.input = "new message"

        let branchSwitch = Task { await viewModel.switchToBranch("leaf-new") }
        await gate.waitUntilStarted()

        #expect(viewModel.hasBlockingRunActivity)
        #expect(viewModel.canSend == false)
        viewModel.send()
        await viewModel.rewindToMessage(self.userMessage(entryID: "message-42"))
        await viewModel.forkAtMessage(self.userMessage(entryID: "message-42"))
        for _ in 0..<10 {
            await Task.yield()
        }

        #expect(await transport.sentSessionKeys().isEmpty)
        #expect(await transport.rewoundMessages().isEmpty)
        #expect(await transport.forkedMessages().isEmpty)

        gate.release()
        await branchSwitch.value

        #expect(viewModel.hasBlockingRunActivity == false)
        #expect(viewModel.canSend)
    }

    @Test func `stale branch switch completion is ignored`() async {
        let gate = SessionActionCompletionGate()
        let branches = self.branches()
        let transport = SessionActionTransport(branchSwitchGate: gate, branches: branches)
        let viewModel = OpenClawChatViewModel(sessionKey: "main", transport: transport)
        viewModel.sessionBranches = branches

        let branchSwitch = Task { await viewModel.switchToBranch("leaf-new") }
        await gate.waitUntilStarted()
        viewModel.switchSession(to: "other")
        gate.release()
        await branchSwitch.value

        #expect(viewModel.sessionKey == "other")
        #expect(await transport.switchedBranches().map { [$0.sessionKey, $0.leafEntryID] } == [
            ["main", "leaf-new"],
        ])
        #expect(await transport.historySessionKeys().contains("main") == false)
        #expect(await transport.branchListSessionKeys().contains("main") == false)
    }

    @Test func `navigation releases branch switch gate before stale completion`() async {
        let gate = SessionActionCompletionGate()
        let branches = self.branches()
        let transport = SessionActionTransport(branchSwitchGate: gate, branches: branches)
        let viewModel = OpenClawChatViewModel(sessionKey: "main", transport: transport)
        viewModel.sessionBranches = branches

        let branchSwitch = Task { await viewModel.switchToBranch("leaf-new") }
        await gate.waitUntilStarted()

        viewModel.switchSession(to: "other")
        viewModel.input = "new session message"
        #expect(viewModel.hasBlockingRunActivity == false)
        #expect(viewModel.canSend)

        gate.release()
        await branchSwitch.value

        #expect(viewModel.sessionKey == "other")
        #expect(viewModel.hasBlockingRunActivity == false)
        #expect(viewModel.canSend)
    }

    @Test func `fork at message switches and seeds editor`() async {
        let imageData = Data("forked image".utf8)
        let documentData = Data(repeating: 0x41, count: 6 * 1024 * 1024)
        let transport = SessionActionTransport(
            forkAtMessageSessionKey: "agent:main:forked",
            forkAtMessageEditorText: "continue here",
            forkAtMessageEditorAttachments: [OpenClawChatEditorAttachment(
                mimeType: "image/webp",
                data: imageData.base64EncodedString()), OpenClawChatEditorAttachment(
                mimeType: "application/pdf",
                data: documentData.base64EncodedString(),
                fileName: "report.pdf")],
            forkAtMessageAttachmentsIncomplete: true)
        let viewModel = OpenClawChatViewModel(sessionKey: "main", transport: transport)

        await viewModel.forkAtMessage(self.userMessage(entryID: "message-42"))

        #expect(viewModel.sessionKey == "agent:main:forked")
        #expect(viewModel.input == "continue here")
        #expect(viewModel.composerNotice == String(
            localized: "An attachment could not be loaded. Review the message and reattach the file before sending."))
        #expect(viewModel.attachments.count == 2)
        #expect(viewModel.attachments.first?.data == imageData)
        #expect(viewModel.attachments.first?.mimeType == "image/webp")
        #expect(viewModel.attachments.last?.fileName == "report.pdf")
        #expect(viewModel.attachments.last?.data == documentData)
        #expect(await transport.forkedMessages().map { [$0.sessionKey, $0.entryID] } == [["main", "message-42"]])
    }

    @Test func `editor restore keeps the image that fits and warns on its draft`() {
        let image = Data(repeating: 0x41, count: 5_000_000)
        let larger = Data(repeating: 0x41, count: 5_000_001)
        let viewModel = OpenClawChatViewModel(sessionKey: "main", transport: SessionActionTransport())
        viewModel.restoreEditorAttachments([
            OpenClawChatEditorAttachment(
                mimeType: "image/png",
                data: image.base64EncodedString(),
                fileName: "within.png"),
            OpenClawChatEditorAttachment(
                mimeType: "image/png",
                data: larger.base64EncodedString(),
                fileName: "above.png"),
            OpenClawChatEditorAttachment(
                mimeType: "audio/mp4",
                data: larger.base64EncodedString(),
                fileName: "long.m4a"),
        ])
        #expect(viewModel.attachments.map(\.fileName) == ["within.png", "long.m4a"])
        #expect(viewModel.attachments.first?.data == image)
        #expect(viewModel.composerNotice == String(
            localized: "An attachment could not be loaded. Review the message and reattach the file before sending."))
        viewModel.input = "Another draft"
        #expect(viewModel.composerNotice == nil)
    }

    @Test func `fork at message completion does not override newer navigation`() async {
        let forkGate = SessionActionCompletionGate()
        let transport = SessionActionTransport(
            forkAtMessageGate: forkGate,
            forkAtMessageSessionKey: "agent:main:forked")
        let viewModel = OpenClawChatViewModel(sessionKey: "main", transport: transport)

        let fork = Task { await viewModel.forkAtMessage(self.userMessage(entryID: "message-42")) }
        await forkGate.waitUntilStarted()
        viewModel.switchSession(to: "other")
        forkGate.release()
        await fork.value

        #expect(viewModel.sessionKey == "other")
        #expect(viewModel.input.isEmpty)
        #expect(await transport.forkedMessages().map { [$0.sessionKey, $0.entryID] } == [["main", "message-42"]])
    }

    @Test func `remote rewind refreshes current transcript only`() async {
        let transport = SessionActionTransport()
        let viewModel = OpenClawChatViewModel(sessionKey: "main", transport: transport)

        #expect(viewModel.handleTransportEvent(.sessionsChanged(.init(sessionKey: "other", reason: "rewind"))) == nil)
        await viewModel.handleTransportEvent(.sessionsChanged(.init(sessionKey: "main", reason: "rewind")))?.value

        #expect(await transport.historySessionKeys() == ["main"])
    }

    @Test func `remote branch switch refreshes current transcript and branches only`() async {
        let transport = SessionActionTransport(branches: self.branches())
        let viewModel = OpenClawChatViewModel(sessionKey: "main", transport: transport)
        viewModel.setReplyTarget(messageID: UUID(), text: "old branch", senderLabel: "User")
        viewModel.input = "new message"

        viewModel.handleTransportEvent(.sessionsChanged(.init(sessionKey: "other", reason: "branch-switch")))
        #expect(viewModel.replyTarget != nil)
        #expect(viewModel.canSend)
        let reconcile = viewModel.handleTransportEvent(.sessionsChanged(.init(sessionKey: "main", reason: "branch-switch")))
        #expect(viewModel.hasBlockingRunActivity)
        #expect(viewModel.canSend == false)

        await reconcile?.value
        #expect(viewModel.hasBlockingRunActivity == false)
        #expect(viewModel.replyTarget == nil)
        #expect(await transport.historySessionKeys() == ["main"])
        #expect(await transport.branchListSessionKeys() == ["main"])
    }

    @Test func `fork does not mutate gateway while session switching is blocked`() async {
        let transport = SessionActionTransport()
        let viewModel = OpenClawChatViewModel(sessionKey: "main", transport: transport)
        viewModel.attachments = [OpenClawPendingAttachment(
            url: nil,
            data: Data([1]),
            fileName: "draft.png",
            mimeType: "image/png",
            preview: nil)]

        await viewModel.forkSession(key: "main")

        let forkedKeys = await transport.forkedParentKeys()
        #expect(forkedKeys.isEmpty)
        #expect(viewModel.sessionKey == "main")
        #expect(viewModel.errorText == String(
            localized: "Remove attachments or wait for delivery to resolve before starting a new chat."))
    }

    @Test func `fork routes active sessions through the completed-message boundary`() async {
        let transport = SessionActionTransport()
        let viewModel = OpenClawChatViewModel(sessionKey: "main", transport: transport)
        viewModel.sessions = [OpenClawChatSessionEntry(key: "main", hasActiveRun: true)]

        await viewModel.forkSession(key: "main")

        #expect(await transport.stableForkFlags() == [true])
    }

    @Test func `boundary-aware fork remains compatible with legacy transports`() async throws {
        let legacy = LegacyForkTransport()
        let transport: any OpenClawChatTransport = legacy

        let childKey = try await transport.forkSession(
            parentKey: "main",
            fromLastCompleted: true)

        #expect(childKey == "legacy-child")
        #expect(await legacy.state.parentKeys == ["main"])
    }

    @Test func `fork completion does not override newer navigation`() async {
        let forkGate = SessionActionCompletionGate()
        let transport = SessionActionTransport(forkGate: forkGate)
        let viewModel = OpenClawChatViewModel(sessionKey: "main", transport: transport)

        let fork = Task { await viewModel.forkSession(key: "main") }
        await forkGate.waitUntilStarted()
        viewModel.switchSession(to: "other")
        forkGate.release()
        await fork.value

        #expect(viewModel.sessionKey == "other")
        #expect(await transport.forkedParentKeys() == ["main"])
    }
}

extension ChatViewModelSessionActionTests {
    private func retainCompletedNarration(in viewModel: OpenClawChatViewModel) {
        // This transport emits no sessions.changed echo. The successful local
        // mutation must discard retained narration from the previous branch.
        viewModel.updateActiveSessionRunIDs(["completed-run"])
        viewModel.handleTransportEvent(.agent(OpenClawAgentEventPayload(
            runId: "completed-run",
            seq: 1,
            stream: "item",
            ts: 1000,
            data: [
                "kind": AnyCodable("preamble"), "itemId": AnyCodable("old-narration"),
                "phase": AnyCodable("end"), "progressText": AnyCodable("Previous branch narration"),
            ])))
        viewModel.retireTerminalRun("completed-run")
        #expect(viewModel.transcriptMessages.map { ChatMessageVisibleText.visibleText(in: $0) } == [
            "Previous branch narration",
        ])
    }

    private func userMessage(entryID: String) -> OpenClawChatMessage {
        OpenClawChatMessage(
            role: "user",
            content: [],
            timestamp: nil,
            transcriptMessageID: entryID)
    }

    private func confirmingMessage(commandID: String) -> OpenClawChatMessage {
        OpenClawChatMessage(
            role: "user",
            content: [],
            timestamp: nil,
            idempotencyKey: "\(commandID):user")
    }

    private func branches(activeLeafEntryID: String = "leaf-active") -> [OpenClawChatSessionBranch] {
        [
            OpenClawChatSessionBranch(
                leafEntryId: "leaf-active",
                headline: "Current path",
                messageCount: 4,
                updatedAt: "2026-07-19T12:00:00Z",
                active: activeLeafEntryID == "leaf-active"),
            OpenClawChatSessionBranch(
                leafEntryId: "leaf-new",
                headline: "Alternate path",
                messageCount: 2,
                updatedAt: nil,
                active: activeLeafEntryID == "leaf-new"),
        ]
    }
}

#if os(macOS)
extension ChatViewModelSessionActionTests {
    @Test func `sidebar Markdown pages the requested session without changing the selected conversation`() async throws {
        let vm = OpenClawChatViewModel(sessionKey: "main", transport: SessionActionTransport())
        let session = try JSONDecoder().decode(OpenClawChatSessionEntry.self, from: Data(#"""
        {"key":"agent:research:release-plan","sessionId":"session-123","label":"Release plan"}
        """#.utf8))
        var offsets: [Int] = []
        let connection = try sidebarMenuConnection { request in
            #expect(request.method == "chat.history")
            #expect(request.params["sessionKey"]?.value as? String == "agent:research:release-plan")
            #expect(request.params["agentId"]?.value as? String == "research")
            let offset = try #require(request.params["offset"]?.value as? Int)
            offsets.append(offset)
            let message = offset == 0 ? "newer answer" : "older question"
            let payload: [String: Any] = [
                "sessionId": "session-123",
                "totalMessages": 2,
                "deltaCursor": "cursor-1",
                "sessionInfo": ["activeLeafEntryId": "leaf-1"],
                "hasMore": offset == 0,
                "nextOffset": 1,
                "messages": [[
                    "role": offset == 0 ? "assistant" : "user",
                    "timestamp": offset == 0 ? 2000 : 1000,
                    "content": [["type": "text", "text": message]],
                ]],
            ]
            return try JSONSerialization.data(withJSONObject: payload)
        }
        let markdown = try await vm.sidebarMarkdown(session: session, connection: connection)
        #expect(offsets == [0, 1])
        let older = try #require(markdown.range(of: "older question"))
        let newer = try #require(markdown.range(of: "newer answer"))
        #expect(older.lowerBound < newer.lowerBound)
        #expect(markdown.hasPrefix("# Release plan"))
        #expect(vm.sessionKey == "main")
    }

    @Test(arguments: ["sessionId", "nextOffset"])
    func `sidebar Markdown refuses mixed or nonadvancing transcript pages`(_ changedField: String) async throws {
        let vm = OpenClawChatViewModel(sessionKey: "main", transport: SessionActionTransport())
        let session = try JSONDecoder().decode(OpenClawChatSessionEntry.self, from: Data(#"""
        {"key":"agent:research:release-plan","sessionId":"session-123"}
        """#.utf8))
        var call = 0
        let connection = try sidebarMenuConnection { _ in
            call += 1
            var payload: [String: Any] = [
                "sessionId": "session-123",
                "totalMessages": 2,
                "deltaCursor": "cursor-1",
                "sessionInfo": ["activeLeafEntryId": "leaf-1"],
                "hasMore": call == 1,
                "nextOffset": 1,
                "messages": [[
                    "role": "assistant",
                    "content": [["type": "text", "text": "answer"]],
                ]],
            ]
            if call > 1 || changedField == "nextOffset" {
                switch changedField {
                case "sessionId": payload[changedField] = "replacement"
                default: payload[changedField] = 0
                }
            }
            return try JSONSerialization.data(withJSONObject: payload)
        }
        await #expect { try await vm.sidebarMarkdown(session: session, connection: connection) } throws: { error in
            (error as NSError).domain == "SessionMenu" && (error as NSError).code == 1
        }
    }

    @Test func `sidebar Markdown preserves repeated projected messages while removing page overlap`() async throws {
        let vm = OpenClawChatViewModel(sessionKey: "main", transport: SessionActionTransport())
        let session = try JSONDecoder().decode(
            OpenClawChatSessionEntry.self,
            from: Data(#"{"key":"agent:research:thread"}"#.utf8))
        var count = 0
        let connection = try sidebarMenuConnection { _ in
            count += 1
            let overlap = "{\"role\":\"assistant\",\"timestamp\":1,\"content\":\"Repeated\",\"__openclaw\":{\"id\":\"row-1\",\"seq\":1,\"recordTimestampMs\":\(count)}}"
            let sibling = "{\"role\":\"assistant\",\"timestamp\":1,\"content\":\"Sibling projection\",\"__openclaw\":{\"id\":\"row-1\",\"seq\":1}}"
            let rows = count == 1 ? "\(overlap),\(overlap),\(sibling)" : "\(overlap),\(sibling)"
            return Data(
                "{\"sessionId\":\"s-1\",\"totalMessages\":3,\"deltaCursor\":\"cursor-1\",\"hasMore\":\(count == 1),\"nextOffset\":1,\"messages\":[\(rows)]}"
                    .utf8)
        }
        let markdown = try await vm.sidebarMarkdown(session: session, connection: connection)
        #expect(markdown.components(separatedBy: "Repeated").count - 1 == 2)
        #expect(markdown.components(separatedBy: "Sibling projection").count - 1 == 1)
    }
}
#endif
