import CoreGraphics
import Foundation
import OpenClawChatUI
import OpenClawKit
import OpenClawProtocol
import OSLog

struct IOSGatewayChatTransport: OpenClawChatGatewayTransport, OpenClawChatGoalTransport, OpenClawChildStopTransport,
OpenClawComposerReplacementTransport, ChatPRReaderTransport {
    func prepareChildStop(_ target: OpenClawChildStopTarget) async -> OpenClawChildStopAction? {
        guard let route = await self.currentSessionMutationRoute(),
              let scopes = await self.gateway.currentOperatorScopes(ifCurrentRoute: route),
              target.allows(scopes: scopes),
              await self.gateway.supportsServerMethod(OpenClawChildStopTarget.method, ifCurrentRoute: route) == true
        else { return nil }
        return OpenClawChildStopAction(target: target) {
            try await self.requestSessionMutation(target.request, ifCurrentRoute: route)
        }
    }

    func prepareComposerReplacement(_ row: OpenClawChatSessionEntry) async -> OpenClawComposerReplacementAccess {
        guard let route = await self.currentSessionMutationRoute(),
              let scopes = await self.gateway.currentOperatorScopes(ifCurrentRoute: route)
        else { return OpenClawComposerReplacementAccess(canUnarchive: false) }
        let patchAdvertised = await self.gateway.supportsServerMethod("sessions.patch", ifCurrentRoute: route) == true
        return OpenClawComposerReplacementAccess(
            canUnarchive: row.isArchived && patchAdvertised &&
                OpenClawComposerReplacementAccess.allowsUnarchive(row, scopes: scopes))
    }

    func canReadPullRequest(url: String) async -> Bool {
        let method = URL(string: url)?.host?.lowercased() != "github.com" ? "github.sessionDetail" : "github.detail"
        guard let route = await self.currentSessionMutationRoute() else { return false }
        return await self.gateway.supportsServerMethod(method, ifCurrentRoute: route) == true
    }

    func pullRequestChecks(url: String, sessionKey: String, refresh: Bool) async throws -> Data? {
        let scoped = URL(string: url)?.host?.lowercased() != "github.com"
        let method = scoped ? "github.sessionDetail" : "github.detail"
        guard let route = await self.currentSessionMutationRoute(),
              await self.gateway.supportsServerMethod(method, ifCurrentRoute: route) == true else { return nil }
        var params: [String: AnyCodable] = ["url": .init(url), "section": .init("checks")]
        if refresh { params["refresh"] = .init(true) }
        if let agent = OpenClawChatSessionKey.agentID(from: sessionKey) ?? self
            .chatGatewayAgentID { params["agentId"] = .init(agent) }
        if scoped { params["sessionKey"] = .init(sessionKey) }
        return try await self.gateway.request(
            .init(method: method, params: params, timeoutMs: 12000),
            ifCurrentRoute: route)
    }

    func pullRequestOverview(url: String, sessionKey: String, refresh: Bool) async throws -> Data? {
        let scoped = URL(string: url)?.host?.lowercased() != "github.com"
        let method = scoped ? "github.sessionDetail" : "github.detail"
        guard let route = await self.currentSessionMutationRoute(),
              await self.gateway.supportsServerMethod(method, ifCurrentRoute: route) == true else { return nil }
        var params: [String: AnyCodable] = ["url": .init(url), "section": .init("overview")]
        if refresh { params["refresh"] = .init(true) }
        if let agent = OpenClawChatSessionKey.agentID(from: sessionKey) ?? self
            .chatGatewayAgentID { params["agentId"] = .init(agent) }
        if scoped { params["sessionKey"] = .init(sessionKey) }
        return try await self.gateway.request(
            .init(method: method, params: params, timeoutMs: 12000),
            ifCurrentRoute: route)
    }

    func pullRequestAuthorImage(url: String, sessionKey: String) async throws -> Data? {
        let scoped = URL(string: url)?.host?.lowercased() != "github.com"
        let method = scoped ? "github.sessionPreview" : "github.preview"
        guard let route = await self.currentSessionMutationRoute(),
              await self.gateway.supportsServerMethod(method, ifCurrentRoute: route) == true else { return nil }
        var params: [String: AnyCodable] = ["url": .init(url)]
        if let agent = OpenClawChatSessionKey.agentID(from: sessionKey) ?? self
            .chatGatewayAgentID { params["agentId"] = .init(agent) }
        if scoped { params["sessionKey"] = .init(sessionKey) }
        return try await self.gateway.request(
            .init(method: method, params: params, timeoutMs: 8000),
            ifCurrentRoute: route)
    }

    func goalControls() async -> (update: Bool, clear: Bool) {
        guard let route = await self.currentSessionMutationRoute(),
              let scopes = await self.gateway.currentOperatorScopes(ifCurrentRoute: route),
              scopes.contains("operator.write") || scopes.contains("operator.admin") else { return (false, false) }
        async let update = self.gateway.supportsServerMethod("sessions.goal.update", ifCurrentRoute: route)
        async let clear = self.gateway.supportsServerMethod("sessions.goal.clear", ifCurrentRoute: route)
        return await (update == true, clear == true)
    }

    func mutateGoal(_ mutation: OpenClawChatGoalMutation) async throws -> Data {
        guard let route = await self.currentSessionMutationRoute() else {
            throw OpenClawChatTransportSendError.notDispatched
        }
        return try await self.gateway.request(
            mutation.request,
            ifCurrentRoute: route,
            distinguishPreDispatchRouteChange: true,
            reportSocketLoss: true)
    }

    var chatGatewayAgentID: String? {
        self.globalAgentId
    }

    func requestChatGateway(_ request: OpenClawChatGatewayRequest) async throws -> Data {
        try await self.gateway.request(request)
    }

    static let logger = Logger(subsystem: "ai.openclawfoundation.app", category: "ios.chat.transport")

    static let historyPageMaxBytes = 256 * 1024
    static let transcriptTimeoutMs = 60000
    let gateway: GatewayNodeSession
    private let subscriptions: IOSChatMessageSubscriptions
    private let viewers: IOSChatSessionViewers
    private let subscriptionOwner = UUID()
    private let widgetGateway: GatewayNodeSession?
    private(set) var globalAgentId: String?
    let outboxGatewayID: String?
    typealias ImageCacheContext = (cache: OpenClawChatMediaCache, gatewayID: String, binding: String)
    typealias ImageCacheProvider = @MainActor @Sendable (_ fresh: Bool) async -> ImageCacheContext?
    let imageCacheProvider: ImageCacheProvider?
    typealias ImageScopeProvider = @MainActor @Sendable (SessionTarget) -> OpenClawChatImageScope?
    let imageScopeProvider: ImageScopeProvider?
    let mediaArtifactLoader: IOSMediaArtifactLoader?
    let sourceResourceLoader: IOSSourceResourceLoader?

    var outboxRequiresSessionRoutingContract: Bool {
        true
    }

    func scoped(toAgentID agentID: String) -> (any OpenClawChatTransport)? {
        var scoped = self
        scoped.globalAgentId = agentID.trimmedNonEmpty?.lowercased()
        return scoped
    }

    init(
        gateway: GatewayNodeSession,
        widgetGateway: GatewayNodeSession? = nil,
        globalAgentId: String? = nil,
        outboxGatewayID: String? = nil,
        mediaArtifactLoader: IOSMediaArtifactLoader? = nil,
        imageCacheProvider: ImageCacheProvider? = nil,
        imageScopeProvider: ImageScopeProvider? = nil,
        sourceResourceLoader: IOSSourceResourceLoader? = nil,
        subscriptions: IOSChatMessageSubscriptions = IOSChatMessageSubscriptions(),
        viewers: IOSChatSessionViewers = IOSChatSessionViewers())
    {
        self.gateway = gateway
        self.widgetGateway = widgetGateway
        self.globalAgentId = globalAgentId?.trimmedNonEmpty?.lowercased()
        self.outboxGatewayID = GatewayStableIdentifier.exact(outboxGatewayID)
        self.mediaArtifactLoader = mediaArtifactLoader
        self.imageCacheProvider = imageCacheProvider
        self.imageScopeProvider = imageScopeProvider
        self.sourceResourceLoader = sourceResourceLoader
        self.subscriptions = subscriptions
        self.viewers = viewers
    }

    func setActiveSessionKey(_ sessionKey: String) async throws {
        try await self.subscriptions.update(
            owner: self.subscriptionOwner, target: self.sessionTarget(for: sessionKey), gateway: self.gateway)
    }

    func hasLiveConnection() async -> Bool? {
        await self.gateway.currentRoute() != nil
    }

    func subscriptionCanReturnHistory(sessionKey: String) async -> Bool {
        await self.subscriptions.needsAttach(self.sessionTarget(for: sessionKey), gateway: self.gateway)
    }

    func subscribeWithOpeningPage(sessionKey: String) async throws -> OpenClawChatOpeningPage? {
        try await self.subscribeWithOpeningPage(sessionKey: sessionKey, cursor: nil)
    }

    func subscribeWithOpeningPage(
        sessionKey: String,
        cursor: String?) async throws -> OpenClawChatOpeningPage?
    {
        try await self.subscriptions.update(
            owner: self.subscriptionOwner,
            target: self.sessionTarget(for: sessionKey),
            gateway: self.gateway,
            openingPage: .init(cursor: cursor))
    }

    func setViewedSession(_ target: OpenClawChatSessionTarget?, owner: UUID) async {
        await self.viewers.update(owner: owner, target: target, gateway: self.gateway)
    }

    func releaseActiveSessionSubscription() async {
        _ = try? await self.subscriptions.update(owner: self.subscriptionOwner, target: nil, gateway: self.gateway)
    }

    func gatewayChecksExpectedLeaf() async -> Bool? {
        guard let outboxGatewayID,
              let route = await gateway.currentRoute(ifGatewayID: outboxGatewayID)
        else { return nil }
        return await self.gateway.supportsServerCapability(.chatInputCustody, ifCurrentRoute: route)
    }

    func supportsLocalOutboxCapture() async -> Bool {
        guard let outboxGatewayID,
              let route = await gateway.currentRoute(ifGatewayID: outboxGatewayID),
              await gateway.supportsServerCapability(.chatInputCustody, ifCurrentRoute: route) == true,
              await gateway.supportsServerCapability(.chatSendRoutingContract, ifCurrentRoute: route) == true,
              await gateway.supportsServerCapability(.sessionSettingsCAS, ifCurrentRoute: route) == true
        else { return false }
        return true
    }

    func acquireOutboxRouteLease() async -> OpenClawChatTransportRouteLeaseResult {
        guard let outboxGatewayID,
              let route = await gateway.currentRoute(ifGatewayID: outboxGatewayID)
        else { return .unavailable(reason: nil) }
        guard let supportsRoutingContract = await gateway.supportsServerCapability(
            .chatSendRoutingContract,
            ifCurrentRoute: route)
        else { return .unavailable(reason: nil) }
        guard supportsRoutingContract else {
            return .unavailable(
                reason: OpenClawChatTransportUpgradeMessage.routingContract,
                allowsLiveSend: true)
        }
        let supportsInputCustody = await gateway.supportsServerCapability(
            .chatInputCustody,
            ifCurrentRoute: route) == true
        let acceptsExpectedSession = await gateway.supportsServerCapability(
            .chatSendRequireIdle,
            ifCurrentRoute: route) == true
        let gatewaySupportsSettingsCAS = await gateway.supportsServerCapability(
            .sessionSettingsCAS,
            ifCurrentRoute: route) == true
        let supportsSettingsCAS = gatewaySupportsSettingsCAS && !ScreenshotFixtureMode.failsQueuedSendSettings
        var routingContract: String?
        if !supportsInputCustody {
            routingContract = try? await self.sessionRoutingContract(ifCurrentRoute: route)
            guard routingContract != nil else { return .unavailable(reason: nil) }
        }
        let limits = await gateway.currentAttachmentLimits(ifCurrentRoute: route) ?? .legacyClientFallback
        var prepareVideo: OpenClawChatTransportRouteLease.PrepareVideo?
        if let loader = self.sourceResourceLoader, limits.maxVideoUploadBytes != nil,
           await loader.supportsVideoUpload(route)
        {
            prepareVideo = { video, index, command in
                let target = self.sessionTarget(for: command.deliverySessionKey, overrideAgentID: command.agentID)
                return try await loader.uploadVideo(
                    video,
                    index: index,
                    sessionKey: target.sessionKey,
                    agentID: target.agentID,
                    commandID: command.id,
                    route: route)
            }
        }
        return .available(OpenClawChatTransportRouteLease(
            sendTargetedMessage: { key, target, text, thinking, id, attachments in
                try await self.sendMessage(
                    sessionKey: key,
                    agentID: target.agentID,
                    expectedSessionRoutingContract: target.expectedSessionRoutingContract,
                    expectedSessionSettings: target.expectedSessionSettings,
                    queueMode: target.queueMode,
                    message: text,
                    thinking: thinking,
                    idempotencyKey: id,
                    attachments: attachments,
                    replyToId: target.replyToId,
                    expectedLeafEntryID: target.expectedLeafEntryID,
                    expectedSessionID: acceptsExpectedSession ? target.expectedSessionID : nil,
                    mentions: target.mentions,
                    ifCurrentRoute: route,
                    distinguishPreDispatchRouteChange: true)
            },
            requestHistoryWithReceipts: { sessionKey, agentID, cursor, runIDs in
                try await self.outboxHistory(
                    sessionKey: sessionKey,
                    agentID: agentID,
                    cursor: cursor,
                    inputRunIDs: runIDs,
                    route: route)
            },
            sessionRoutingContract: routingContract,
            loadSessionRoutingContract: { try? await self.sessionRoutingContract(ifCurrentRoute: route) },
            supportsSessionSettingsCAS: supportsSettingsCAS,
            supportsInputCustody: supportsInputCustody,
            inlineLimit: limits.maxBytes,
            prepareVideo: prepareVideo,
            withdrawPendingInput: { sessionKey, agentID, runID in
                let request = OpenClawChatGatewayRequests.abortRun(
                    sessionKey: sessionKey, agentID: agentID, runID: runID, discardPendingInput: true)
                let data = try await self.gateway.request(
                    method: request.method,
                    params: request.params,
                    timeoutMs: request.timeoutMs,
                    ifCurrentRoute: route,
                    distinguishPreDispatchRouteChange: true)
                return try OpenClawChatGatewayRequests.pendingInputWasWithdrawn(data)
            }))
    }

    func acquireSwarmRouteLease() async -> OpenClawChatSwarmRouteLease? {
        guard let route = await currentSessionMutationRoute() else { return nil }
        return OpenClawChatSwarmRouteLease(
            isEnabled: { sessionKey in
                try await self.isSwarmEnabled(sessionKey: sessionKey, ifCurrentRoute: route)
            },
            listChildSessions: { parentKey in
                try await self.listChildSessions(parentKey: parentKey, ifCurrentRoute: route)
            })
    }

    func acquireSessionSettingsRouteLease() async -> OpenClawChatSessionSettingsRouteLease? {
        guard let route = await currentSessionMutationRoute() else { return nil }
        return OpenClawChatSessionSettingsRouteLease(
            create: { try await self.requestSessionMutation($0, ifCurrentRoute: route) },
            patchSessionSettings: { sessionKey, agentID, patch in
                try await self.patchSessionSettings(
                    sessionKey: sessionKey,
                    agentID: agentID,
                    patch: patch,
                    ifCurrentRoute: route)
            })
    }

    func acquireSessionMutationRouteLease() async -> OpenClawChatSessionMutationRouteLease? {
        guard let route = await currentSessionMutationRoute() else { return nil }
        let unreadAckContract = await gateway.supportsServerCapability(
            .sessionUnreadAckContract,
            ifCurrentRoute: route)
        return OpenClawChatSessionMutationRouteLease(
            sessionTarget: { self.sessionTarget(for: $0) },
            unreadAckContract: unreadAckContract,
            request: { request in
                try await self.requestSessionMutation(request, ifCurrentRoute: route)
            })
    }

    func acquireNewSessionRouteLease() async -> OpenClawChatNewSessionRouteLease? {
        guard let route = await currentSessionMutationRoute() else { return nil }
        let request: @Sendable (OpenClawChatGatewayRequest) async throws -> Data = { request in
            try await self.requestSessionMutation(request, ifCurrentRoute: route)
        }
        return OpenClawChatNewSessionRouteLease(
            loadAgents: { onUpdate in
                try await OpenClawChatAgentsListResponse.load(
                    request: request,
                    isCurrent: { await self.gateway.currentRoute() == route },
                    onUpdate: onUpdate)
            },
            createSession: { key, label, agentID, parentSessionKey, worktree, worktreeBaseRef in
                let createRequest = self.createSessionRequest(
                    key: key,
                    label: label,
                    agentID: agentID,
                    parentSessionKey: parentSessionKey,
                    worktree: worktree,
                    worktreeBaseRef: worktreeBaseRef)
                let data = try await request(createRequest)
                return try JSONDecoder().decode(OpenClawChatCreateSessionResponse.self, from: data)
            })
    }

    func currentSessionMutationRoute() async -> GatewayNodeSessionRoute? {
        if let outboxGatewayID {
            return await self.gateway.currentRoute(ifGatewayID: outboxGatewayID)
        }
        return await self.gateway.currentRoute()
    }

    private func sessionRoutingContract(
        ifCurrentRoute route: GatewayNodeSessionRoute) async throws -> String
    {
        let data = try await gateway.request(
            OpenClawChatGatewayRequests.agentsList(),
            ifCurrentRoute: route)
        return try OpenClawChatGatewayPayloadCodec.decodeSessionRoutingIdentity(data).contract
    }

    typealias SessionTarget = OpenClawChatSessionTarget

    static func sessionTarget(
        for rawSessionKey: String,
        selectedAgentID: String?,
        overrideAgentID: String? = nil) -> SessionTarget
    {
        OpenClawChatSessionTarget.resolve(
            rawSessionKey,
            selectedAgentID: selectedAgentID,
            overrideAgentID: overrideAgentID,
            policy: .scopeBareKeysToSelectedAgent)
    }

    func sessionTarget(
        for sessionKey: String,
        overrideAgentID: String? = nil) -> SessionTarget
    {
        Self.sessionTarget(
            for: sessionKey,
            selectedAgentID: self.globalAgentId,
            overrideAgentID: overrideAgentID)
    }

    private func requestSessionMutation(
        _ request: OpenClawChatGatewayRequest,
        ifCurrentRoute route: GatewayNodeSessionRoute) async throws -> Data
    {
        try await self.gateway.request(
            request,
            ifCurrentRoute: route,
            distinguishPreDispatchRouteChange: true)
    }

    func createSession(
        key: String,
        label: String?,
        agentID: String?,
        parentSessionKey: String?,
        worktree: Bool?,
        worktreeBaseRef: String?) async throws -> OpenClawChatCreateSessionResponse
    {
        let request = self.createSessionRequest(
            key: key,
            label: label,
            agentID: agentID,
            parentSessionKey: parentSessionKey,
            worktree: worktree,
            worktreeBaseRef: worktreeBaseRef)
        let res = try await gateway.request(request)
        return try JSONDecoder().decode(OpenClawChatCreateSessionResponse.self, from: res)
    }

    private func createSessionRequest(
        key: String,
        label: String?,
        agentID: String?,
        parentSessionKey: String?,
        worktree: Bool?,
        worktreeBaseRef: String?) -> OpenClawChatGatewayRequest
    {
        let target = self.sessionTarget(for: key, overrideAgentID: agentID)
        let parentTarget = parentSessionKey.map { self.sessionTarget(for: $0) }
        let explicitAgentID = agentID?
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .lowercased()
        return OpenClawChatGatewayRequests.createSession(
            key: target.sessionKey,
            agentID: explicitAgentID?.isEmpty == false
                ? explicitAgentID
                : target.agentID ?? parentTarget?.agentID,
            label: label,
            parentSessionKey: parentTarget?.sessionKey,
            worktree: worktree,
            worktreeBaseRef: worktreeBaseRef)
    }

    func listSessions(
        limit: Int?,
        search: String?,
        archived: Bool) async throws -> OpenClawChatSessionsListResponse
    {
        try await self.listSessions(limit: limit, search: search, archived: archived, agentID: self.globalAgentId)
    }

    func listSessions(
        limit: Int?,
        search: String?,
        archived: Bool,
        agentID: String?) async throws -> OpenClawChatSessionsListResponse
    {
        let request = OpenClawChatGatewayRequests.sessionsList(
            limit: limit,
            search: search,
            archived: archived,
            agentID: agentID)
        var params = request.params
        if search == nil { params["ifRowsRevision"] = AnyCodable("") }
        let res = try await ChatSessionRowsRequest.send(params) { params in
            try await self.gateway.request(OpenClawChatGatewayRequest(
                method: request.method, params: params, timeoutMs: request.timeoutMs))
        }
        return try OpenClawChatGatewayPayloadCodec.decodeSessionsList(res, agentID: agentID)
    }

    func listChildSessions(parentKey: String) async throws -> OpenClawChatChildSessionsResult {
        try await self.listChildSessions(parentKey: parentKey, ifCurrentRoute: nil)
    }

    private func listChildSessions(
        parentKey: String,
        ifCurrentRoute route: GatewayNodeSessionRoute?) async throws -> OpenClawChatChildSessionsResult
    {
        try await OpenClawChatChildSessionPager.collect { offset in
            let request = OpenClawChatGatewayRequests.sessionsList(
                limit: 10000,
                search: nil,
                archived: false,
                includeGlobal: false,
                spawnedBy: parentKey,
                includeDerivedTitles: true,
                offset: offset,
                configuredAgentsOnly: true)
            let data = try await gateway.request(request, ifCurrentRoute: route)
            return try JSONDecoder().decode(OpenClawChatSessionsListResponse.self, from: data)
        }
    }

    func listModels(agentID: String?) async throws -> [OpenClawChatModelChoice] {
        let response = try await gateway.request(OpenClawChatGatewayRequests.modelsList(agentID: agentID))
        return try OpenClawChatGatewayPayloadCodec.decodeModelChoices(response)
    }

    func loadModelFavorites(agentID: String?) async throws -> [String]? {
        guard let (agentID, request) = try await self.modelFavoritesRequest(agentID: agentID) else { return nil }
        return try await ChatModelFavorites.read(agentID: agentID, using: request)
    }

    func updateModelFavorites(
        agentID: String?,
        change: @escaping ChatModelFavorites.Change) async throws -> [String]?
    {
        guard let (agentID, request) = try await self.modelFavoritesRequest(agentID: agentID) else { return nil }
        return try await ChatModelFavorites.update(agentID: agentID, using: request, change: change)
    }

    private func modelFavoritesRequest(agentID: String?) async throws
        -> (agentID: String, request: ChatModelFavorites.Request)?
    {
        guard let route = await self.currentSessionMutationRoute(), let agentID = agentID ?? self.globalAgentId
        else { throw CancellationError() }
        let gateway = self.gateway
        guard await gateway.supportsServerMethod("users.prefs.set", ifCurrentRoute: route) == true else { return nil }
        return (agentID, { try await gateway.request($0, ifCurrentRoute: route) })
    }

    func acquireModelSignInContext(agentID: String?) async -> OpenClawChatModelSignInContext? {
        guard let route = await self.currentSessionMutationRoute(), let agentID = agentID ?? self.globalAgentId
        else { return nil }
        return await Self.modelSignInContext(agentID: agentID, gateway: self.gateway, route: route)
    }

    private static func modelSignInContext(
        agentID: String,
        gateway: GatewayNodeSession,
        route: GatewayNodeSessionRoute) async -> OpenClawChatModelSignInContext?
    {
        guard await gateway.supportsServerMethod("models.authLogin", ifCurrentRoute: route) == true
        else { return nil }
        let scopes = await gateway.currentOperatorScopes(ifCurrentRoute: route) ?? []
        async let keyMethod = gateway.supportsServerMethod("models.authSetApiKey", ifCurrentRoute: route)
        async let probeMethod = gateway.supportsServerMethod("models.probe", ifCurrentRoute: route)
        async let logoutMethod = gateway.supportsServerMethod("models.authLogout", ifCurrentRoute: route)
        let (key, probe, logout) = await (keyMethod, probeMethod, logoutMethod)
        return OpenClawChatModelSignInContext(
            agentID: agentID,
            canRemoveSignIn: scopes.contains("operator.admin") && logout == true,
            canStartSignIn: scopes.contains("operator.admin"),
            canSetAPIKey: scopes.contains("operator.admin") && key == true,
            canCheckConnection: scopes.contains("operator.admin") && probe == true,
            request: { method, params in
                try await gateway.request(
                    OpenClawChatGatewayRequest(method: method, params: params, timeoutMs: 26 * 60 * 1000),
                    ifCurrentRoute: route)
            },
            isCurrent: { await gateway.supportsServerMethod("models.authLogin", ifCurrentRoute: route) == true },
            reconnect: {
                let next = await gateway.currentRoute()
                guard await gateway.hasSameLogin(as: route) else { return .replaced }
                guard let next else { return .waiting }
                if let context = await Self.modelSignInContext(agentID: agentID, gateway: gateway, route: next) {
                    return .ready(context)
                }
                let offered = await gateway.supportsServerMethod("models.authLogin", ifCurrentRoute: next)
                return offered == false ? .replaced : .waiting
            })
    }

    func loadModelCatalog(
        sessionKey: String,
        agentID: String?) async throws -> OpenClawChatModelCatalogSnapshot
    {
        guard let route = await self.currentSessionMutationRoute() else {
            throw CancellationError()
        }
        guard await self.gateway.supportsServerCapability(
            .publishedModelCatalog,
            ifCurrentRoute: route) == true
        else {
            return OpenClawChatModelCatalogSnapshot(choices: [], availabilityIsSessionScoped: false)
        }
        let request = OpenClawChatGatewayRequests.modelsList(
            agentID: agentID ?? self.globalAgentId, sessionKey: sessionKey)
        let response = try await self.gateway.request(request, ifCurrentRoute: route)
        return try OpenClawChatGatewayPayloadCodec.decodeModelCatalog(response)
    }

    func isSwarmEnabled(sessionKey: String) async throws -> Bool {
        try await self.isSwarmEnabled(sessionKey: sessionKey, ifCurrentRoute: nil)
    }

    private func isSwarmEnabled(
        sessionKey: String,
        ifCurrentRoute route: GatewayNodeSessionRoute?) async throws -> Bool
    {
        let request = OpenClawChatGatewayRequests.chatMetadata(
            sessionKey: sessionKey,
            fallbackAgentID: self.globalAgentId,
            includeModels: false)
        let response: Data
        do {
            response = try await self.gateway.request(request, ifCurrentRoute: route)
        } catch let error as GatewayResponseError
            where error.method == "chat.metadata" && error.code == "INVALID_REQUEST" &&
            error.message == "invalid chat.metadata params: at root: unexpected property 'includeModels'"
        {
            let legacyRequest = OpenClawChatGatewayRequests.chatMetadata(
                sessionKey: sessionKey,
                fallbackAgentID: self.globalAgentId)
            response = try await self.gateway.request(legacyRequest, ifCurrentRoute: route)
        }
        return try JSONDecoder().decode(OpenClawChatMetadataCapabilities.self, from: response).swarmEnabled
    }

    func setSessionModel(sessionKey: String, model: String?) async throws {
        _ = try await self.patchSessionModel(sessionKey: sessionKey, agentID: nil, model: model)
    }

    func patchSessionSettings(
        sessionKey: String,
        agentID: String?,
        patch: OpenClawChatSessionSettingsPatch) async throws -> OpenClawChatModelPatchResult?
    {
        try await self.patchSessionSettings(
            sessionKey: sessionKey,
            agentID: agentID,
            patch: patch,
            ifCurrentRoute: nil)
    }

    private func patchSessionSettings(
        sessionKey: String,
        agentID: String?,
        patch: OpenClawChatSessionSettingsPatch,
        ifCurrentRoute expectedRoute: GatewayNodeSessionRoute?) async throws -> OpenClawChatModelPatchResult?
    {
        let fallbackRoute: GatewayNodeSessionRoute? = if patch.requiresSessionSettingsContract, expectedRoute == nil {
            await self.currentSessionMutationRoute()
        } else {
            nil
        }
        let settingsRoute = expectedRoute ?? fallbackRoute
        let settingsSupport = if let settingsRoute {
            await sessionSettingsSupport(ifCurrentRoute: settingsRoute)
        } else {
            (settingsContract: false, settingsCAS: false)
        }
        let target = self.sessionTarget(for: sessionKey, overrideAgentID: agentID)
        let request = try OpenClawChatGatewayRequests.patchSessionSettings(
            sessionKey: target.sessionKey,
            agentID: target.agentID,
            patch: patch,
            supportsSessionSettingsContract: settingsSupport.settingsContract,
            supportsSessionSettingsCAS: settingsSupport.settingsCAS)
        let response = if let settingsRoute {
            try await self.gateway.request(
                request,
                ifCurrentRoute: settingsRoute,
                distinguishPreDispatchRouteChange: true)
        } else {
            try await self.gateway.request(request)
        }
        return try Self.decodeModelPatchResult(response)
    }

    static func decodeModelPatchResult(_ data: Data) throws -> OpenClawChatModelPatchResult {
        try JSONDecoder().decode(OpenClawChatModelPatchResult.self, from: data)
    }

    func patchSession(
        key: String,
        expectedSessionID: String? = nil,
        label: String?? = nil,
        category: String?? = nil,
        color: String?? = nil,
        pinned: Bool? = nil,
        archived: Bool? = nil,
        unread: Bool? = nil) async throws
    {
        guard let routeLease = await acquireSessionMutationRouteLease() else {
            throw OpenClawChatTransportSendError.notDispatched
        }
        try await routeLease.patchSession(
            key: key,
            expectedSessionID: expectedSessionID,
            label: label,
            category: category,
            color: color,
            pinned: pinned,
            archived: archived,
            unread: unread)
    }

    func forkSession(parentKey: String, fromLastCompleted: Bool, agentID: String?) async throws -> String {
        let target = self.sessionTarget(for: parentKey, overrideAgentID: agentID)
        let childAgentID = target.agentID ?? OpenClawChatSessionKey.agentID(from: target.sessionKey)
        let request = OpenClawChatGatewayRequests.forkSession(
            parentSessionKey: target.sessionKey,
            agentID: childAgentID,
            fromLastCompleted: fromLastCompleted)
        let response = try await gateway.request(request)
        return try JSONDecoder().decode(OpenClawChatCreateSessionResponse.self, from: response).key
    }

    func compactSession(sessionKey: String) async throws {
        let target = self.sessionTarget(for: sessionKey)
        let request = OpenClawChatGatewayRequests.compactSession(
            sessionKey: target.sessionKey,
            agentID: target.agentID)
        let response = try await gateway.request(request)
        try OpenClawSessionsCompactResponse.requireSuccess(from: response)
    }

    func requestHistory(sessionKey: String) async throws -> OpenClawChatHistoryPayload {
        try await self.requestHistory(
            sessionKey: sessionKey, agentID: nil, maxBytes: Self.historyPageMaxBytes, ifCurrentRoute: nil)
    }

    func requestHistory(sessionKey: String, cursor: String) async throws -> OpenClawChatHistoryPayload {
        try await self.requestHistory(sessionKey: sessionKey, cursor: cursor, inputRunIDs: [])
    }

    func requestHistory(
        sessionKey: String,
        cursor: String?,
        inputRunIDs: [String]) async throws -> OpenClawChatHistoryPayload
    {
        let route = cursor == nil ? nil : await self.gateway.currentRoute()
        if cursor != nil, route == nil { throw CancellationError() }
        let payload = try await self.outboxHistory(
            sessionKey: sessionKey,
            agentID: nil,
            cursor: cursor,
            inputRunIDs: inputRunIDs,
            maxBytes: cursor == nil && inputRunIDs.isEmpty ? Self.historyPageMaxBytes : nil,
            timeoutMs: Self.transcriptTimeoutMs,
            route: route)
        if let route, await self.gateway.currentRoute() != route { throw CancellationError() }
        return payload
    }

    private func outboxHistory(
        sessionKey: String,
        agentID: String?,
        cursor: String?,
        inputRunIDs: [String],
        maxBytes: Int? = nil,
        timeoutMs: Int? = nil,
        route: GatewayNodeSessionRoute?) async throws -> OpenClawChatHistoryPayload
    {
        do {
            return try await self.requestHistory(
                sessionKey: sessionKey,
                agentID: agentID,
                inputRunIDs: inputRunIDs,
                cursor: cursor,
                maxBytes: maxBytes,
                timeoutMs: timeoutMs,
                ifCurrentRoute: route)
        } catch where !inputRunIDs.isEmpty && Self.isUnsupportedHistoryInputRunIDsError(error) {
            return try await self.requestHistory(
                sessionKey: sessionKey,
                agentID: agentID,
                cursor: cursor,
                maxBytes: maxBytes,
                timeoutMs: timeoutMs,
                ifCurrentRoute: route)
        }
    }

    func gatewayAdvertisesMethod(_ method: String) async -> Bool? {
        guard let route = await currentSessionMutationRoute() else { return nil }
        return await self.gateway.supportsServerMethod(method, ifCurrentRoute: route)
    }

    func watchSessionPullRequests(sessionKeys: [String]) async throws -> Bool? {
        let method = "controlUi.sessionPullRequests.subscribe"
        guard let route = await self.gateway.currentRoute(),
              await self.gateway.supportsServerMethod(method, ifCurrentRoute: route) == true
        else { return nil }
        // The Gateway keys snapshots by the canonical agent-scoped key, as the Mac's hover cards send it.
        let keys = sessionKeys.map { key in
            let target = self.sessionTarget(for: key)
            guard OpenClawChatSessionKey.agentID(from: target.sessionKey) == nil, let agent = target.agentID
            else { return target.sessionKey }
            return "agent:\(agent):\(target.sessionKey)"
        }
        let data = try await self.gateway.request(
            OpenClawChatGatewayRequests.sessionPullRequestsSubscribe(sessionKeys: keys),
            ifCurrentRoute: route)
        struct Receipt: Decodable { let subscribed: Bool? }
        return (try? JSONDecoder().decode(Receipt.self, from: data))?.subscribed ?? true
    }

    func attachmentLimits() async -> GatewayAttachmentLimits? {
        guard let route = await self.currentSessionMutationRoute() else { return nil }
        guard let limits = await self.gateway.currentAttachmentLimits(ifCurrentRoute: route) else { return nil }
        guard self.sourceResourceLoader != nil, self.outboxGatewayID != nil,
              await self.sourceResourceLoader?.supportsVideoUpload(route) == true
        else {
            return GatewayAttachmentLimits(maxBytes: limits.maxBytes, maxImageBytes: limits.maxImageBytes)
        }
        return limits
    }

    func fetchProgressCard(sessionKey: String, agentID: String?) async throws -> ProgressCard? {
        let target = self.sessionTarget(for: sessionKey, overrideAgentID: agentID)
        let data = try await self.progressCardRequest(OpenClawChatGatewayRequests.progressCardGet(
            sessionKey: target.sessionKey,
            agentID: target.agentID))
        return try OpenClawChatGatewayPayloadCodec.decodeProgressCard(
            data,
            agentID: OpenClawChatSessionKey.agentID(from: target.sessionKey) ?? target.agentID)
    }

    func clearProgressCard(sessionKey: String, agentID: String?, expectedRevision: Int) async throws {
        let target = self.sessionTarget(for: sessionKey, overrideAgentID: agentID)
        _ = try await self.progressCardRequest(OpenClawChatGatewayRequests.progressCardClear(
            sessionKey: target.sessionKey,
            agentID: target.agentID,
            expectedRevision: expectedRevision))
    }

    func refreshProgressCard(
        sessionKey: String,
        agentID: String?,
        idempotencyKey: String) async throws -> OpenClawChatProgressCardRefreshResult
    {
        let target = self.sessionTarget(for: sessionKey, overrideAgentID: agentID)
        let data = try await self.progressCardRequest(OpenClawChatGatewayRequests.progressCardRefresh(
            sessionKey: target.sessionKey,
            agentID: target.agentID,
            idempotencyKey: idempotencyKey))
        return try OpenClawChatGatewayPayloadCodec.decodeProgressCardRefresh(data)
    }

    private func progressCardRequest(_ request: OpenClawChatGatewayRequest) async throws -> Data {
        guard let route = await self.currentSessionMutationRoute() else { throw CancellationError() }
        if request.params["agentId"] != nil {
            guard let supported = await self.gateway.supportsServerCapability(
                .progressCardAgentScope,
                ifCurrentRoute: route) else { throw CancellationError() }
            guard supported else {
                throw OpenClawChatProgressCardError.ownerScopeUnavailable
            }
        }
        return try await self.gateway.request(request, ifCurrentRoute: route)
    }

    func acquireReactionsRouteLease() async -> OpenClawChatReactionsRouteLease? {
        guard let route = await self.currentSessionMutationRoute(),
              let facts = await self.gateway.currentReactionAccess(ifCurrentRoute: route)
        else { return nil }
        return self.reactionsRouteLease(
            routeID: facts.routeID,
            access: OpenClawChatReactionAccess(
                role: facts.role,
                scopes: facts.scopes,
                sessionCap: facts.sessionCap,
                methods: facts.methods,
                userID: facts.userID),
            isCurrent: { await self.gateway.currentRoute() == route },
            request: { request in
                try await self.gateway.request(request, ifCurrentRoute: route)
            })
    }

    func acquireCollaborationRouteLease() async -> OpenClawChatCollaborationRouteLease? {
        guard let route = await self.currentSessionMutationRoute(),
              let facts = await self.gateway.currentReactionAccess(ifCurrentRoute: route)
        else { return nil }
        let gateway = self.gateway
        return await OpenClawChatCollaborationRouteLease(
            routeID: facts.routeID,
            methods: facts.methods,
            userID: facts.userID,
            connectionID: facts.connectionID,
            hasMultiplePeople: gateway.hasMultipleSessionSharingIdentities(ifCurrentRoute: route),
            hasOperatorWriteAccess: facts.role == "operator" &&
                (facts.scopes?.contains("operator.write") == true || facts.scopes?.contains("operator.admin") == true),
            isCurrent: { await gateway.currentRoute() == route },
            send: { request in try await gateway.request(request, ifCurrentRoute: route) })
    }

    func resolveInlineWidgetResource(
        path: String,
        replacing failedResource: OpenClawChatWidgetResource?) async -> OpenClawChatWidgetResource?
    {
        let gateway = self.gateway
        let widgetGateway = self.widgetGateway
        return await OpenClawChatWidgetURLResolver.resolveResource(
            target: path,
            replacing: failedResource,
            currentSurfaceRoutes: {
                let node = await widgetGateway?.currentCanvasHostRoute()
                let operatorSurface = await gateway.currentCanvasHostRoute()
                return (node: node, operatorSurface: operatorSurface)
            },
            // Prefer the device's node route; operator rotation covers clients
            // whose node role is unavailable or intentionally disabled.
            refreshNodeSurfaceRoute: { observed in
                await widgetGateway?.refreshCanvasHostRoute(replacing: observed?.url)
            },
            refreshOperatorSurfaceRoute: { observed in
                await gateway.refreshCanvasHostRoute(replacing: observed?.url)
            })
    }

    func loadSourceContext() async -> OpenClawChatSourceContext? {
        guard let route = await currentSessionMutationRoute() else { return nil }
        return await self.sourceResourceLoader?.loadContext(ifCurrentRoute: route)
    }

    func loadEmbedScriptsPermission() async -> Bool {
        guard let route = await currentSessionMutationRoute() else { return false }
        return await self.sourceResourceLoader?.loadEmbedScriptsPermission(ifCurrentRoute: route) ?? false
    }

    func loadProfileAvatar(id: String, revision: String) async -> CGImage? {
        guard let route = await currentSessionMutationRoute() else { return nil }
        return await self.sourceResourceLoader?.loadProfileAvatar(id: id, revision: revision, ifCurrentRoute: route)
    }

    func loadProjectIcon(id: String) async -> CGImage? {
        guard let route = await currentSessionMutationRoute() else { return nil }
        return await self.sourceResourceLoader?.loadProjectIcon(id: id, ifCurrentRoute: route)
    }

    func loadSourceFavicon(host: String) async -> CGImage? {
        guard let route = await currentSessionMutationRoute() else { return nil }
        return await self.sourceResourceLoader?.loadFavicon(host: host, ifCurrentRoute: route)
    }

    func loadImageThumbnail(sessionKey: String, artifactId: String) async throws -> OpenClawChatMediaData? {
        if let source = OpenClawChatInboundMedia.canonicalSource(artifactId) {
            guard let route = await gateway.currentRoute() else { return nil }
            let target = self.sessionTarget(for: sessionKey)
            return await self.sourceResourceLoader?.loadInboundImage(
                source,
                original: false,
                compactThumbnail: true,
                sessionKey: target.sessionKey,
                agentID: target.agentID,
                ifCurrentRoute: route)
        }
        guard OpenClawChatMediaKind.image.acceptsManagedArtifactID(artifactId), let mediaArtifactLoader,
              let route = await gateway.currentRoute(),
              let gatewayID = await gateway.currentGatewayID(ifCurrentRoute: route)
        else { return nil }
        let target = self.sessionTarget(for: sessionKey)
        let request = OpenClawChatGatewayRequests.artifactDownload(
            sessionKey: target.sessionKey,
            agentID: target.agentID,
            artifactId: artifactId,
            previewWidth: IOSMediaArtifactLoader.tilePreviewWidth)
        let bytes = try await gateway.request(request, ifCurrentRoute: route)
        let response = try await GatewayPayloadDecoding.decode(ArtifactsDownloadResult.self, from: bytes)
        guard response.artifact.id == artifactId,
              await self.gateway.currentRoute() == route else { throw CancellationError() }
        let media = try await mediaArtifactLoader.tileThumbnail(from: response, expectedGatewayID: gatewayID)
        guard await self.gateway.currentRoute() == route else { throw CancellationError() }
        return media
    }

    func loadMediaArtifact(
        sessionKey: String,
        artifactId: String,
        kind: OpenClawChatMediaKind,
        playback: OpenClawChatPlaybackMode?) async throws -> OpenClawChatLoadedMedia?
    {
        // A user's upload is not an artifact; history names it `media://inbound/<id>`. The transcript
        // reads its thumbnail; `.native` asks for the bytes as uploaded, for the viewer.
        if kind == .file, let source = OpenClawChatInboundMedia.canonicalSource(artifactId) {
            guard let route = await gateway.currentRoute() else { return nil }
            let target = self.sessionTarget(for: sessionKey)
            return try await self.sourceResourceLoader?.inboundMedia(
                source,
                kind: .file,
                original: true,
                compactThumbnail: false,
                sessionKey: target.sessionKey,
                agentID: target.agentID,
                ifNoneMatch: nil,
                ifCurrentRoute: route)
                .map(OpenClawChatLoadedMedia.data)
        }
        if kind == .image, let source = OpenClawChatInboundMedia.canonicalSource(artifactId) {
            guard let route = await gateway.currentRoute() else { return nil }
            let target = self.sessionTarget(for: sessionKey)
            return await self.sourceResourceLoader?.loadInboundImage(
                source,
                original: playback == .native,
                sessionKey: target.sessionKey,
                agentID: target.agentID,
                ifCurrentRoute: route)
                .map(OpenClawChatLoadedMedia.data)
        }
        guard kind.acceptsManagedArtifactID(artifactId),
              let mediaArtifactLoader,
              let route = await gateway.currentRoute(),
              let gatewayID = await gateway.currentGatewayID(ifCurrentRoute: route)
        else { return nil }
        let target = self.sessionTarget(for: sessionKey)
        let request = OpenClawChatGatewayRequests.artifactDownload(
            sessionKey: target.sessionKey,
            agentID: target.agentID,
            artifactId: artifactId)
        let data = try await gateway.request(request, ifCurrentRoute: route)
        let response = try JSONDecoder().decode(ArtifactsDownloadResult.self, from: data)
        guard response.artifact.id == artifactId,
              await self.gateway.currentRoute() == route else { throw CancellationError() }
        if kind != .image, let context = await self.imageCacheProvider?(true), context.gatewayID == gatewayID {
            let key = OpenClawChatMediaCacheKey(
                gatewayID: gatewayID,
                credentialBinding: context.binding,
                sessionKey: target.sessionKey,
                agentID: target.agentID,
                artifactID: artifactId,
                kind: kind,
                playback: playback)
            let stored = try? await context.cache.cachedMedia(key)
            let cached = stored
                .flatMap { kind.acceptsMIMEType($0.mimeType) && $0.data.count <= kind.maximumDownloadBytes ? $0 : nil }
            let loaded: OpenClawChatLoadedMedia
            do {
                loaded = try await mediaArtifactLoader.load(
                    response: response,
                    kind: kind,
                    playback: playback,
                    expectedGatewayID: gatewayID,
                    ifNoneMatch: cached?.etag)
            } catch IOSMediaArtifactLoader.LoadError.requestFailed(statusCode: 304) {
                guard let cached else { throw IOSMediaArtifactLoader.LoadError.invalidResponse }
                loaded = .data(cached)
            }
            guard !Task.isCancelled, await self.gateway.currentRoute() == route,
                  let current = await self.imageCacheProvider?(true), current.gatewayID == context.gatewayID,
                  current.binding == context.binding, current.cache === context.cache else { throw CancellationError() }
            if case let .data(media) = loaded, media.etag != cached?.etag || media.data != cached?.data {
                try? await context.cache.storeMedia(media, for: key)
            }
            return loaded
        }
        let loaded: OpenClawChatLoadedMedia = if kind == .image, playback == nil {
            try await mediaArtifactLoader.transcriptImage(from: response, expectedGatewayID: gatewayID)
        } else {
            try await mediaArtifactLoader.load(
                response: response, kind: kind, playback: playback, expectedGatewayID: gatewayID)
        }
        guard await self.gateway.currentRoute() == route else { throw CancellationError() }
        return loaded
    }

    func resolveInlineWidgetURL(path: String, replacing failedURL: URL?) async -> URL? {
        await self.resolveInlineWidgetResource(
            path: path,
            replacing: failedURL.map { OpenClawChatWidgetResource(url: $0) })?.url
    }

    func watchPreview(sessionKey: String) async throws -> [OpenClawWatchChatItem] {
        let target = self.sessionTarget(for: sessionKey)
        let request = OpenClawChatGatewayRequests.history(
            sessionKey: target.sessionKey, agentID: target.agentID, limit: 40, maxChars: 1000)
        let latest = try await self.gateway.request(
            method: request.method,
            params: request.params,
            timeoutMs: request.timeoutMs,
            as: OpenClawChatHistoryPayload.self)
        let items = OpenClawChatHistoryPresentation.makeWatchItems(from: latest.messages ?? [])
        guard items.count < OpenClawChatHistoryPresentation.previewItemLimit, latest.hasMore != false else {
            return items
        }
        let history = try await self.requestHistory(sessionKey: sessionKey, ifCurrentRoute: nil)
        return OpenClawChatHistoryPresentation.makeWatchItems(from: history.messages ?? [])
    }

    func requestHistory(
        sessionKey: String,
        agentID: String? = nil,
        inputRunIDs: [String]? = nil,
        cursor: String? = nil,
        maxBytes: Int? = nil,
        timeoutMs: Int? = nil,
        ifCurrentRoute expectedRoute: GatewayNodeSessionRoute?) async throws -> OpenClawChatHistoryPayload
    {
        let target = self.sessionTarget(for: sessionKey, overrideAgentID: agentID)
        let request = OpenClawChatGatewayRequests.history(
            sessionKey: target.sessionKey,
            agentID: target.agentID,
            inputRunIDs: inputRunIDs,
            cursor: cursor,
            maxBytes: maxBytes,
            timeoutMs: timeoutMs)
        let route = if let expectedRoute {
            expectedRoute
        } else {
            await self.gateway.currentRoute()
        }
        var params = request.params
        if route == nil { params.removeValue(forKey: "maxBytes") }
        var known: OpenClawChatKnownHistoryRows?
        if cursor == nil, let route, await self.subscriptions.acceptsKnownRows(route: route) {
            known = await self.subscriptions.knownRows(for: target, route: route)
            params["knownState"] = OpenClawChatKnownHistoryRows.requestState(known)
        }
        while true {
            do {
                let response = try await self.gateway.request(
                    method: request.method,
                    params: params,
                    timeoutMs: request.timeoutMs,
                    ifCurrentRoute: route,
                    as: OpenClawChatHistoryPayload.self)
                guard let payload = response.resolvingRows(from: known) else {
                    guard known != nil else { throw URLError(.cannotParseResponse) }
                    known = nil
                    params["knownState"] = OpenClawChatKnownHistoryRows.requestState(nil)
                    continue
                }
                if let route, let rows = payload.knownRows {
                    await self.subscriptions.keep(rows, for: target, route: route)
                    known = rows
                }
                if cursor == nil, params["maxBytes"] != nil,
                   Self.requiresDefaultOpeningHistoryWindow(payload)
                {
                    params.removeValue(forKey: "maxBytes")
                    if params["knownState"] != nil {
                        params["knownState"] = OpenClawChatKnownHistoryRows.requestState(known)
                    }
                    continue
                }
                return payload
            } catch {
                if let route, params["knownState"] != nil, Self.isUnsupportedKnownStateError(error) {
                    await self.subscriptions.refuseKnownRows(route: route)
                    params.removeValue(forKey: "knownState")
                    known = nil
                    continue
                }
                // Protocol-4 Gateways before the byte-budget field still support an opening read.
                guard cursor == nil, params["maxBytes"] != nil,
                      Self.isUnsupportedHistoryMaxBytesError(error) else { throw error }
                params.removeValue(forKey: "maxBytes")
            }
        }
    }

    static func requiresDefaultOpeningHistoryWindow(_ payload: OpenClawChatHistoryPayload) -> Bool {
        // Keep the former window when the cap clips live text, a complete display group, or unpageable rows.
        guard payload.inFlightRun != nil else { return self.clipsUnpageableHistory(payload) }
        return payload.inFlightRunUnclipped != true || payload.hasMore != false ||
            payload.olderCursor != nil || payload.deltaCursor == nil || payload.windowReset == true ||
            self.clipsUnpageableHistory(payload)
    }

    static func clipsUnpageableHistory(_ payload: OpenClawChatHistoryPayload) -> Bool {
        if payload.hasMore == true, payload.olderCursor == nil { return true }
        return payload.messages?.contains {
            $0.dictionaryValue?["__openclaw"]?.dictionaryValue?["reason"]?.stringValue == "oversized"
        } == true
    }

    private static func isUnsupportedKnownStateError(_ error: any Error) -> Bool {
        guard let error = error as? GatewayResponseError,
              error.method == "chat.history", error.code == "INVALID_REQUEST" else { return false }
        return error.message.contains("unexpected property 'knownState'")
    }

    static func isUnsupportedHistoryMaxBytesError(_ error: any Error) -> Bool {
        guard let error = error as? GatewayResponseError,
              error.method == "chat.history", error.code == "INVALID_REQUEST" else { return false }
        return error.message == "invalid chat.history params: at root: unexpected property 'maxBytes'"
    }

    static func isUnsupportedHistoryInputRunIDsError(_ error: any Error) -> Bool {
        // Gateways through v2026.8.1 reject this optional field without a capability bit.
        // Remove this wire-contract fallback once the minimum Gateway is v2026.8.2;
        // local doctor cannot upgrade a remote Gateway.
        guard let error = error as? GatewayResponseError,
              error.method == "chat.history",
              error.code == "INVALID_REQUEST"
        else { return false }
        return error.message == "invalid chat.history params: at root: unexpected property 'inputRunIds'"
    }

    func waitForRunCompletion(
        runId rawRunId: String,
        timeoutMs: Int) async -> OpenClawChatRunObservation
    {
        let route = await gateway.currentRoute()
        return await self.waitForRunResult(
            runId: rawRunId,
            timeoutMs: timeoutMs,
            ifCurrentRoute: route)?.observation ?? .unavailable
    }

    func waitForRunResult(
        runId rawRunId: String,
        timeoutMs: Int,
        ifCurrentRoute expectedRoute: GatewayNodeSessionRoute?) async
        -> OpenClawChatGatewayPayloadCodec.AgentWaitResponse?
    {
        let runId = rawRunId.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !runId.isEmpty, let expectedRoute else { return nil }

        do {
            let request = OpenClawChatGatewayRequests.agentWait(runID: runId, timeoutMs: timeoutMs)
            return try await self.gateway.request(
                method: request.method,
                params: request.params,
                timeoutMs: request.timeoutMs,
                ifCurrentRoute: expectedRoute,
                as: OpenClawChatGatewayPayloadCodec.AgentWaitResponse.self)
        } catch {
            Self.logger.warning("agent.wait failed \(error.localizedDescription, privacy: .public)")
            GatewayDiagnostics.log("agent.wait failed runId=\(runId) error=\(error.localizedDescription)")
            return nil
        }
    }

    func requestHealth(timeoutMs: Int) async throws -> Bool {
        // Health probes must not spend their request budget waiting for a reconnect.
        // The session owns reconnects; a later probe can use its new live route.
        guard let route = await gateway.currentRoute() else { throw CancellationError() }
        let res = try await gateway.request(
            OpenClawChatGatewayRequests.health(timeoutMs: timeoutMs),
            ifCurrentRoute: route)
        return (try? JSONDecoder().decode(OpenClawGatewayHealthOK.self, from: res))?.ok ?? true
    }

    func events() -> AsyncStream<OpenClawChatTransportEvent> {
        AsyncStream { continuation in
            let task = Task {
                let subscription = await self.gateway.makeServerEventSubscription(
                    matching: { OpenClawChatGatewayPayloadCodec.acceptsEvent($0) })
                defer {
                    subscription.cancel()
                    continuation.finish()
                }
                for await evt in subscription.events {
                    if Task.isCancelled {
                        return
                    }
                    if let mapped = OpenClawChatGatewayPayloadCodec.event(from: evt) {
                        switch mapped {
                        case .chatMetadataChanged, .modelSelectionChanged, .seqGap, .routeChanged:
                            await self.sourceResourceLoader?.invalidate()
                        default:
                            break
                        }
                        continuation.yield(mapped)
                    }
                }
            }

            continuation.onTermination = { @Sendable _ in
                task.cancel()
            }
        }
    }
}
