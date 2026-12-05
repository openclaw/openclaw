import Foundation

struct ChatLiveRunState: Equatable, Sendable {
    var sequence = 0
    var outputTokens: Int?
    var terminal = false
    var hasAgentAssistantText = false
}

extension OpenClawChatViewModel {
    var resolvedMainSessionKey: String {
        if let agentID = self.explicitSessionAgentID ?? OpenClawChatSessionKey.agentID(from: self.sessionKey) {
            return self.mainSessionKey(forAgent: agentID)
        }
        return ChatPayloadDecoding.trimmedNonEmptyString(self.sessionDefaults?.mainSessionKey) ?? "main"
    }

    /// Sequence and token telemetry do not change which runs are active.
    var liveRunStateByRunID: [String: ChatLiveRunState] {
        get {
            self.access(keyPath: \.liveRunStateByRunID)
            return self.liveRunStateStorage
        }
        set {
            let lifecycle: (ChatLiveRunState) -> ChatLiveRunState = { state in
                var state = state
                state.sequence = 0
                state.outputTokens = nil
                return state
            }
            let lifecycleChanged = newValue.mapValues(lifecycle) != self.liveRunStateStorage.mapValues(lifecycle)
            let tokensChanged = newValue.compactMapValues(\.outputTokens) !=
                self.liveRunStateStorage.compactMapValues(\.outputTokens)
            let update = {
                if lifecycleChanged {
                    self.withMutation(keyPath: \.liveRunStateByRunID) { self.liveRunStateStorage = newValue }
                } else {
                    self.liveRunStateStorage = newValue
                }
            }
            if tokensChanged {
                self.withMutation(keyPath: \.liveRunOutputTokens, update)
            } else {
                update()
            }
        }
    }

    func usesMutableContractRouting(sessionKey: String, contract: String?) -> Bool {
        if OpenClawChatSessionKey.agentID(from: sessionKey) == nil {
            return true
        }
        let parts = sessionKey
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .split(separator: ":", maxSplits: 2, omittingEmptySubsequences: false)
        guard parts.count == 3 else { return false }
        let normalizedSessionKey = parts[2].trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let resolvedMainParts = self.resolvedMainSessionKey
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .split(separator: ":", maxSplits: 2, omittingEmptySubsequences: false)
        let normalizedMainSessionKey = String(resolvedMainParts.last ?? "")
            .trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let contractMainKey = OpenClawChatSessionRoutingContract.parse(contract)?.mainKey ?? ""
        return normalizedSessionKey == "global" ||
            normalizedSessionKey == "main" ||
            normalizedSessionKey == normalizedMainSessionKey ||
            normalizedSessionKey == contractMainKey
    }

    nonisolated static func chatContextUsageFraction(for session: OpenClawChatSessionEntry?) -> Double? {
        guard session?.totalTokensFresh != false,
              let totalTokens = session?.totalTokens,
              totalTokens >= 0,
              let contextTokens = session?.contextTokens,
              contextTokens > 0
        else {
            return nil
        }
        return min(max(Double(totalTokens) / Double(contextTokens), 0), 1)
    }

    func syncContextUsageFraction() {
        let mainSessionKey = self.resolvedMainSessionKey
        let activeSessionKey = self.sessionKey == "main" && mainSessionKey != "main"
            ? mainSessionKey
            : self.sessionKey
        let currentSession = self.sessions.first(where: { $0.key == activeSessionKey }) ??
            self.sessions.first(where: {
                self.matchesCurrentSessionKey(incoming: $0.key, current: self.sessionKey)
            })
        self.contextUsageFraction = Self.chatContextUsageFraction(for: currentSession)
    }

    /// Session lists publish canonical agent keys even when the UI presents `main`.
    /// Keep visible model metadata on the same exact-then-alias read path.
    public func currentSessionEntry() -> OpenClawChatSessionEntry? {
        if let draft = self.newChatDraft, draft.key == self.sessionKey { return draft.entry }
        return self.sessions.first(where: { $0.key == self.sessionKey }) ??
            self.sessions.first(where: {
                self.matchesCurrentSessionKey(incoming: $0.key, current: self.sessionKey)
            })
    }

    /// The open chat's row, including one the capped roster leaves out, such as an older chat.
    public func activeSessionEntry() -> OpenClawChatSessionEntry? {
        self.currentSessionEntry() ?? self.retainedActiveSession
    }

    /// Session opt-in; hosts also apply their local trace preference.
    public var currentSessionReasoningVisible: Bool {
        (self.currentSessionEntry() ?? self.retainedActiveSession)?.reasoningLevel == "on"
    }

    static func preferredLiveUsageRunID(
        localRunIDs: Set<String>,
        sessionActiveRunIDs: [String]) -> String?
    {
        sessionActiveRunIDs.first(where: localRunIDs.contains) ??
            localRunIDs.min() ??
            sessionActiveRunIDs.first
    }

    var liveLocalRunIDs: Set<String> {
        Set(self.pendingRuns.filter { self.liveRunStateByRunID[$0]?.terminal != true })
    }

    var liveAdvertisedRunIDs: [String] {
        self.activeSessionRunIDs.filter { self.liveRunStateByRunID[$0]?.terminal != true }
    }

    var liveUsageRunID: String? {
        Self.preferredLiveUsageRunID(
            localRunIDs: self.liveLocalRunIDs,
            sessionActiveRunIDs: self.liveAdvertisedRunIDs)
    }

    var liveRunOutputTokens: Int? {
        self.access(keyPath: \.liveRunOutputTokens)
        return self.liveUsageRunID.flatMap { self.liveRunStateStorage[$0]?.outputTokens }
    }

    var hasAdvertisedLiveRun: Bool {
        !self.liveAdvertisedRunIDs.isEmpty
    }

    func updateActiveSessionRunIDs(_ runIDs: [String]?) {
        guard let runIDs else { return }
        var seen = Set<String>()
        let normalized = runIDs.compactMap { runID -> String? in
            guard let runID = ChatPayloadDecoding.trimmedNonEmptyString(runID),
                  seen.insert(runID).inserted
            else {
                return nil
            }
            return runID
        }
        let authoritativeRunIDs = Set(normalized)
        let removedStates = self.liveRunStateByRunID.filter { !authoritativeRunIDs.contains($0.key) }
        for (runID, state) in removedStates where state.terminal || !self.pendingRuns.contains(runID) {
            // Explicit absence releases a terminal tombstone, but the sequence
            // stays monotonic if the gateway later reuses the same run ID.
            self.liveRunStateByRunID[runID] = ChatLiveRunState(
                sequence: state.sequence,
                outputTokens: nil,
                terminal: false)
        }
        guard normalized != self.activeSessionRunIDs else { return }
        self.activeSessionRunIDs = normalized
        self.markTimelineChanged()
    }

    func syncActiveSessionMetadata() {
        let entry = self.currentSessionEntry()
        if let entry {
            self.retainedActiveSession = entry
        }
        self.updateActiveSessionRunIDs(entry?.activeRunIds ?? [])
    }

    func ownsLiveTelemetryRun(_ runID: String) -> Bool {
        self.liveRunStateByRunID[runID]?.terminal != true &&
            (self.pendingRuns.contains(runID) || self.activeSessionRunIDs.contains(runID))
    }

    @discardableResult
    func acceptLiveRunSequence(runID: String, sequence: Int, outputTokens: Int? = nil) -> Bool {
        guard sequence > 0, outputTokens.map({ $0 > 0 }) != false,
              self.ownsLiveTelemetryRun(runID) else { return false }
        var state = self.liveRunStateByRunID[runID] ?? ChatLiveRunState()
        guard sequence > state.sequence else { return false }
        state.sequence = sequence
        if let outputTokens {
            state.outputTokens = max(outputTokens, state.outputTokens ?? 0)
        }
        self.liveRunStateByRunID[runID] = state
        return true
    }

    func retireTerminalRun(_ runID: String?) {
        guard let runID = ChatPayloadDecoding.trimmedNonEmptyString(runID) else { return }
        // Advertised-only runs must fence earlier history even after a later
        // session snapshot releases their terminal tombstone.
        self.invalidateRunSnapshots()
        let previous = self.liveRunStateByRunID[runID]
        self.liveRunStateByRunID[runID] = ChatLiveRunState(
            sequence: previous?.sequence ?? 0,
            outputTokens: previous?.outputTokens,
            terminal: true)
    }

    func clearLiveRunState(for runID: String) {
        self.liveRunStateByRunID[runID] = nil
    }

    func invalidateIncompleteLiveRunUsage() {
        for (runID, state) in self.liveRunStateByRunID where !state.terminal && state.outputTokens != nil {
            self.liveRunStateByRunID[runID]?.outputTokens = nil
        }
    }

    /// Session mutations and their ordering use the routed gateway identity,
    /// never a presentation alias such as `main`.
    func sessionMutationIdentity(for key: String, listedKey: String? = nil, agentID: String? = nil) -> String {
        let entry = self.sessions.first(where: { $0.key == key }) ??
            (self.matchesCurrentSessionKey(incoming: key, current: self.sessionKey)
                ? self.currentSessionEntry()
                : nil)
        let target = self.modelPatchTarget(
            sessionKey: key,
            canonicalSessionKey: listedKey ?? entry?.key,
            agentID: OpenClawChatSessionKey.agentID(from: key) ?? agentID ??
                entry?.agentId ?? self.currentSessionSnapshot().deliveryAgentID,
            sessionRoutingContract: nil)
        if target.canonicalSessionKey == "global", let owner = target.agentID {
            return self.composerSessionKey(for: "global", agentID: owner)
        }
        return target.canonicalSessionKey
    }

    func applyingLocalUnreadOverrides(
        to sessions: [OpenClawChatSessionEntry]) -> [OpenClawChatSessionEntry]
    {
        sessions.map { session in
            var session = session
            let identityKey = self.sessionMutationIdentity(
                for: session.key, listedKey: session.key, agentID: session.agentId)
            if let unread = self.unreadPatchGuard.localUnreadOverride(key: identityKey) {
                session.unread = unread
            }
            return session
        }
    }

    func currentModelPatchTarget() -> ModelPatchTarget {
        self.currentModelPatchTarget(entry: self.currentSessionEntry())
    }

    func currentModelPatchTarget(entry: OpenClawChatSessionEntry?) -> ModelPatchTarget {
        let session = self.currentSessionSnapshot()
        return self.modelPatchTarget(
            sessionKey: session.key,
            canonicalSessionKey: entry?.key,
            agentID: session.deliveryAgentID,
            sessionRoutingContract: session.sessionRoutingContract)
    }

    /// Model coordination uses the immutable gateway route, never a presentation alias such as `main`.
    func modelPatchTarget(
        sessionKey: String,
        canonicalSessionKey: String? = nil,
        agentID: String?,
        sessionRoutingContract: String?) -> ModelPatchTarget
    {
        let presentationKey = sessionKey.trimmingCharacters(in: .whitespacesAndNewlines)
        let candidate = ChatPayloadDecoding.trimmedNonEmptyString(canonicalSessionKey) ?? presentationKey
        let routeAgentID = Self.normalizedAgentId(agentID)
        let normalizedCandidate = candidate.lowercased()
        let targetKey: String
        let targetAgentID: String?
        if OpenClawChatSessionKey.agentID(from: candidate) != nil || normalizedCandidate == "unknown" {
            targetKey = candidate
            targetAgentID = nil
        } else if normalizedCandidate == "global" {
            targetKey = candidate
            targetAgentID = routeAgentID
        } else if let routeAgentID {
            targetKey = "agent:\(routeAgentID):\(candidate)"
            targetAgentID = nil
        } else {
            targetKey = candidate
            targetAgentID = nil
        }
        let normalizedContract = sessionRoutingContract?
            .trimmingCharacters(in: .whitespacesAndNewlines)
        let routeContract: String? = if self.usesMutableContractRouting(
            sessionKey: candidate,
            contract: normalizedContract)
        {
            normalizedContract?.isEmpty == false ? normalizedContract : nil
        } else {
            nil
        }
        return ModelPatchTarget(
            canonicalSessionKey: targetKey,
            agentID: targetAgentID,
            sessionRoutingContract: routeContract)
    }

    func sessionSettingsPatchTarget(
        in sessionKey: String,
        canonicalSessionKey: String?,
        agentID: String?,
        sessionRoutingContract: String?) -> ModelPatchTarget
    {
        if canonicalSessionKey == nil,
           agentID == nil,
           sessionRoutingContract == nil,
           sessionKey == self.sessionKey
        {
            return self.currentModelPatchTarget()
        }
        return self.modelPatchTarget(
            sessionKey: sessionKey,
            canonicalSessionKey: canonicalSessionKey,
            agentID: agentID,
            sessionRoutingContract: sessionRoutingContract)
    }

    func sessionEntryForThinking(
        sessionKey: String,
        canonicalSessionKey: String?,
        agentID: String?) -> OpenClawChatSessionEntry?
    {
        if let canonicalSessionKey,
           let exact = self.sessions.first(where: { $0.key == canonicalSessionKey })
        {
            return exact
        }
        if let exact = self.sessions.first(where: { $0.key == sessionKey }) {
            return exact
        }
        return self.sessions.first(where: {
            Self.matchesCurrentSessionKey(
                incoming: $0.key,
                agentId: $0.agentId,
                current: sessionKey,
                mainSessionKey: self.resolvedMainSessionKey,
                activeAgentId: agentID,
                sessionRoutingContract: self.agentCatalog?.sessionRoutingContract ?? self.sessionRoutingContract)
        })
    }

    func successfulModelPatchResult(
        for target: ModelPatchTarget,
        session: OpenClawChatSessionEntry?) -> OpenClawChatModelPatchResult?
    {
        guard let session,
              let result = self.lastSuccessfulSettingsPatchResultsByTarget[target]
        else { return nil }
        let sessionModel = ChatPayloadDecoding.trimmedNonEmptyString(session.model ?? self.sessionDefaults?.model)
        let sessionProvider = ChatPayloadDecoding
            .trimmedNonEmptyString(session.modelProvider ?? self.sessionDefaults?.modelProvider)
        let resultModel = ChatPayloadDecoding.trimmedNonEmptyString(result.model)
        let resultProvider = ChatPayloadDecoding.trimmedNonEmptyString(result.modelProvider)
        guard resultModel == nil || resultModel == sessionModel else { return nil }
        guard resultProvider == nil || resultProvider == sessionProvider else { return nil }
        return result
    }

    func sessionIndexForModelState(sessionKey: String, exactMatchOnly: Bool = false) -> Int? {
        let exact = self.sessions.firstIndex(where: { $0.key == sessionKey })
        guard exact == nil, !exactMatchOnly else { return exact }
        return self.sessions.firstIndex(where: {
            self.matchesCurrentSessionKey(incoming: $0.key, current: sessionKey)
        })
    }

    func updateCurrentSessionModel(
        modelID: String?,
        modelProvider: String?,
        sessionKey: String,
        agentID: String?,
        syncSelection: Bool)
    {
        if self.newChatDraft?.key == sessionKey {
            if syncSelection { self.syncSelectedModel() }
            return
        }
        let existingIndex = self.sessionIndexForModelState(sessionKey: sessionKey)
        var updated = existingIndex.map { self.sessions[$0] }
            ?? self.sidebarData?.row(key: sessionKey, agentID: self.currentSessionSnapshot().deliveryAgentID)
            ?? OpenClawChatSessionEntry(key: sessionKey)
        if self.sidebarData != nil { updated.agentId = updated.agentId ?? agentID }
        // Thinking metadata follows model identity; stale options must not survive a model change.
        let preservesThinkingMetadata =
            ChatPayloadDecoding.trimmedNonEmptyString(updated.model) ==
            ChatPayloadDecoding.trimmedNonEmptyString(modelID) &&
            ChatPayloadDecoding.trimmedNonEmptyString(updated.modelProvider) ==
            ChatPayloadDecoding.trimmedNonEmptyString(modelProvider)
        updated.modelProvider = modelProvider
        updated.model = modelID
        if !preservesThinkingMetadata {
            updated.contextTokens = nil
            updated.thinkingLevel = nil
            updated.thinkingLevels = nil
            updated.thinkingOptions = nil
            updated.thinkingDefault = nil
        }
        if let index = existingIndex {
            self.sessions[index] = updated
        } else {
            self.sessions.append(updated)
        }
        if syncSelection {
            self.syncSelectedModel()
        }
    }

    static func providerQualifiedModelSelectionID(modelID: String, provider: String) -> String {
        let providerPrefix = "\(provider)/"
        return modelID.hasPrefix(providerPrefix) ? modelID : "\(providerPrefix)\(modelID)"
    }

    public var sessionChoices: [OpenClawChatSessionEntry] {
        let now = Date().timeIntervalSince1970 * 1000
        let cutoff = now - (24 * 60 * 60 * 1000)
        let sorted = OpenClawChatSessionListOrganizer.organize(sessions)
        let mainSessionKey = self.resolvedMainSessionKey

        var result: [OpenClawChatSessionEntry] = []
        var included = Set<String>()

        // Always show the resolved main session first, even if it hasn't been updated recently.
        result.append(sorted.first(where: { $0.key == mainSessionKey }) ?? .init(key: mainSessionKey))
        included.insert(mainSessionKey)

        for entry in sorted {
            guard !included.contains(entry.key) else { continue }
            guard entry.key == sessionKey || !ChatSessionSidebarModel.isHiddenInternalSession(entry.key)
            else { continue }
            // Pinned sessions stay reachable regardless of recency.
            guard (entry.updatedAt ?? 0) >= cutoff || entry.isPinned else { continue }
            result.append(entry)
            included.insert(entry.key)
        }

        if !self.isNewChatDraft, !included.contains(sessionKey) {
            result.append(sorted.first(where: { $0.key == self.sessionKey }) ?? .init(key: sessionKey))
        }

        return result
    }

    func matchesCurrentSessionKey(incoming: String, current: String) -> Bool {
        self.matchesCurrentSessionKey(
            incoming: incoming,
            agentId: self.sessions.first(where: { $0.key == incoming })?.agentId,
            current: current)
    }

    func matchesCurrentSessionKey(incoming: String, agentId: String?, current: String) -> Bool {
        Self.matchesCurrentSessionKey(
            incoming: incoming,
            agentId: agentId,
            current: current,
            mainSessionKey: self.resolvedMainSessionKey,
            activeAgentId: self.explicitSessionAgentID ?? activeAgentId,
            sessionRoutingContract: self.agentCatalog?.sessionRoutingContract ?? self.sessionRoutingContract)
    }

    static func matchesCurrentSessionKey(
        incoming: String,
        agentId: String? = nil,
        current: String,
        mainSessionKey: String,
        activeAgentId: String? = nil,
        sessionRoutingContract: String? = nil)
        -> Bool
    {
        let routing = OpenClawChatSessionRoutingContract.parse(sessionRoutingContract)
        let incomingNormalized = OpenClawChatSessionKey.comparisonKey(ChatSessionNavigation.comparisonKey(
            incoming, agentID: agentId, scope: routing?.scope, mainKey: routing?.mainKey))
        let currentNormalized = OpenClawChatSessionKey.comparisonKey(ChatSessionNavigation.comparisonKey(
            current, agentID: activeAgentId, scope: routing?.scope, mainKey: routing?.mainKey))
        if incomingNormalized == currentNormalized {
            if OpenClawChatSessionKey.agentID(from: currentNormalized) == nil {
                // `global` is always agent-ambiguous. Ordinary exact keys can
                // arrive before bootstrap publishes the active agent; accept
                // them until there is ownership metadata to compare.
                if currentNormalized != "global",
                   self.normalizedAgentId(activeAgentId) == nil
                {
                    return true
                }
                return Self.matchesAliasAgent(
                    incomingKey: incomingNormalized,
                    agentId: agentId,
                    currentKey: currentNormalized,
                    activeAgentId: activeAgentId)
            }
            return true
        }

        let mainNormalized = OpenClawChatSessionKey.comparisonKey(mainSessionKey)
        if Self.matchesMainAlias(
            incoming: incomingNormalized,
            current: currentNormalized,
            mainSessionKey: mainNormalized)
        {
            return Self.matchesAliasAgent(
                incomingKey: incomingNormalized,
                agentId: agentId,
                currentKey: currentNormalized,
                activeAgentId: activeAgentId,
                allowIncomingOwnerWhenCurrentUnknown: true)
        }
        if Self.matchesSelectedAgentWrapper(incoming: incomingNormalized, current: currentNormalized) {
            return Self.matchesAliasAgent(
                incomingKey: incomingNormalized,
                agentId: agentId,
                currentKey: currentNormalized,
                activeAgentId: activeAgentId)
        }
        return false
    }

    private static func normalizedAgentId(_ agentId: String?) -> String? {
        ChatPayloadDecoding.trimmedNonEmptyString(agentId)?.lowercased()
    }

    private static func matchesAliasAgent(
        incomingKey: String,
        agentId: String?,
        currentKey: String,
        activeAgentId: String?,
        allowIncomingOwnerWhenCurrentUnknown: Bool = false) -> Bool
    {
        let currentAgentID = OpenClawChatSessionKey.agentID(from: currentKey) ?? self.normalizedAgentId(activeAgentId)
        let payloadAgentID = self.normalizedAgentId(agentId)
        let keyAgentID = OpenClawChatSessionKey.agentID(from: incomingKey)
        if let payloadAgentID, let keyAgentID, payloadAgentID != keyAgentID {
            return false
        }
        let incomingAgentID = payloadAgentID ?? keyAgentID
        guard let currentAgentID else {
            return allowIncomingOwnerWhenCurrentUnknown && incomingAgentID != nil
        }
        guard let incomingAgentID else { return true }
        return incomingAgentID == currentAgentID
    }

    private static func matchesSelectedAgentWrapper(incoming: String, current: String) -> Bool {
        guard incoming != "global", current != "global" else { return false }
        let incomingParts = incoming.split(separator: ":", maxSplits: 2, omittingEmptySubsequences: false)
        if incomingParts.count == 3,
           incomingParts[0] == "agent",
           String(incomingParts[2]) == current
        {
            return true
        }
        let currentParts = current.split(separator: ":", maxSplits: 2, omittingEmptySubsequences: false)
        return currentParts.count == 3 &&
            currentParts[0] == "agent" &&
            String(currentParts[2]) == incoming
    }

    private static func matchesMainAlias(incoming: String, current: String, mainSessionKey: String) -> Bool {
        if current == "main", incoming == mainSessionKey, mainSessionKey != "main" {
            return true
        }
        if incoming == "main", current == mainSessionKey, mainSessionKey != "main" {
            return true
        }
        return (current == "main" && incoming == "agent:main:main") ||
            (incoming == "main" && current == "agent:main:main")
    }
}
