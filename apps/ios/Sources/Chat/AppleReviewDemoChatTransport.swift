import Foundation
import OpenClawChatUI
import OpenClawProtocol
import Synchronization

enum AppleReviewDemoMode {
    static let setupCode = "APPLE-REVIEW-DEMO"
    static let gatewayName = "Apple Review Demo Gateway"
    static let gatewayAddress = "Local demo mode"
    static let gatewayID = "apple-review-demo"

    static func isSetupCode(_ value: String) -> Bool {
        value.trimmingCharacters(in: .whitespacesAndNewlines)
            .localizedCaseInsensitiveCompare(self.setupCode) == .orderedSame
    }
}

struct LocalChatFixture {
    let sessionKey: String
    let defaultAgentID: String
    let sessionIDPrefix: String
    let displayName: String
    let subject: String
    let modelProvider: String
    let modelID: String
    let modelName: String
    let modelSelectionTarget: String
    let additionalModels: [OpenClawChatModelChoice]
    let responsePrefix: String
    let seedMessages: [String]
    let agents: [AgentSummary]

    static let appleReviewDemo = LocalChatFixture(
        sessionKey: "main",
        defaultAgentID: "main",
        sessionIDPrefix: "apple-review-demo",
        displayName: "Apple Review Demo",
        subject: "Gateway review flow",
        modelProvider: "demo",
        modelID: "local-demo",
        modelName: "Apple Review Demo",
        modelSelectionTarget: "session",
        additionalModels: [],
        responsePrefix: "Demo mode is active.",
        seedMessages: [
            """
            Apple Review demo mode is active. This local chat transport lets reviewers inspect the iOS app \
            without a private Gateway.
            """,
        ],
        agents: [
            AgentSummary(
                id: "main",
                name: "Main",
                identity: ["emoji": AnyCodable("OC")],
                workspace: "Apple Review Demo",
                workspacegit: false,
                model: ["provider": AnyCodable("demo"), "model": AnyCodable("local-demo")],
                agentruntime: ["kind": AnyCodable("local")],
                thinkinglevels: nil,
                thinkingoptions: ["auto", "low", "medium"],
                thinkingdefault: "auto"),
        ])

    static let appScreenshots = LocalChatFixture(
        sessionKey: "main",
        defaultAgentID: "main",
        sessionIDPrefix: "screenshot-fixture",
        displayName: "Molty",
        subject: "Mobile command center",
        modelProvider: "openai",
        modelID: "gpt-5.6-sol",
        modelName: "GPT-5.6",
        modelSelectionTarget: "global",
        additionalModels: [
            OpenClawChatModelChoice(
                modelID: "claude-opus-4-1",
                name: "Claude Opus 4.1",
                provider: "anthropic",
                contextWindow: 200_000),
        ],
        responsePrefix: "OpenClaw is connected to your gateway.",
        seedMessages: ProcessInfo.processInfo.arguments.contains("--openclaw-empty-chat-fixture")
            ? []
            : [
                "Ready when you are. I can check a project, coordinate an agent, or prepare the next step.",
                """
                A small release workflow:

                ```mermaid
                flowchart TD
                  Draft --> Review
                  Review --> Ship
                ```
                """,
            ],
        agents: [
            AgentSummary(
                id: "main",
                name: "Molty",
                identity: ["emoji": AnyCodable("M")],
                workspace: "OpenClaw",
                workspacegit: false,
                model: ["provider": AnyCodable("openai"), "model": AnyCodable("gpt-5.6-sol")],
                agentruntime: ["kind": AnyCodable("gateway")],
                thinkinglevels: nil,
                thinkingoptions: ["auto", "low", "medium", "high"],
                thinkingdefault: "auto"),
            AgentSummary(
                id: "research",
                name: "Research",
                identity: ["emoji": AnyCodable("RS")],
                workspace: "OpenClaw",
                workspacegit: false,
                model: ["provider": AnyCodable("openai"), "model": AnyCodable("gpt-5.6-sol")],
                agentruntime: ["kind": AnyCodable("gateway")],
                thinkinglevels: nil,
                thinkingoptions: ["auto", "low", "medium", "high"],
                thinkingdefault: "medium"),
            AgentSummary(
                id: "automation",
                name: "Automation",
                identity: ["emoji": AnyCodable("AU")],
                workspace: "OpenClaw",
                workspacegit: false,
                model: ["provider": AnyCodable("openai"), "model": AnyCodable("gpt-5.6-sol")],
                agentruntime: ["kind": AnyCodable("gateway")],
                thinkinglevels: nil,
                thinkingoptions: ["auto", "low", "medium", "high"],
                thinkingdefault: "auto"),
        ])
}

struct LocalFixtureChatTransport: OpenClawChatGoalTransport, OpenClawChildStopTransport, ChatPRReaderTransport {
    func prepareChildStop(_ target: OpenClawChildStopTarget) async -> OpenClawChildStopAction? {
        guard ActivityPillsFixture.isEnabled, ActivityPillsFixture.child(forKey: target.key) != nil else { return nil }
        return OpenClawChildStopAction(target: target) { try await self.store.stopChild(target) }
    }

    func pullRequestOverview(url: String, sessionKey _: String, refresh _: Bool) async throws -> Data? {
        #if DEBUG
        let args = ProcessInfo.processInfo.arguments
        guard ActivityPillsFixture.isEnabled, let i = args.firstIndex(of: "--pr-reader-fixtures"), i + 1 < args.count,
              let docs = try JSONSerialization.jsonObject(with: Data(args[i + 1].utf8)) as? [[String: Any]],
              let doc = docs.first(where: { $0["url"] as? String == url }) else { return nil }
        if ActivityPillsFixture.holdsReads { try await Task.sleep(for: .seconds(3)) }
        return try JSONSerialization.data(withJSONObject: doc)
        #else
        return nil
        #endif
    }

    func goalControls() async -> (update: Bool, clear: Bool) {
        (true, true)
    }

    func mutateGoal(_ mutation: OpenClawChatGoalMutation) async throws -> Data {
        if ActivityPillsFixture.failsReads { throw OpenClawChatTransportSendError.notDispatched }
        return try await self.store.mutateGoal(mutation)
    }

    private let fixture: LocalChatFixture
    private let store: LocalFixtureChatStore
    private let reactionsRouteID = UUID()

    init(fixture: LocalChatFixture) {
        self.fixture = fixture
        self.store = LocalFixtureChatStore(fixture: fixture)
    }

    func createSession(
        key: String,
        label _: String?,
        parentSessionKey _: String?,
        worktree _: Bool?) async throws -> OpenClawChatCreateSessionResponse
    {
        await self.store.createSession(key: key)
    }

    func createSession(
        key: String,
        label _: String?,
        agentID: String?,
        parentSessionKey _: String?,
        worktree: Bool?,
        worktreeBaseRef: String?) async throws -> OpenClawChatCreateSessionResponse
    {
        let normalizedAgentID = agentID?
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .lowercased()
        let requestedAgentID = normalizedAgentID?.isEmpty == false
            ? normalizedAgentID
            : self.fixture.defaultAgentID
        guard self.fixture.agents.contains(where: { $0.id.lowercased() == requestedAgentID }) else {
            throw Self.newSessionOptionsError("The selected fixture agent is unavailable.")
        }
        // Fixtures advertise no Git workspaces. Reject advanced inputs instead
        // of reporting a session that ignored the selected worktree contract.
        guard worktree != true, worktreeBaseRef == nil else {
            throw Self.newSessionOptionsError("Worktree sessions are unavailable in local fixture mode.")
        }
        return await self.store.createSession(key: key)
    }

    func requestHistory(sessionKey: String) async throws -> OpenClawChatHistoryPayload {
        if ActivityPillsFixture.nativeChildChat, ActivityPillsFixture.child(forKey: sessionKey) != nil {
            let state = await self.store.childSnapshot(sessionKey)
            if let child = try await ActivityPillsFixture.history(
                sessionKey: sessionKey,
                stopped: state.stopped,
                liveText: state.liveText) { return child }
        } else if let child = try await ActivityPillsFixture.history(sessionKey: sessionKey) { return child }
        return try await self.store.historyWithParticipation(sessionKey: sessionKey)
    }

    func watchSessionPullRequests(sessionKeys: [String]) async throws -> Bool? {
        guard ActivityPillsFixture.isEnabled, !ActivityPillsFixture.goalOnly, !ActivityPillsFixture.statusMarks,
              let key = sessionKeys.first, ActivityPillsFixture.child(forKey: key) == nil else { return nil }
        let store = self.store
        Task {
            // After the view model records the watch, as a Gateway's first push would arrive.
            try? await Task.sleep(for: .milliseconds(300))
            await store.publish(.sessionPullRequestsChanged(OpenClawSessionPullRequestsChangedEvent(
                sessions: [key: ScreenshotFixtureMode.chatInfoEnabled
                    ? .init(pullRequests: Array(ActivityPillsFixture.pullRequests().pullRequests.prefix(1)))
                    : ActivityPillsFixture.pullRequests()])))
        }
        return true
    }

    func acquireReactionsRouteLease() async -> OpenClawChatReactionsRouteLease? {
        guard ScreenshotFixtureMode.reactionsEnabled else { return nil }
        let store = self.store
        return OpenClawChatReactionsRouteLease(
            routeID: self.reactionsRouteID,
            access: OpenClawChatReactionAccess(
                role: "operator",
                scopes: ["operator.admin"],
                sessionCap: "write",
                methods: ["session.reactions.list", "session.reactions.set"],
                userID: "fixture-you"),
            isCurrent: { true },
            list: { sessionKey, _ in
                await store.listReactions(sessionKey: sessionKey)
            },
            set: { sessionKey, agentID, messageID, emoji, remove in
                try await store.setReaction(
                    sessionKey: sessionKey,
                    agentID: agentID,
                    messageID: messageID,
                    emoji: emoji,
                    remove: remove)
            })
    }

    func acquireCollaborationRouteLease() async -> OpenClawChatCollaborationRouteLease? {
        guard LocalFixtureChatStore.sharedChatFixture else { return nil }
        let store = self.store
        return OpenClawChatCollaborationRouteLease(
            routeID: self.reactionsRouteID,
            methods: LocalFixtureChatStore.collaborationMethods,
            userID: "fixture-you",
            connectionID: "fixture-conn",
            hasMultiplePeople: !LocalFixtureChatStore.sharedChatSingleUser,
            isCurrent: { true },
            send: { request in try await store.collaborationResponse(request) })
    }

    func acquireModelSignInContext(agentID: String?) async -> OpenClawChatModelSignInContext? {
        guard self.fixture.sessionIDPrefix == "screenshot-fixture",
              ScreenshotFixtureMode.modelSignInScenario != nil,
              await ModelSignInFixture.shared.supportsSignIn
        else { return nil }
        return await ModelSignInFixture.shared.context(agentID: agentID ?? self.fixture.defaultAgentID)
    }

    func listModels(agentID _: String?) async throws -> [OpenClawChatModelChoice] {
        if ScreenshotFixtureMode.modelSignInScenario == "provider-detail" {
            return try OpenClawChatGatewayPayloadCodec.decodeModelChoices(Data(#"""
            {"models":[
              {"id":"claude-sonnet-4","name":"Claude Sonnet 4","provider":"claude-cli","available":true},
              {"id":"claude-sonnet-4","name":"Claude Sonnet 4","provider":"anthropic","available":true},
              {"id":"openai/gpt-4.1","name":"GPT-4.1","provider":"clawrouter","available":true},
              {"id":"anthropic/claude-sonnet-4","name":"Claude Sonnet 4","provider":"clawrouter","available":true}
            ]}
            """#.utf8))
        }
        if ScreenshotFixtureMode.modelSignInScenario == "empty" { return [] }
        if ProcessInfo.processInfo.arguments.contains("--openclaw-unavailable-model-fixture") {
            return try OpenClawChatGatewayPayloadCodec.decodeModelChoices(Data(#"""
            {"models":[
              {"id":"gpt-5.6-sol","name":"GPT-5.6","provider":"openai",
               "available":true,"contextWindow":128000},
              {"id":"claude-opus-4-1","name":"Claude Opus 4.1","provider":"anthropic",
               "available":false,"unavailableReason":"missing-auth","contextWindow":200000}
            ]}
            """#.utf8))
        }
        if ProcessInfo.processInfo.arguments.contains("--openclaw-selected-model-auth-failure-fixture") {
            return try OpenClawChatGatewayPayloadCodec.decodeModelChoices(Data(#"""
            {"models":[
              {"id":"gpt-5.6-sol","name":"GPT-5.6","provider":"openai",
               "available":false,"unavailableReason":"auth-failed","contextWindow":128000},
              {"id":"claude-opus-4-1","name":"Claude Opus 4.1","provider":"anthropic",
               "available":true,"contextWindow":200000}
            ]}
            """#.utf8))
        }
        var choices = [
            OpenClawChatModelChoice(
                modelID: self.fixture.modelID,
                name: self.fixture.modelName,
                provider: self.fixture.modelProvider,
                contextWindow: 128_000,
                supportsFastMode: true),
        ] + self.fixture.additionalModels
        if let marks = ScreenshotFixtureMode.providerMarksModels {
            choices += marks
        }
        if ScreenshotFixtureMode.composerModelLayout {
            choices += [
                OpenClawChatModelChoice(
                    modelID: "atlas-extended",
                    name: "Atlas Extended Context Research Preview",
                    provider: "openai",
                    contextWindow: nil,
                    reasoning: false,
                    supportsFastMode: true),
                OpenClawChatModelChoice(
                    modelID: "nova-extended",
                    name: "Nova Extended Context Research Preview",
                    provider: "openai",
                    contextWindow: nil,
                    reasoning: false,
                    supportsFastMode: false),
            ]
        }
        if ScreenshotFixtureMode.modelSignInScenario != nil,
           await ModelSignInFixture.shared.providersNeedingSignIn.contains("xai")
        {
            choices += try OpenClawChatGatewayPayloadCodec.decodeModelChoices(Data(#"""
            {"models":[{"id":"grok-5","name":"Grok 5","provider":"xai",
              "available":false,"unavailableReason":"missing-auth","contextWindow":256000}]}
            """#.utf8))
        } else if ScreenshotFixtureMode.modelSignInScenario != nil {
            choices.append(OpenClawChatModelChoice(
                modelID: "grok-5", name: "Grok 5", provider: "xai", contextWindow: 256_000))
        }
        return choices
    }

    func loadModelCatalog(
        sessionKey _: String,
        agentID: String?) async throws -> OpenClawChatModelCatalogSnapshot
    {
        if ScreenshotFixtureMode.slowModelCatalogEnabled {
            try await Task.sleep(for: .seconds(6))
        }
        let choices = try await self.listModels(agentID: agentID)
        return OpenClawChatModelCatalogSnapshot(
            choices: choices,
            availabilityIsSessionScoped: true)
    }

    func isSwarmEnabled(sessionKey _: String) async throws -> Bool {
        ProcessInfo.processInfo.arguments.contains("--openclaw-swarm-chat-fixture")
    }

    func sendMessage(
        sessionKey: String,
        message: String,
        thinking _: String,
        idempotencyKey: String,
        attachments: [OpenClawChatAttachmentPayload]) async throws -> OpenClawChatSendResponse
    {
        if ScreenshotFixtureMode.failsSends { throw ScreenshotFixtureMode.sendTimeoutError }
        if let delay = ScreenshotFixtureMode.replyDelay {
            try await Task.sleep(for: delay)
        }
        return await self.store.sendMessage(
            sessionKey: sessionKey,
            message: message,
            runId: idempotencyKey,
            attachments: attachments)
    }

    func abortRun(sessionKey: String, runId: String) async throws {
        await self.store.abortRun(sessionKey: sessionKey, runId: runId)
    }

    func listSessions(
        limit _: Int?,
        search: String?,
        archived: Bool) async throws -> OpenClawChatSessionsListResponse
    {
        let response = try await store.sessions()
        var sessions = response.sessions
        await ActivityPillsFixture.decorate(sessions: &sessions, stoppedAt: self.store.stoppedChildAt)
        if ScreenshotFixtureMode.groupControlsEnabled { sessions += await DrawerGroupFixture.store.sessions() }
        if ScreenshotFixtureMode.sessionStatesEnabled { sessions += ScreenshotFixtureMode.sessionStateRows() }
        if ScreenshotFixtureMode.sessionFamiliesEnabled { sessions += ScreenshotFixtureMode.sessionFamilyRows() }
        if ScreenshotFixtureMode.toolFailuresEnabled {
            sessions += ScreenshotFixtureMode.toolFailureChats.map { chat in
                var entry = OpenClawChatSessionEntry(key: chat.key, parentSessionKey: self.fixture.sessionKey)
                entry.label = chat.label
                return entry
            }
        }
        let archivedIDs = LocalFixtureChatStore.archivedSessionIDs.withLock { $0 }
        sessions = sessions.compactMap { entry in
            let isArchived = entry.archived == true || entry.sessionId.map(archivedIDs.contains) == true
            guard isArchived == archived else { return nil }
            var entry = entry
            entry.archived = isArchived
            return entry
        }
        if let search {
            sessions = OpenClawChatSessionListOrganizer.filter(sessions, search: search)
        }
        return OpenClawChatSessionsListResponse(
            ts: response.ts,
            path: response.path,
            count: sessions.count,
            defaults: response.defaults,
            sessions: sessions)
    }

    // swiftlint:disable:next function_parameter_count
    func patchSession(
        key: String,
        expectedSessionID: String?,
        label: String??,
        category: String??,
        color: String??,
        pinned: Bool?,
        archived: Bool?,
        unread: Bool?) async throws
    {
        guard let archived, label == nil, category == nil, color == nil, pinned == nil, unread == nil else {
            throw OpenClawChatTransportSendError.notDispatched
        }
        try await self.store.setSessionArchived(
            key: key,
            expectedSessionID: expectedSessionID,
            archived: archived)
    }

    func loadAgents(onUpdate: @escaping OpenClawChatAgentCatalogUpdate) async throws {
        await onUpdate(OpenClawChatAgentsListResponse(
            defaultId: self.fixture.defaultAgentID,
            agents: self.fixture.agents.map {
                OpenClawChatAgentChoice(
                    id: $0.id,
                    name: $0.name,
                    workspaceGit: $0.workspacegit)
            }))
    }

    func listQuestions() async throws -> [QuestionRecord] {
        let arguments = ProcessInfo.processInfo.arguments
        let now = Int(Date().timeIntervalSince1970 * 1000)
        if arguments.contains("--openclaw-desktop-question-fixture") {
            return [
                QuestionRecord(
                    id: "screenshot-desktop-question",
                    questions: [
                        Question(
                            questionid: "manual-step",
                            header: "Manual step",
                            question: "Finish signing in on the desktop",
                            desktop: ["source": AnyCodable([
                                "kind": AnyCodable("environment"),
                                "environmentId": AnyCodable("screenshot-desktop"),
                            ])],
                            options: [],
                            isother: true),
                    ],
                    agentid: self.fixture.defaultAgentID,
                    sessionkey: self.fixture.sessionKey,
                    runid: "screenshot-desktop-question-run",
                    createdatms: now,
                    expiresatms: now + 600_000,
                    status: .pending),
            ]
        }
        return []
    }

    func listChildSessions(parentKey: String) async throws -> OpenClawChatChildSessionsResult {
        if let children = try await ActivityPillsFixture.childSessions(
            parentKey: parentKey,
            stoppedAt: self.store.stoppedChildAt) { return children }
        let mainKey = "agent:\(self.fixture.defaultAgentID):\(self.fixture.sessionKey)"
        guard ProcessInfo.processInfo.arguments.contains("--openclaw-swarm-chat-fixture"),
              parentKey == self.fixture.sessionKey || parentKey == mainKey
        else {
            return OpenClawChatChildSessionsResult(rows: [], isComplete: true)
        }
        let groupID = "research"
        return OpenClawChatChildSessionsResult(rows: [
            self.swarmChild("polling", "National polling", status: "done", groupID: groupID, parentKey: parentKey),
            self.swarmChild("work", "Work and labor", status: "running", groupID: groupID, parentKey: parentKey),
            self.swarmChild("health", "Health", status: "running", groupID: groupID, parentKey: parentKey),
            self.swarmChild(
                "trust",
                "Governance and trust",
                status: nil,
                groupID: groupID,
                parentKey: parentKey,
                queued: true),
            self.swarmChild("media", "Media signals", status: "failed", groupID: groupID, parentKey: parentKey),
        ], isComplete: true)
    }

    private func swarmChild(
        _ key: String,
        _ label: String,
        status: String?,
        groupID: String,
        parentKey: String,
        queued: Bool = false) -> OpenClawChatSessionEntry
    {
        OpenClawChatSessionEntry(
            key: "agent:main:subagent:\(key)",
            kind: "direct",
            displayName: label,
            updatedAt: 1,
            modelProvider: self.fixture.modelProvider,
            model: self.fixture.modelID,
            contextTokens: 128_000,
            parentSessionKey: parentKey,
            spawnedBy: parentKey,
            status: status,
            hasActiveRun: status == "running",
            subagentRunState: queued ? "active" : nil,
            swarmGroupId: groupID,
            swarmPhase: "Research",
            swarmPhaseRank: 0,
            swarmLog: "Comparing labor, education, health, trust, and media signals.")
    }

    func setSessionModel(sessionKey: String, model: String?) async throws {
        _ = try await self.store.patchSessionSettings(
            sessionKey: sessionKey,
            patch: OpenClawChatSessionSettingsPatch(model: .some(model)))
    }

    func setSessionThinking(sessionKey: String, thinkingLevel: String) async throws {
        _ = try await self.store.patchSessionSettings(
            sessionKey: sessionKey,
            patch: OpenClawChatSessionSettingsPatch(thinkingLevel: .some(thinkingLevel)))
    }

    func patchSessionSettings(
        sessionKey: String,
        agentID _: String?,
        patch: OpenClawChatSessionSettingsPatch) async throws -> OpenClawChatModelPatchResult?
    {
        try await self.store.patchSessionSettings(sessionKey: sessionKey, patch: patch)
    }

    func requestHealth(timeoutMs _: Int) async throws -> Bool {
        true
    }

    /// The held screenshot run resolves only when the real composer aborts it.
    func waitForRunCompletion(runId: String, timeoutMs _: Int) async -> OpenClawChatRunObservation {
        await self.store.runObservation(runId: runId)
    }

    func events() -> AsyncStream<OpenClawChatTransportEvent> {
        AsyncStream { continuation in
            continuation.yield(.health(ok: true))
            Task {
                await self.store.setEventContinuation(continuation)
            }
        }
    }

    func resetSession(sessionKey _: String) async throws {
        await self.store.reset()
    }

    func compactSession(sessionKey _: String) async throws {}

    private static func newSessionOptionsError(_ description: String) -> NSError {
        NSError(
            domain: "LocalFixtureChatTransport",
            code: 1,
            userInfo: [NSLocalizedDescriptionKey: description])
    }
}

actor LocalFixtureChatStore {
    private let fixture: LocalChatFixture
    static let archivedSessionIDs = Mutex<Set<String>>([])
    var messages: [OpenClawChatMessage]
    private var modelID: String
    private var thinkingLevel: String?
    private var fastMode: OpenClawChatFastMode?
    private var verboseLevel: String?
    private var permissionMode: OpenClawChatPermissionMode? = .guarded
    private var toolOverrides: OpenClawChatSessionToolOverrides?
    private var reactionOverrides: [String: [OpenClawChatReactionSummary]] = [:]
    private var nestedSuccessPending = false

    init(fixture: LocalChatFixture) {
        self.fixture = fixture
        self.messages = PhotoAlbumFixture.messages ?? Self.seedMessages(fixture: fixture)
        self.modelID = fixture.modelID
        if Self.playsToolRunFixture || Self.commandStretchModel != nil {
            self.activeRunID = Self.toolRunID
            self.messages = Self.toolRunSeed()
        }
        if ProcessInfo.processInfo.arguments.contains("--openclaw-goal-running-fixture") {
            self.activeRunID = "fixture-goal-run"
        }
    }

    func createSession(key: String) -> OpenClawChatCreateSessionResponse {
        OpenClawChatCreateSessionResponse(ok: true, key: key, sessionId: "\(self.fixture.sessionIDPrefix)-\(key)")
    }

    func history(sessionKey: String) throws -> OpenClawChatHistoryPayload {
        let owner = ScreenshotFixtureMode.progressCardEnabled || ScreenshotFixtureMode.progressBarEnabled
            || ActivityPillsFixture.isEnabled
            ? self.fixture.defaultAgentID : nil
        let normalizedSessionKey = Self.normalizedSessionKey(sessionKey, fallback: self.fixture.sessionKey)
        var startupSnapshot = self.toolRunSnapshot(sessionKey: normalizedSessionKey)
        if ProcessInfo.processInfo.arguments.contains("--openclaw-startup-status-fixture"),
           let runID = self.activeRunID
        {
            let wire = try JSONSerialization.data(withJSONObject: [[
                "runId": runID,
                "seq": 1,
                "stream": "run_status",
                "data": ["phase": "starting_model"],
            ]])
            let events = try JSONDecoder().decode([OpenClawAgentEventPayload].self, from: wire)
            startupSnapshot = OpenClawChatInFlightRun(runId: runID, text: "", events: events)
        }
        if ProcessInfo.processInfo.arguments.contains("--openclaw-external-run-fixture"),
           let runID = self.activeRunID
        {
            startupSnapshot = OpenClawChatInFlightRun(runId: runID, text: "", events: self.externalRunEvents)
        }
        if Self.playsWorkingLineFixture, let runID = self.activeRunID {
            startupSnapshot = OpenClawChatInFlightRun(runId: runID, text: "", events: self.fixtureToolEvents)
        }
        let historyMessages: [OpenClawChatMessage] = if ScreenshotFixtureMode.chatSwitchEnabled {
            Self.chatSwitchTranscript(
                secondSession: normalizedSessionKey == ScreenshotFixtureMode.chatSwitchSecondSessionKey)
        } else {
            self.messages
        }
        var historyWireMessages = try ScreenshotFixtureMode.turnPresentationEnabled
            ? ToolActivityFixtures.turnPresentation()
            : ScreenshotFixtureMode.toolFailuresEnabled
            ? ToolActivityFixtures.toolFailures()
            : JSONDecoder().decode([AnyCodable].self, from: JSONEncoder().encode(historyMessages))
        if ProcessInfo.processInfo.arguments.contains("--openclaw-activity-outcomes-fixture") {
            historyWireMessages = try ToolActivityFixtures.activityOutcomes()
        }
        if ProcessInfo.processInfo.arguments.contains("--openclaw-command-group-fixture") {
            historyWireMessages = try ToolActivityFixtures.commandGroup()
        }
        if ProcessInfo.processInfo.arguments.contains("--openclaw-image-review-tools-fixture") {
            historyWireMessages = try ToolActivityFixtures.imageReview()
        }
        let arguments = ProcessInfo.processInfo.arguments
        if arguments.contains("--openclaw-long-chat-fixture") ||
            (arguments.contains("--openclaw-step-labels-fixture") && !arguments
                .contains("--openclaw-nested-tools-fixture"))
        {
            // These fixtures exercise Worked, which folds only when the recorded author is OpenAI.
            historyWireMessages = historyWireMessages.map { row in
                guard var message = row.dictionaryValue, message["role"]?.stringValue == "assistant" else {
                    return row
                }
                message["provider"] = AnyCodable("openai")
                message["model"] = AnyCodable("gpt-5.4")
                return AnyCodable(message)
            }
        }
        if let stretch = try self.commandStretchHistory(sessionKey: normalizedSessionKey) {
            (historyWireMessages, startupSnapshot) = stretch
        }
        historyWireMessages += self.importedToolRows
        var historyActivity = try self.importedToolRows.isEmpty ? nil : Self.importedHistoryActivity()
        if ProcessInfo.processInfo.arguments.contains("--openclaw-activity-outcomes-fixture") {
            historyActivity = try ToolActivityFixtures.outcomeStatuses()
        }
        if ProcessInfo.processInfo.arguments.contains("--openclaw-step-labels-fixture") {
            historyActivity = try ToolActivityFixtures.stepLabels()
        }
        if ProcessInfo.processInfo.arguments.contains("--openclaw-nested-tools-fixture") {
            let nested = try ToolActivityFixtures.nestedTools(successPending: self.nestedSuccessPending)
            historyWireMessages.insert(contentsOf: nested.messages, at: 0)
            historyActivity = (historyActivity ?? []) + nested.activity
        }
        if let sent = try ToolActivityFixtures.sentMessageHistory() {
            historyWireMessages = sent
        }
        if let commands = try ToolActivityFixtures.commandHistory(sessionKey: normalizedSessionKey) {
            historyWireMessages = commands
        }
        if let clockMedia = try ScreenshotFixtureMode.clockMediaHistory() {
            historyWireMessages = clockMedia
        }
        #if DEBUG
        if ProcessInfo.processInfo.arguments.contains("--openclaw-clawhub-fixture") {
            historyWireMessages = try JSONDecoder().decode([AnyCodable].self, from: Data(#"""
            [{"role":"user","__openclaw":{"id":"plugin-question"},
              "content":[{"type":"text","text":"Which plugins could help with our release?"}]},
             {"role":"assistant","__openclaw":{"id":"plugin-reply"},"content":[
             {"type":"text","text":"These three plugins can help:"},
             {"type":"clawhub","kind":"plugin","id":"ch_github","name":"GitHub","official":true,"installed":false},
             {"type":"clawhub","kind":"plugin","id":"ch_notes","name":"Release Notes",
              "official":false,"installed":false},
             {"type":"clawhub","kind":"plugin","id":"ch_slack","name":"Slack","official":true,"installed":true}]}]
            """#.utf8))
            if ProcessInfo.processInfo.arguments.contains("--openclaw-clawhub-cards-only") {
                historyWireMessages = try JSONDecoder().decode([AnyCodable].self, from: Data(#"""
                [{"role":"assistant","__openclaw":{"id":"plugin-cards-only"},"content":[
                 {"type":"clawhub","kind":"plugin","id":"ch_github","name":"GitHub"}]}]
                """#.utf8))
            }
        }
        #endif
        if let tiles = try ResourceTileFixture.history() {
            historyWireMessages = tiles
        }
        if ProcessInfo.processInfo.arguments.contains("--openclaw-reaction-tool-fixture") {
            historyActivity = try JSONDecoder().decode([OpenClawChatHistoryActivity].self, from: Data(
                #"[{"messageId":"reaction-call","items":[]}]"#.utf8))
        }
        return try OpenClawChatHistoryPayload(
            sessionKey: normalizedSessionKey,
            sessionId: "\(self.fixture.sessionIDPrefix)-\(normalizedSessionKey)",
            messages: historyWireMessages,
            thinkingLevel: self.thinkingLevel,
            // The progress card is read only for a session whose owner the history names.
            sessionInfo: OpenClawChatSessionInfo(
                hasActiveRun: self.historyRunID(normalizedSessionKey) != nil,
                activeRunIds: self.historyRunID(normalizedSessionKey).map { [$0] },
                key: owner.map { "agent:\($0):\(normalizedSessionKey)" },
                agentId: owner),
            inFlightRun: startupSnapshot ?? self.duplicateReplaySessionKey.flatMap { _ in
                self.activeRunID.map { OpenClawChatInFlightRun(runId: $0, text: "") }
            } ?? (ProcessInfo.processInfo.arguments.contains("--openclaw-streaming-layout-fixture")
                ? self.activeRunID.map {
                    OpenClawChatInFlightRun(
                        runId: $0,
                        text: String(repeating: "Streaming layout response. ", count: 12))
                } : nil),
            activity: historyActivity)
    }

    func sendMessage(
        sessionKey: String,
        message: String,
        runId: String,
        attachments: [OpenClawChatAttachmentPayload] = []) -> OpenClawChatSendResponse
    {
        if self.fixture.sessionIDPrefix == "screenshot-fixture",
           ProcessInfo.processInfo.arguments.contains("--openclaw-screenshot-mode"),
           ProcessInfo.processInfo.arguments.contains("--openclaw-nested-tools-fixture"),
           ["main", "agent:main:main"].contains(sessionKey),
           message == "Transition the nested success fixture to pending"
        {
            // This store owns both history content and its canonical descriptor. The normal
            // terminal-ok send refresh reads the changed history; no timer or model poke.
            self.nestedSuccessPending = true
            return OpenClawChatSendResponse(runId: runId, status: "ok")
        }
        let now = Date().timeIntervalSince1970 * 1000
        let userMessage = OpenClawChatMessage(
            role: "user",
            content: [.init(type: "text", text: message)] + attachments.map {
                .init(type: $0.type, mimeType: $0.mimeType, fileName: $0.fileName, content: .init($0.content))
            },
            timestamp: now,
            transcriptMessageID: "\(runId):user",
            idempotencyKey: "\(runId):user")
        if ScreenshotFixtureMode.composerModelLayout { self.sentComposerDraftKey = sessionKey }
        self.messages.append(userMessage)
        self.publishReactions(for: userMessage, sessionKey: sessionKey)
        if ProcessInfo.processInfo.arguments.contains("--openclaw-dup-filter-fixture"),
           self.fixture.sessionIDPrefix == "screenshot-fixture"
        {
            self.activeRunID = runId
            self.duplicateReplaySessionKey = sessionKey
            self.duplicateReplayStarted = false
            return OpenClawChatSendResponse(runId: runId, status: "pending")
        }
        if Self.playsWorkingLineFixture, self.fixture.sessionIDPrefix == "screenshot-fixture" {
            self.activeRunID = runId
            Task { await self.playWorkingLine(sessionKey: sessionKey, runId: runId) }
            return OpenClawChatSendResponse(runId: runId, status: "started")
        }
        let trimmed = message.trimmingCharacters(in: .whitespacesAndNewlines)
        let subject = trimmed.isEmpty ? "that request" : "\"\(trimmed)\""
        if ScreenshotFixtureMode.holdsInitialChatRun,
           self.fixture.sessionIDPrefix == "screenshot-fixture",
           !self.heldInitialRun
        {
            self.heldInitialRun = true
            self.activeRunID = runId
            if ProcessInfo.processInfo.arguments.contains("--openclaw-startup-status-fixture") {
                let wire = try? JSONSerialization.data(withJSONObject: [
                    "runId": runId,
                    "sessionKey": sessionKey,
                    "state": "status",
                    "phase": "starting_model",
                    "seq": 1,
                ])
                if let wire, let event = try? JSONDecoder().decode(OpenClawChatEventPayload.self, from: wire) {
                    self.publish(.chat(event))
                }
            }
            return OpenClawChatSendResponse(runId: runId, status: "started")
        }
        let assistantMessage = Self.message(
            role: "assistant",
            text: """
            \(self.fixture.responsePrefix) I can help with \(subject), summarize current project context, \
            prepare agent actions, and keep the mobile workflow connected to the gateway.
            """,
            timestamp: now + 1,
            transcriptMessageID: "\(runId):assistant")
        self.messages.append(assistantMessage)
        self.publishReactions(for: assistantMessage, sessionKey: sessionKey)
        return OpenClawChatSendResponse(runId: runId, status: "ok")
    }

    private var duplicateReplaySessionKey: String?
    private var duplicateReplayStarted = false

    /// Replay begins from the run owner, after the send acknowledgment/history refresh.
    /// History carries no live text: only the assistant event can supply the second copy.
    private func replayDuplicateReply(sessionKey: String, runId: String, timestamp: Double) {
        let text = "The cobalt lighthouse is ready."
        let saved = Self.message(
            role: "assistant",
            text: text,
            timestamp: timestamp + 1,
            transcriptMessageID: "\(runId):assistant")
        self.messages.append(saved)
        self.publish(.sessionMessage(OpenClawSessionMessageEventPayload(
            sessionKey: sessionKey, message: saved, messageId: saved.transcriptMessageID, messageSeq: nil)))
        func emit(_ seq: Int, _ stream: String, _ data: [String: Any]) {
            self.emitFixtureAgentEvent(
                runId: runId, seq: seq, stream: stream, timestamp: timestamp + Double(seq + 1), data: data)
        }
        emit(1, "assistant", ["text": text])
        emit(2, "tool", [
            "phase": "start", "name": "read", "toolCallId": "dup-filter-receipt",
            "args": ["path": "dup-filter-inputs-received"],
        ])
        // The receipt is complete before retry: the working row should return to the retry phase.
        emit(
            3,
            "tool",
            ["phase": "result", "name": "read", "toolCallId": "dup-filter-receipt", "result": ["text": text]])
        emit(4, "usage", ["outputTokens": 485])
        emit(5, "run_status", ["phase": "retrying", "attempt": 2, "maxAttempts": 3])
    }

    var fixtureToolEvents: [OpenClawAgentEventPayload] = []

    private(set) var stoppedChildAt: [String: Double] = [:]
    var childLiveText: [String: String] = [:]
    var scheduledChildDelta: Set<String> = []

    private var sentComposerDraftKey: String?
    private var heldInitialRun = false
    var activeRunID: String?
    private var goal = ActivityPillsFixture.initialGoal

    private var eventContinuations: [UUID: AsyncStream<OpenClawChatTransportEvent>.Continuation] = [:]

    func setEventContinuation(_ continuation: AsyncStream<OpenClawChatTransportEvent>.Continuation) {
        // Chat and its session sidebar independently subscribe to the fixture transport.
        let id = UUID()
        self.eventContinuations[id] = continuation
        if self.fixture.sessionIDPrefix == "screenshot-fixture",
           ProcessInfo.processInfo.arguments.contains("--openclaw-external-run-fixture"),
           !self.externalRunStarted
        {
            self.externalRunStarted = true
            Task {
                try? await Task.sleep(for: .seconds(4))
                self.publishExternalRunStatus()
                try? await Task.sleep(for: .seconds(8))
                self.publishExternalRunTool()
                try? await Task.sleep(for: .seconds(6))
                self.finishExternalRunTool()
            }
        }
        self.startSharedChatTyping()
        continuation.onTermination = { [weak self] _ in
            Task { await self?.removeEventContinuation(id) }
        }
    }

    var sharedChatTypingStarted = false

    var importedToolRows: [AnyCodable] = []
    var toolRunReplayStarted = false

    private var externalRunStarted = false
    private var externalRunEvents: [OpenClawAgentEventPayload] = []

    private func publishExternalRunStatus() {
        self.activeRunID = "fixture-external-run"
        let wire = Data(#"""
        {"runId":"fixture-external-run","sessionKey":"main","state":"status",
         "phase":"starting_model","seq":1}
        """#.utf8)
        if let event = try? JSONDecoder().decode(OpenClawChatEventPayload.self, from: wire) {
            let statusWire = Data(#"""
            {"runId":"fixture-external-run","seq":1,"stream":"run_status","data":{"phase":"starting_model"}}
            """#.utf8)
            if let status = try? JSONDecoder().decode(OpenClawAgentEventPayload.self, from: statusWire) {
                self.externalRunEvents.append(status)
            }
            self.publish(.chat(event))
        }
    }

    private func publishExternalRunTool() {
        let wire = Data(#"""
        {"runId":"fixture-external-run","seq":2,"stream":"tool",
         "data":{"phase":"start","name":"read","toolCallId":"external-read",
                 "args":{"path":"external-fixture.txt"}}}
        """#.utf8)
        if let event = try? JSONDecoder().decode(OpenClawAgentEventPayload.self, from: wire) {
            self.externalRunEvents.append(event)
            self.publish(.agent(event))
        }
    }

    private func removeEventContinuation(_ id: UUID) {
        self.eventContinuations[id] = nil
    }

    func publish(_ event: OpenClawChatTransportEvent) {
        for continuation in self.eventContinuations.values {
            continuation.yield(event)
        }
    }

    func recordChildEnd(key: String, runID: String, error: String? = nil) {
        let end = Date().timeIntervalSince1970 * 1000
        self.stoppedChildAt[key] = end
        self.publish(.sessionsChanged(.init(
            sessionKey: key,
            agentId: "main",
            reason: "run",
            status: error == nil ? "aborted" : "failed",
            hasActiveRun: false,
            activeRunIds: [],
            endedAt: end)))
        self.publish(.chat(.init(
            runId: runID,
            sessionKey: key,
            state: error == nil ? "aborted" : "error",
            message: nil,
            errorMessage: error)))
    }

    func runObservation(runId: String) -> OpenClawChatRunObservation {
        if ActivityPillsFixture.nativeChildChat,
           let child = ActivityPillsFixture.children.first(where: { runId == "fixture-run-\($0.id)" })
        {
            return self.stoppedChildAt[child.key] == nil && child
                .status == "running" ? .checkAgain : .terminal(.completed)
        }
        if self.activeRunID == runId,
           let sessionKey = self.duplicateReplaySessionKey,
           !self.duplicateReplayStarted,
           !self.eventContinuations.isEmpty
        {
            self.duplicateReplayStarted = true
            self.replayDuplicateReply(
                sessionKey: sessionKey, runId: runId, timestamp: Date().timeIntervalSince1970 * 1000)
        }
        return self.activeRunID == runId ? .checkAgain : .terminal(.completed)
    }

    func abortRun(sessionKey: String, runId: String) {
        if ActivityPillsFixture.nativeChildChat, let child = ActivityPillsFixture.child(forKey: sessionKey),
           child.status == "running",
           self.stoppedChildAt[sessionKey] == nil, runId == "fixture-run-\(child.id)"
        {
            self.recordChildEnd(key: sessionKey, runID: runId)
            return
        }
        guard self.activeRunID == runId else { return }
        self.activeRunID = nil
        self.duplicateReplaySessionKey = nil
        self.duplicateReplayStarted = false
        self.publish(.chat(OpenClawChatEventPayload(
            runId: runId,
            sessionKey: sessionKey,
            state: "aborted",
            message: nil,
            errorMessage: nil)))
    }

    private var selectedModelProvider: String {
        self.fixture.additionalModels.first {
            $0.selectionID == self.modelID || $0.modelID == self.modelID
        }?.provider ?? self.fixture.modelProvider
    }

    func sessions() throws -> OpenClawChatSessionsListResponse {
        var entry = OpenClawChatSessionEntry(
            key: fixture.sessionKey,
            kind: "chat",
            displayName: self.fixture.displayName,
            surface: "ios",
            subject: self.fixture.subject,
            updatedAt: Date().timeIntervalSince1970 * 1000,
            sessionId: "\(self.fixture.sessionIDPrefix)-\(self.fixture.sessionKey)",
            systemSent: true,
            abortedLastRun: false,
            thinkingLevel: self.thinkingLevel,
            verboseLevel: self.verboseLevel,
            totalTokens: 24000,
            totalTokensFresh: true,
            modelProvider: self.selectedModelProvider,
            model: self.modelID,
            contextTokens: 128_000,
            thinkingLevels: Self.thinkingLevels,
            thinkingOptions: Self.thinkingOptions,
            thinkingDefault: "auto",
            fastMode: self.fastMode,
            effectiveFastMode: self.fastMode,
            permissionMode: self.permissionMode,
            toolOverrides: self.toolOverrides)
        entry.goal = self.goal
        entry.visibility = .shared
        entry.sharingRole = .owner
        var sessions = [entry]
        if let key = self.sentComposerDraftKey, key != entry.key {
            sessions.append(OpenClawChatSessionEntry(
                key: key,
                displayName: "Hello",
                sessionId: "\(self.fixture.sessionIDPrefix)-\(key)",
                modelProvider: self.selectedModelProvider,
                model: self.modelID))
        }
        if ScreenshotFixtureMode.chatSwitchEnabled {
            sessions[0].displayName = "Release checklist"
            var launchPlan = OpenClawChatSessionEntry(
                key: ScreenshotFixtureMode.chatSwitchSecondSessionKey,
                kind: "chat",
                displayName: ScreenshotFixtureMode.chatSwitchSecondSessionTitle,
                surface: "ios",
                updatedAt: Date().timeIntervalSince1970 * 1000 - 60000,
                sessionId: "\(self.fixture.sessionIDPrefix)-launch-plan",
                modelProvider: self.fixture.modelProvider,
                model: self.modelID,
                contextTokens: 128_000)
            if ProcessInfo.processInfo.arguments.contains("--openclaw-long-project-title-fixture") {
                launchPlan
                    .displayName = "Launch plan for a field recording trip across the coast, including tide tables, " +
                    "microphone tests, backup locations and recording notes for the return journey"
                launchPlan.spawnedCwd = "/projects/Fieldnotes"
            }
            ScreenshotFixtureMode.decorateChatInfo(&launchPlan)
            sessions.append(launchPlan)
        }
        return OpenClawChatSessionsListResponse(
            ts: Date().timeIntervalSince1970 * 1000,
            path: nil,
            count: sessions.count,
            defaults: OpenClawChatSessionsDefaults(
                modelProvider: self.fixture.modelProvider,
                model: self.fixture.modelID,
                contextTokens: 128_000,
                thinkingLevels: Self.thinkingLevels,
                thinkingOptions: Self.thinkingOptions,
                thinkingDefault: "auto",
                mainSessionKey: self.fixture.sessionKey,
                modelSelectionTarget: self.fixtureModelSelectionTarget),
            sessions: sessions)
    }

    func setSessionArchived(key: String, expectedSessionID: String?, archived: Bool) throws {
        guard let expectedSessionID,
              let entry = try self.sessions().sessions.first(where: { $0.key == key }),
              entry.sessionId == expectedSessionID else { throw OpenClawChatTransportSendError.notDispatched }
        Self.archivedSessionIDs.withLock {
            if archived {
                $0.insert(expectedSessionID)
            } else {
                $0.remove(expectedSessionID)
            }
        }
    }

    private var fixtureModelSelectionTarget: String {
        let arguments = ProcessInfo.processInfo.arguments
        switch arguments.drop(while: { $0 != "--openclaw-model-selection-target" }).dropFirst().first {
        case let value? where ["session", "agent", "global"].contains(value): return value
        default: return self.fixture.modelSelectionTarget
        }
    }

    func reset() {
        self.duplicateReplaySessionKey = nil
        self.duplicateReplayStarted = false
        self.messages = PhotoAlbumFixture.messages ?? Self.seedMessages(fixture: self.fixture)
        self.nestedSuccessPending = false
        self.reactionOverrides.removeAll()
        self.modelID = self.fixture.modelID
        self.thinkingLevel = nil
        self.fastMode = nil
        self.verboseLevel = nil
        self.permissionMode = .guarded
        self.toolOverrides = nil
    }

    func patchSessionSettings(
        sessionKey: String,
        patch: OpenClawChatSessionSettingsPatch) throws -> OpenClawChatModelPatchResult
    {
        let key = Self.normalizedSessionKey(sessionKey, fallback: self.fixture.sessionKey)
        let sessionID = "\(self.fixture.sessionIDPrefix)-\(key)"
        if let expectedSessionID = patch.expectedSessionID, expectedSessionID != sessionID {
            throw NSError(
                domain: "LocalFixtureChatTransport",
                code: 1,
                userInfo: [NSLocalizedDescriptionKey: "The fixture session changed before the update."])
        }
        if let model = patch.model {
            self.modelID = model ?? self.fixture.modelID
        }
        if let thinkingLevel = patch.thinkingLevel {
            self.thinkingLevel = thinkingLevel
        }
        if let fastMode = patch.fastMode {
            self.fastMode = fastMode
        }
        if let verboseLevel = patch.verboseLevel {
            self.verboseLevel = verboseLevel
        }
        if let permissionMode = patch.permissionMode {
            self.permissionMode = permissionMode
        }
        if let toolOverrides = patch.toolOverrides {
            self.toolOverrides = toolOverrides
        }
        let isNoEffortLayoutModel = ScreenshotFixtureMode.composerModelLayout &&
            self.modelID.split(separator: "/").last == "nova-extended"
        return OpenClawChatModelPatchResult(
            key: key,
            modelProvider: self.selectedModelProvider,
            model: self.modelID,
            thinkingLevel: self.thinkingLevel,
            thinkingLevels: isNoEffortLayoutModel ? [.init(id: "off", label: "Off")] : Self.thinkingLevels,
            fastMode: self.fastMode,
            effectiveFastMode: self.fastMode,
            verboseLevel: self.verboseLevel,
            permissionMode: self.permissionMode,
            toolOverrides: self.toolOverrides)
    }

    func listReactions(sessionKey: String) -> OpenClawChatReactionsListResult {
        let key = Self.normalizedSessionKey(sessionKey, fallback: self.fixture.sessionKey)
        var reactions: [String: [OpenClawChatReactionSummary]] = [:]
        for message in self.messages {
            guard let messageID = message.transcriptMessageID else { continue }
            reactions[messageID] = self.reactions(for: message)
        }
        return OpenClawChatReactionsListResult(
            sessionID: "\(self.fixture.sessionIDPrefix)-\(key)",
            reactions: reactions)
    }

    func setReaction(
        sessionKey: String,
        agentID: String?,
        messageID: String,
        emoji: String,
        remove: Bool) throws -> OpenClawChatReactionsSetResult
    {
        guard let message = self.messages.first(where: { $0.transcriptMessageID == messageID }) else {
            throw NSError(
                domain: "LocalFixtureChatTransport",
                code: 1,
                userInfo: [NSLocalizedDescriptionKey: String(localized: "The saved fixture message is unavailable.")])
        }
        let viewer = OpenClawChatReactionIdentity(id: "fixture-you", label: "Alex")
        var reactions = self.reactions(for: message)
        let index = reactions.firstIndex(where: { $0.emoji == emoji })
        var identities = index.map { reactions[$0].identities } ?? []
        identities.removeAll { $0.id == viewer.id }
        if !remove {
            identities.append(viewer)
        }
        if let index {
            reactions.remove(at: index)
        }
        if !identities.isEmpty {
            reactions.insert(
                OpenClawChatReactionSummary(emoji: emoji, count: identities.count, identities: identities),
                at: index ?? reactions.count)
        }
        self.reactionOverrides[messageID] = reactions
        self.publishReactions(for: message, sessionKey: sessionKey, agentID: agentID)
        return OpenClawChatReactionsSetResult(messageID: messageID, reactions: reactions)
    }

    private func publishReactions(for message: OpenClawChatMessage, sessionKey: String, agentID: String? = nil) {
        guard ScreenshotFixtureMode.reactionsEnabled, let messageID = message.transcriptMessageID else { return }
        let key = Self.normalizedSessionKey(sessionKey, fallback: self.fixture.sessionKey)
        self.publish(.sessionReaction(OpenClawChatReactionEvent(
            sessionKey: key,
            agentID: agentID ?? self.fixture.defaultAgentID,
            sessionID: "\(self.fixture.sessionIDPrefix)-\(key)",
            messageID: messageID,
            reactions: self.reactions(for: message))))
    }

    private func reactions(for message: OpenClawChatMessage) -> [OpenClawChatReactionSummary] {
        if let messageID = message.transcriptMessageID, let reactions = self.reactionOverrides[messageID] {
            return reactions
        }
        if ProcessInfo.processInfo.arguments.contains("--openclaw-reaction-tool-fixture") {
            guard message.transcriptMessageID == "reaction-prompt" else { return [] }
            return [.init(emoji: "👍", count: 1, identities: [.init(id: "fixture-agent", label: "Assistant")])]
        }
        let casey = OpenClawChatReactionIdentity(id: "fixture-casey", label: "Casey")
        if message.role == "user" {
            return [
                OpenClawChatReactionSummary(emoji: "👍", count: 2, identities: [
                    OpenClawChatReactionIdentity(id: "fixture-you", label: "Alex"), casey,
                ]),
                OpenClawChatReactionSummary(emoji: "🚀", count: 1, identities: [
                    OpenClawChatReactionIdentity(id: "fixture-morgan", label: "Morgan"),
                ]),
            ]
        }
        if ProcessInfo.processInfo.arguments.contains("--openclaw-reaction-people-fixture") {
            if message.transcriptMessageID == "screenshot-fixture-seed-0" {
                return [.init(emoji: "👍", count: 2, identities: [casey, .init(id: "agent:main", label: "Molty")])]
            }
            // Casey used both emoji on the other reply.
            return [
                OpenClawChatReactionSummary(emoji: "🎉", count: 1, identities: [casey]),
                OpenClawChatReactionSummary(emoji: "👀", count: 1, identities: [casey]),
            ]
        }
        return [OpenClawChatReactionSummary(emoji: "🎉", count: 1, identities: [casey])]
    }

    private static var thinkingOptions: [String] {
        ["auto", "low", "medium", "high"]
    }

    private static var thinkingLevels: [OpenClawChatThinkingLevelOption] {
        [
            OpenClawChatThinkingLevelOption(id: "auto", label: "Auto"),
            OpenClawChatThinkingLevelOption(id: "low", label: "Low"),
            OpenClawChatThinkingLevelOption(id: "medium", label: "Medium"),
            OpenClawChatThinkingLevelOption(id: "high", label: "High"),
        ]
    }

    private static func seedMessages(fixture: LocalChatFixture) -> [OpenClawChatMessage] {
        let now = Date().timeIntervalSince1970 * 1000
        if Self.sharedChatFixture {
            return Self.sharedChatMessages(now: now) + Self.mentionMessages(now: now)
        }
        if ProcessInfo.processInfo.arguments.contains("--openclaw-reaction-tool-fixture") {
            return Self.reactionToolMessages(now: now)
        }
        if ProcessInfo.processInfo.arguments.contains("--openclaw-pr-links-fixture") {
            // One PR the activity fixture links and one it doesn't, for the PR sheet opened from a message.
            return [
                Self.message(
                    role: "user",
                    text: "What changed while I was away?",
                    timestamp: now - 60000,
                    transcriptMessageID: "fixture-pr-links-request"),
                Self.message(
                    role: "assistant",
                    text: """
                    Two pull requests moved:

                    - [lisbon-trip/itinerary#4182](https://github.com/lisbon-trip/itinerary/pull/4182) \
                    is waiting on its last checks.
                    - https://github.com/openclaw/openclaw/pull/210796 is merged and names why a \
                    result marker is invalid.
                    """,
                    timestamp: now - 30000,
                    transcriptMessageID: "fixture-pr-links-answer"),
            ]
        }
        if ProcessInfo.processInfo.arguments.contains("--openclaw-goal-controls-fixture") {
            return [Self.message(
                role: "user",
                text: "Summarize the release plan in 500 characters.",
                timestamp: now - 31000,
                transcriptMessageID: "fixture-release-request")]
        }
        if ProcessInfo.processInfo.arguments.contains("--openclaw-external-run-fixture") {
            return [Self.message(
                role: "user",
                text: "Read external-fixture.txt. Sent from another client.",
                timestamp: now,
                transcriptMessageID: "fixture-external-user")]
        }
        if ProcessInfo.processInfo.arguments.contains("--openclaw-template-plugin-receipts-fixture") {
            let data = Data(#"""
            [
              {"role":"user","content":"Set up the weekly report template."},
              {"role":"assistant","content":[{"type":"template_plugin_install","pluginId":"calendar-notes",
               "packageName":"@fixture/calendar-notes","displayName":"Calendar Notes","status":"installed"}]},
              {"role":"assistant","content":[{"type":"template_plugin_install","pluginId":"report-export",
               "packageName":"@fixture/report-export","displayName":"Report Export","status":"error",
               "error":"Package version unavailable."}]}
            ]
            """#.utf8)
            return (try? JSONDecoder().decode([OpenClawChatMessage].self, from: data)) ?? []
        }
        if ProcessInfo.processInfo.arguments.contains("--openclaw-restart-notices-fixture") {
            let data = Data(#"""
            [
              {"role":"user","content":"Export the review notes when the build finishes."},
              {"role":"assistant","content":"The export is running in the background."},
              {"role":"user","content":"[System] The background export finished. The review notes are ready.",
               "provenance":{"kind":"internal_system","sourceTool":"claude_cli_task_notification"}},
              {"role":"assistant","content":"The export finished. The review notes are in `notes/review.md`."},
              {"role":"user","content":"[System] Gateway restarted after installing an update.",
               "provenance":{"kind":"internal_system","sourceTool":"restart-sentinel"}},
              {"role":"user","content":"[System] Restart recovery.",
               "provenance":{"kind":"internal_system","sourceTool":"main_session_restart_recovery"}}
            ]
            """#.utf8)
            return (try? JSONDecoder().decode([OpenClawChatMessage].self, from: data)) ?? []
        }
        if ProcessInfo.processInfo.arguments.contains("--openclaw-catalog-truncation-fixture") {
            let data = Data(#"""
            [
              {"role":"user","content":"Which tools did that session have?"},
              {"role":"assistant","content":[{"type":"text","text":"Available tools: Calendar, Notes, and Search."}],
               "__openclaw":{"catalogSource":true,"catalogTruncated":true}}
            ]
            """#.utf8)
            return (try? JSONDecoder().decode([OpenClawChatMessage].self, from: data)) ?? []
        }
        if ProcessInfo.processInfo.arguments.contains("--openclaw-system-notices-fixture") {
            return [
                OpenClawChatMessage(
                    role: "user",
                    content: [OpenClawChatMessageContent(type: "text", text: """
                    CONTEXT_START: A synthetic continuation summary.
                    The earlier question asked for a release checklist.
                    The changelog is ready; screenshot review remains open.
                    No private session or Gateway is used by this fixture.
                    CONTEXT_END: Keep the full summary available on request.
                    """)],
                    timestamp: now,
                    provenance: OpenClawChatInputProvenance(
                        kind: "internal_system", sourceTool: "cli_harness_context")),
                OpenClawChatMessage(
                    role: "user",
                    content: [OpenClawChatMessageContent(type: "text", text: """
                    TASK_START: A synthetic background task finished.
                    The screenshot checklist was checked without changing files.
                    TASK_END: The complete task result remains available.
                    """)],
                    timestamp: now + 1,
                    provenance: OpenClawChatInputProvenance(
                        kind: "internal_system", sourceTool: "claude_cli_task_notification")),
                self.message(
                    role: "assistant",
                    text: "Notice fixture ready.",
                    timestamp: now + 2,
                    transcriptMessageID: "fixture-notice-answer"),
            ]
        }
        if ProcessInfo.processInfo.arguments.contains("--openclaw-voice-consult-rows-fixture") {
            // Persisted realtime-voice renditions beside consult answers, in both arrival orders.
            let voice = OpenClawChatInputProvenance(kind: "realtime_voice", sourceChannel: "talk")
            func row(_ text: String, at offset: Double, spoken: Bool) -> OpenClawChatMessage {
                OpenClawChatMessage(
                    role: "assistant",
                    content: [OpenClawChatMessageContent(type: "text", text: text)],
                    timestamp: now + offset,
                    model: spoken ? "realtime-voice" : "consult-model",
                    stopReason: "stop",
                    provenance: spoken ? voice : nil,
                    phase: spoken ? nil : "final_answer")
            }
            return [
                self.message(
                    role: "user",
                    text: "Which build is on my phone?",
                    timestamp: now,
                    transcriptMessageID: "fixture-voice-prompt-1"),
                row("VOICE_SPOKEN_FIRST: The latest build is on your phone.", at: 1, spoken: true),
                row("CONSULT_AFTER: The build went on at about 14:15.", at: 2, spoken: false),
                self.message(
                    role: "user",
                    text: "And the one before?",
                    timestamp: now + 3,
                    transcriptMessageID: "fixture-voice-prompt-2"),
                row("CONSULT_FIRST: The previous build went on yesterday.", at: 4, spoken: false),
                row("VOICE_SPOKEN_AFTER: The one before went on yesterday.", at: 5, spoken: true),
            ]
        }
        if ProcessInfo.processInfo.arguments.contains("--openclaw-anthropic-work-chunks-fixture") {
            return self.anthropicWorkChunkMessages(now: now)
        }
        if ProcessInfo.processInfo.arguments.contains("--openclaw-step-labels-fixture") {
            return self.stepLabelMessages(now: now)
        }
        if ProcessInfo.processInfo.arguments.contains("--openclaw-long-chat-fixture") {
            return [
                self.message(
                    role: "user",
                    text: "Prepare a detailed project review.",
                    timestamp: now,
                    transcriptMessageID: "fixture-long-prompt"),
                OpenClawChatMessage(
                    role: "assistant",
                    content: [.init(
                        type: "toolCall",
                        id: "fixture-long-review",
                        name: "read",
                        arguments: AnyCodable(["path": "project-review.txt"]))],
                    timestamp: now + 1,
                    transcriptMessageID: "fixture-long-call",
                    stopReason: "toolUse"),
                OpenClawChatMessage(
                    role: "toolResult",
                    content: [.init(type: "text", text: String(repeating: "Earlier response context. ", count: 120))],
                    timestamp: now + 2,
                    transcriptMessageID: "fixture-long-result",
                    toolCallId: "fixture-long-review",
                    toolName: "read"),
                self.message(
                    role: "assistant",
                    text: "OPENCLAW_LONG_CHAT_LATEST",
                    timestamp: now + 3,
                    transcriptMessageID: "fixture-long-latest"),
            ]
        }
        if let reading = ScreenshotFixtureMode.readingConversation(at: now) { return reading }
        #if DEBUG
        if let artifact = ArtifactFixture.messages(at: now) { return artifact }
        #endif
        return ScreenshotFixtureMode.numberedPrompt(at: now) ?? fixture.seedMessages.enumerated().map { i, text in
            self.message(
                role: "assistant",
                text: text,
                timestamp: now + Double(i),
                transcriptMessageID: "\(fixture.sessionIDPrefix)-seed-\(i)")
        }
    }

    private static func anthropicWorkChunkMessages(now: Double) -> [OpenClawChatMessage] {
        // Synthetic Anthropic-style envelopes: narration and tool_use share each
        // assistant message; tool results separate the two narration boundaries.
        [
            self.message(
                role: "user",
                text: "Check the sample project.",
                timestamp: now,
                transcriptMessageID: "work-chunks-user"),
            OpenClawChatMessage(
                role: "assistant",
                content: [
                    .init(type: "text", text: "I will read the sample file."),
                    .init(
                        type: "tool_use",
                        id: "work-chunks-read",
                        name: "read",
                        arguments: AnyCodable(["path": "sample.txt"])),
                ],
                timestamp: now + 1,
                transcriptMessageID: "work-chunks-first",
                stopReason: "tool_use"),
            OpenClawChatMessage(
                role: "toolResult",
                content: [.init(type: "text", text: "Sample configuration is valid.")],
                timestamp: now + 2,
                transcriptMessageID: "work-chunks-read-result",
                toolCallId: "work-chunks-read",
                toolName: "read"),
            OpenClawChatMessage(
                role: "assistant",
                content: [
                    .init(type: "text", text: "The file looks good. I will run the check."),
                    .init(
                        type: "tool_use",
                        id: "work-chunks-exec",
                        name: "exec",
                        arguments: AnyCodable(["command": "printf checked"])),
                ],
                timestamp: now + 3,
                transcriptMessageID: "work-chunks-second",
                stopReason: "tool_use"),
            OpenClawChatMessage(
                role: "toolResult",
                content: [.init(type: "text", text: "checked")],
                timestamp: now + 4,
                transcriptMessageID: "work-chunks-exec-result",
                toolCallId: "work-chunks-exec",
                toolName: "exec"),
            self.message(
                role: "assistant",
                text: "All checks passed.",
                timestamp: now + 5,
                transcriptMessageID: "work-chunks-final"),
        ]
    }

    private static func reactionToolMessages(now: Double) -> [OpenClawChatMessage] {
        [
            self.message(role: "user", text: "Hello", timestamp: now - 5000, transcriptMessageID: "hello"),
            self.message(
                role: "assistant",
                text: "Hi! I’m here.",
                timestamp: now - 4000,
                transcriptMessageID: "reply"),
            self.message(role: "user", text: "Great", timestamp: now - 3000, transcriptMessageID: "thanks"),
            self.message(
                role: "user",
                text: "React to my message with an emoji",
                timestamp: now - 2000,
                transcriptMessageID: "reaction-prompt"),
            OpenClawChatMessage(
                role: "assistant",
                content: [.init(
                    type: "toolCall",
                    id: "reaction",
                    name: "message",
                    arguments: AnyCodable([
                        "action": "react",
                        "emoji": "👍",
                    ]))],
                timestamp: now - 1000,
                transcriptMessageID: "reaction-call",
                stopReason: "toolUse"),
            OpenClawChatMessage(
                role: "toolResult",
                content: [.init(type: "text", text: #"{"ok":true,"changed":true,"remove":false,"dryRun":false}"#)],
                timestamp: now,
                transcriptMessageID: "reaction-result",
                toolCallId: "reaction",
                toolName: "message"),
        ]
    }

    private static func stepLabelMessages(now: Double) -> [OpenClawChatMessage] {
        [
            self.message(
                role: "user",
                text: "Check local readiness.",
                timestamp: now,
                transcriptMessageID: "fixture-step-prompt"),
            OpenClawChatMessage(
                role: "assistant",
                content: [
                    OpenClawChatMessageContent(
                        type: "toolCall",
                        id: "fixture-exec",
                        name: "exec",
                        arguments: AnyCodable(
                            ProcessInfo.processInfo.arguments.contains("--openclaw-command-purpose-fixture")
                                ? ["command": "printf ready", "title": "Check local readiness"]
                                : ["command": "printf ready"])),
                    OpenClawChatMessageContent(
                        type: "tool_result",
                        content: AnyCodable([["type": "text", "text": "ready"]]),
                        id: "fixture-exec",
                        name: "exec"),
                    OpenClawChatMessageContent(
                        type: "toolCall",
                        id: "fixture-no-result",
                        name: "exec",
                        arguments: AnyCodable(["command": "printf missing"])),
                    OpenClawChatMessageContent(
                        type: "toolCall",
                        id: "fixture-success",
                        name: "exec",
                        arguments: AnyCodable(["command": "printf complete"])),
                ],
                timestamp: now + 1,
                transcriptMessageID: "fixture-step-call",
                stopReason: "toolUse"),
            OpenClawChatMessage(
                role: "toolResult",
                content: [OpenClawChatMessageContent(type: "text", text: "complete")],
                timestamp: now + 3,
                transcriptMessageID: "fixture-success-result",
                toolCallId: "fixture-success",
                toolName: "exec"),
            self.message(
                role: "assistant",
                text: "Local readiness checked.",
                timestamp: now + 4,
                transcriptMessageID: "fixture-step-answer"),
        ]
    }
}

extension LocalFixtureChatStore {
    /// Each chat is several screens tall; its first and latest rows carry markers.
    private static func chatSwitchTranscript(secondSession: Bool) -> [OpenClawChatMessage] {
        if ProcessInfo.processInfo.arguments.contains("--openclaw-session-links-fixture") {
            let answer = secondSession
                ? "The launch plan is ready for review."
                : """
                The schedule is in [Launch plan](/chat/main/~key/launch-plan).

                The earlier draft was in [Previous plan](/chat/main/~key/previous-plan).
                """
            return [
                Self.message(
                    role: "user",
                    text: "Where can I find the release schedule?",
                    timestamp: 1,
                    transcriptMessageID: "question"),
                Self.message(role: "assistant", text: answer, timestamp: 2, transcriptMessageID: "answer"),
            ]
        }
        let id = secondSession ? "B" : "A"
        let topic = secondSession ? "launch plan" : "release checklist"
        let paragraph = String(repeating: "Notes for the \(topic), kept here for later review. ", count: 14)
        var messages: [OpenClawChatMessage] = []
        for turn in 0..<8 {
            messages.append(self.message(
                role: "user",
                text: turn == 0 ? "OPENCLAW_SWITCH_\(id)_FIRST" : "Next step \(turn) for the \(topic)?",
                timestamp: Double(1_800_000_000_000 + turn * 2000),
                transcriptMessageID: "fixture-switch-\(id)-user-\(turn)"))
            messages.append(self.message(
                role: "assistant",
                text: paragraph,
                timestamp: Double(1_800_000_001_000 + turn * 2000),
                transcriptMessageID: "fixture-switch-\(id)-answer-\(turn)"))
        }
        messages.append(self.message(
            role: "assistant",
            text: "OPENCLAW_SWITCH_\(id)_LATEST",
            timestamp: 1_800_000_100_000,
            transcriptMessageID: "fixture-switch-\(id)-latest"))
        return messages
    }

    private static func message(
        role: String,
        text: String,
        timestamp: Double,
        transcriptMessageID: String,
        idempotencyKey: String? = nil) -> OpenClawChatMessage
    {
        OpenClawChatMessage(
            role: role,
            content: [
                OpenClawChatMessageContent(
                    type: "text",
                    text: text),
            ],
            timestamp: timestamp,
            transcriptMessageID: transcriptMessageID,
            idempotencyKey: idempotencyKey,
            stopReason: role == "assistant" ? "stop" : nil)
    }

    private static func normalizedSessionKey(_ value: String, fallback: String) -> String {
        let trimmed = value.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.isEmpty ? fallback : trimmed
    }
}

extension LocalFixtureChatStore {
    fileprivate func mutateGoal(_ mutation: OpenClawChatGoalMutation) throws -> Data {
        struct Receipt: Encodable {
            let action: String
            let operationId: String
            let sessionId: String
            let goalId: String
            let status: String
            let goal: OpenClawChatSessionGoal?
            let runId: String?
        }
        guard let goal, goal.id == mutation.goalID, let status = goal.status, let objective = goal.objective,
              let createdAt = goal.createdAt else { throw OpenClawChatTransportSendError.notDispatched }
        let now = Date().timeIntervalSince1970 * 1000
        let nextStatus: OpenClawChatSessionGoal.Status = switch mutation.action {
        case .pause: .paused
        case .resume: .active
        default: status
        }
        let nextObjective: String = if case let .edit(text) = mutation.action {
            text
        } else { objective }
        self.goal = mutation.action == .clear ? nil : OpenClawChatSessionGoal(
            id: mutation.goalID,
            objective: nextObjective,
            status: nextStatus,
            createdAt: createdAt,
            updatedAt: now,
            tokensUsed: goal.tokensUsed ?? 0,
            tokenBudget: goal.tokenBudget,
            lastStatusNote: goal.lastStatusNote,
            statusAt: nextStatus == status ? goal.statusChangedAt : now)
        if mutation.action == .resume { self.activeRunID = mutation.operationID }
        return try JSONEncoder().encode(Receipt(
            action: mutation.action.name,
            operationId: mutation.operationID,
            sessionId: mutation.sessionID,
            goalId: mutation.goalID,
            status: mutation.action == .clear ? "cleared" : mutation
                .action == .resume ? "started" : "updated",
            goal: self.goal,
            runId: mutation.action == .resume ? self.activeRunID : nil))
    }
}
