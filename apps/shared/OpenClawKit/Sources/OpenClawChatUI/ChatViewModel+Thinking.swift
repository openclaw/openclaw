import Foundation

extension OpenClawChatViewModel {
    func performSelectThinkingLevel(_ level: String) {
        let clearsOverride = level == Self.inheritedThinkingSelectionID
        let next = clearsOverride
            ? (Self.normalizedThinkingLevel(OpenClawChatThinkingProfile.resolve(
                session: self.currentSessionEntry(),
                defaults: self.sessionDefaults,
                model: self.selectedModelChoice(for: self.currentSessionEntry()))?.defaultLevel)
                ?? Self.normalizedThinkingLevel(self.thinkingLevel)
                ?? "off")
            : (Self.normalizedThinkingLevel(level) ?? "off")
        if clearsOverride {
            guard !self.thinkingOverrideIsInherited || self.prefersExplicitThinkingLevel else { return }
        } else {
            guard next != preferredThinkingLevel || self.thinkingOverrideIsInherited else { return }
        }

        self.errorText = nil
        let sessionKey = self.sessionKey
        let acceptedBaseline = Self.normalizedThinkingLevel(currentSessionEntry()?.thinkingLevel)
            ?? Self.normalizedThinkingLevel(thinkingLevel)
            ?? "off"
        let target = currentModelPatchTarget()
        if Self.normalizedThinkingLevel(acceptedSettingsPatchResultsByTarget[target]?.thinkingLevel) == nil {
            // Preserve the gateway-confirmed value across the whole queued lane.
            // Later optimistic selections must not become rollback truth.
            acceptedPreferredThinkingLevelsByTarget[target] = preferredThinkingLevel
            let session = currentSessionEntry()
            acceptedSettingsPatchResultsByTarget[target] = OpenClawChatModelPatchResult(
                key: session?.key ?? target.canonicalSessionKey,
                modelProvider: session?.modelProvider,
                model: session?.model,
                thinkingLevel: acceptedBaseline,
                thinkingLevels: session?.thinkingLevels)
        }
        if acceptedExplicitThinkingPreferencesByTarget[target] == nil {
            acceptedExplicitThinkingPreferencesByTarget[target] = prefersExplicitThinkingLevel
            acceptedConfirmedThinkingLevelsByTarget[target] = hasConfirmedThinkingLevel
            acceptedThinkingOverrideClearedByTarget[target] = currentSessionEntry()?.thinkingLevel == nil
        }
        prefersExplicitThinkingLevel = !clearsOverride
        hasConfirmedThinkingLevel = !clearsOverride
        preferredThinkingLevel = next
        thinkingLevel = next
        self.syncThinkingLevelOptions()
        self.updateCurrentSessionThinkingLevel(clearsOverride ? nil : next, sessionKey: sessionKey)
        let requestID = reserveSessionSettingsRequest(for: target)
        latestThinkingSelectionRequestIDsByTarget[target] = requestID
        thinkingPreferenceRequests[requestID] = .pending(PreferenceState(
            level: next,
            isExplicit: !clearsOverride))
        self.reconcileThinkingPreferenceRequests()
        enqueueSessionSettingsPatch(
            requestID: requestID,
            target: target,
            mayFinishAfterSend: true)
        { [weak self] routeLease in
            guard let self else { return }
            // Latest wins: a level that a newer pick replaced before its turn is never sent.
            guard requestID == self.latestThinkingSelectionRequestIDsByTarget[target] else {
                self.thinkingPreferenceRequests.removeValue(forKey: requestID)
                self.reconcileThinkingPreferenceRequests()
                return
            }
            var patchError: Error?
            do {
                guard let routeLease else { throw OpenClawChatTransportSendError.notDispatched }
                let patchResult = try await Self.retryingOnce {
                    try await routeLease.patchSessionSettings(
                        target.canonicalSessionKey,
                        target.agentID,
                        OpenClawChatSessionSettingsPatch(
                            thinkingLevel: .some(clearsOverride ? nil : next)))
                }
                let acceptedLevel = Self.normalizedThinkingLevel(patchResult?.thinkingLevel) ?? next
                let acceptedResult = self.mergedThinkingPatchSuccess(
                    patchResult,
                    acceptedLevel: acceptedLevel,
                    target: target)
                // Older queued successes remain rollback truth, but never replace
                // a newer optimistic selection in the session row or picker.
                self.lastSuccessfulSettingsPatchResultsByTarget[target] = acceptedResult
                self.acceptedSettingsPatchResultsByTarget[target] = acceptedResult
                self.acceptedPreferredThinkingLevelsByTarget[target] = acceptedLevel
                self.acceptedExplicitThinkingPreferencesByTarget[target] = !clearsOverride
                self.acceptedConfirmedThinkingLevelsByTarget[target] = !clearsOverride
                self.acceptedThinkingOverrideClearedByTarget[target] = clearsOverride
                self.lastSuccessfulSettingsPatchRequestIDsByTarget[target] = requestID
                self.lastSuccessfulThinkingOverrideClearedByTarget[target] = clearsOverride
                self.thinkingPreferenceRequests[requestID] = .succeeded(PreferenceState(
                    level: acceptedLevel,
                    isExplicit: !clearsOverride))
                self.reconcileThinkingPreferenceRequests()
            } catch {
                self.thinkingPreferenceRequests[requestID] = .failed
                self.reconcileThinkingPreferenceRequests()
                patchError = error
            }
            guard requestID == self.latestThinkingSelectionRequestIDsByTarget[target],
                  let state = self.modelControlState(for: target, originalSessionKey: sessionKey)
            else { return }
            let acceptedResult = self.acceptedSettingsPatchResultsByTarget[target]
            let acceptedLevel = Self.normalizedThinkingLevel(acceptedResult?.thinkingLevel)
                ?? acceptedBaseline
            let sessionLevel = self.acceptedThinkingOverrideClearedByTarget[target] == true ? nil : acceptedLevel
            self.updateCurrentSessionThinkingLevel(
                sessionLevel,
                sessionKey: state.key,
                exactMatchOnly: state.exactMatchOnly)
            self.updateCurrentSessionThinkingLevels(
                acceptedResult?.thinkingLevels,
                sessionKey: state.key,
                exactMatchOnly: state.exactMatchOnly)
            guard !state.exactMatchOnly else { return }
            self.prefersExplicitThinkingLevel = self.acceptedExplicitThinkingPreferencesByTarget[target] ?? false
            self.hasConfirmedThinkingLevel = self.acceptedConfirmedThinkingLevelsByTarget[target]
                ?? self.prefersExplicitThinkingLevel
            self.preferredThinkingLevel = self.acceptedPreferredThinkingLevelsByTarget[target] ?? acceptedLevel
            self.thinkingLevel = acceptedLevel
            self.syncThinkingLevelOptions()
            if let patchError {
                // Option resolution may project the preferred value when it is
                // supported. A rejection must still leave the applied state at
                // the gateway-confirmed rollback value.
                self.thinkingLevel = acceptedLevel
                self.updateCurrentSessionThinkingLevel(sessionLevel, sessionKey: sessionKey)
                #if os(iOS)
                chatUILogger
                    .error("sessions.patch(thinking) failed \(patchError.localizedDescription, privacy: .public)")
                self.reportSettingsChangeFailure(String(localized: "Couldn’t change effort")) { [weak self] in
                    self?.selectThinkingLevel(level)
                }
                #else
                self.reportFailure(
                    String(localized: "Couldn’t change the thinking level."),
                    patchError,
                    while: "select thinking level")
                #endif
            }
        }
    }

    private func mergedThinkingPatchSuccess(
        _ patchResult: OpenClawChatModelPatchResult?,
        acceptedLevel: String,
        target: ModelPatchTarget) -> OpenClawChatModelPatchResult
    {
        // Rollback truth can contain newer refreshed model metadata,
        // while the common success snapshot carries fast/verbosity patches.
        let accepted = self.acceptedSettingsPatchResultsByTarget[target]
        let successful = self.lastSuccessfulSettingsPatchResultsByTarget[target]
        return OpenClawChatModelPatchResult(
            key: patchResult?.key ?? accepted?.key ?? successful?.key ?? target.canonicalSessionKey,
            modelProvider: patchResult?.modelProvider ?? accepted?.modelProvider ?? successful?.modelProvider,
            model: patchResult?.model ?? accepted?.model ?? successful?.model,
            thinkingLevel: acceptedLevel,
            thinkingLevels: patchResult?.thinkingLevels ?? accepted?.thinkingLevels ?? successful?.thinkingLevels,
            fastMode: patchResult?.fastMode ?? successful?.fastMode ?? accepted?.fastMode,
            effectiveFastMode: patchResult?.effectiveFastMode ?? successful?.effectiveFastMode
                ?? accepted?.effectiveFastMode,
            verboseLevel: patchResult?.verboseLevel ?? successful?.verboseLevel ?? accepted?.verboseLevel)
    }

    private func reconcileThinkingPreferenceRequests() {
        let resolved = self.thinkingPreferenceRequests.keys.sorted(by: >)
            .compactMap { self.thinkingPreferenceRequests[$0]?.state }
            .first ?? self.confirmedThinkingPreference
        if resolved != self.emittedThinkingPreference {
            self.emittedThinkingPreference = resolved
            self.onThinkingLevelChanged?(resolved.level)
            self.onThinkingPreferenceChanged?(resolved.isExplicit ? resolved.level : nil)
        }
        guard !self.thinkingPreferenceRequests.values.contains(where: {
            if case .pending = $0 { return true }
            return false
        }) else { return }
        self.confirmedThinkingPreference = resolved
        self.thinkingPreferenceRequests.removeAll()
    }

    func updateCurrentSessionThinkingLevels(
        _ thinkingLevels: [OpenClawChatThinkingLevelOption]?,
        sessionKey: String,
        exactMatchOnly: Bool = false)
    {
        guard let thinkingLevels,
              let index = self.sessionIndexForModelState(sessionKey: sessionKey, exactMatchOnly: exactMatchOnly)
        else { return }
        sessions[index].thinkingLevels = thinkingLevels
        sessions[index].thinkingOptions = thinkingLevels.map(\.label)
    }

    /// Agent-qualified keys keep an immutable owner even when their main-session
    /// contract changes. Bare aliases cannot safely identify an inactive row.
    func inactiveSettingsStateKey(for target: ModelPatchTarget) -> String? {
        if target.agentID != nil || target.sessionRoutingContract != nil {
            guard OpenClawChatSessionKey.agentID(from: target.canonicalSessionKey) != nil else { return nil }
        }
        return target.canonicalSessionKey
    }

    func updateCurrentSessionThinkingLevel(
        _ thinkingLevel: String?,
        sessionKey: String,
        exactMatchOnly: Bool = false)
    {
        guard let index = self.sessionIndexForModelState(sessionKey: sessionKey, exactMatchOnly: exactMatchOnly)
        else { return }
        sessions[index].thinkingLevel = thinkingLevel
    }

    nonisolated static let inheritedThinkingLevelForSend = ""

    /// Thinking level captured for a live send or durable outbox row.
    /// Keeps explicit user choices and Gateway-confirmed levels (including
    /// `"off"` confirmed via live history), while representing the unchosen
    /// cold `"off"` seed as `inheritedThinkingLevelForSend` (`""`).
    var storedThinkingLevelForSend: String {
        if self.prefersExplicitThinkingLevel || self.hasConfirmedThinkingLevel {
            return self.preferredThinkingLevel
        }
        if Self.normalizedThinkingLevel(self.preferredThinkingLevel) != "off" {
            return self.preferredThinkingLevel
        }
        return Self.inheritedThinkingLevelForSend
    }

    func effectiveThinkingLevelForSend(
        _ storedLevel: String,
        sessionKey: String? = nil,
        canonicalSessionKey: String? = nil,
        agentID: String? = nil,
        sessionRoutingContract: String? = nil) -> String
    {
        let normalizedStored = Self.normalizedThinkingLevel(storedLevel)
        let usesCurrentSession = sessionKey == nil ||
            (sessionKey == self.sessionKey && canonicalSessionKey == nil && agentID == nil)
        let session: OpenClawChatSessionEntry?
        let modelChoice: OpenClawChatModelChoice?
        let target: ModelPatchTarget
        if !usesCurrentSession, let sessionKey {
            target = modelPatchTarget(
                sessionKey: sessionKey,
                canonicalSessionKey: canonicalSessionKey,
                agentID: agentID,
                sessionRoutingContract: sessionRoutingContract)
            // Sessions absent from the loaded list resolve to no metadata and fail
            // open for existing levels. Ultra is new enough that an older or
            // truncated list must use its shipped High meaning until advertised.
            session = sessionEntryForThinking(
                sessionKey: sessionKey,
                canonicalSessionKey: canonicalSessionKey,
                agentID: agentID)
            guard session != nil else {
                guard let normalizedStored else {
                    return Self.inheritedThinkingLevelForSend
                }
                let fallback = self.thinkingLevelWithoutGatewayMetadata(
                    normalizedStored,
                    target: target,
                    session: nil)
                return fallback == "ultra" ? "high" : (fallback ?? normalizedStored)
            }
            modelChoice = self.sessionModelChoice(for: session)
        } else {
            session = currentSessionEntry()
            modelChoice = self.selectedModelChoice(for: session)
            target = currentModelPatchTarget()
        }
        let effectiveModelChoice: OpenClawChatModelChoice?
        let effectiveDefaults: OpenClawChatSessionsDefaults?
        if normalizedStored == nil, session == nil {
            effectiveModelChoice = self.modelSelectionID != Self.defaultModelSelectionID
                ? self.modelChoices.first(where: { $0.selectionID == self.modelSelectionID })
                : nil
            effectiveDefaults = nil
        } else {
            effectiveModelChoice = modelChoice
            effectiveDefaults = self.sessionDefaults
        }
        let profile = OpenClawChatThinkingProfile.resolve(
            session: session, defaults: effectiveDefaults, model: effectiveModelChoice)
        let options = profile?.levels ?? []
        if Self.reasoningOptOutForcesOff(effectiveModelChoice, options: options) ||
            (!options.isEmpty && options.allSatisfy { $0.id == "off" })
        {
            return "off"
        }
        guard profile != nil else {
            guard let normalizedStored else {
                return Self.inheritedThinkingLevelForSend
            }
            return self.thinkingLevelWithoutGatewayMetadata(
                normalizedStored,
                target: target,
                session: session) ?? normalizedStored
        }
        guard let normalizedStored else {
            return Self.normalizedThinkingLevel(
                session?.effectiveThinkingLevel ?? session?.thinkingLevel ?? profile?.defaultLevel,
                options: options,
                fallback: session?.effectiveThinkingLevel ?? session?.thinkingLevel,
                defaultLevel: profile?.defaultLevel) ?? Self.inheritedThinkingLevelForSend
        }
        return Self.normalizedThinkingLevel(
            normalizedStored,
            options: options,
            fallback: session?.effectiveThinkingLevel ?? session?.thinkingLevel,
            defaultLevel: profile?.defaultLevel) ?? normalizedStored
    }

    func syncThinkingLevelOptions() {
        let currentSession = currentSessionEntry()
        let modelChoice = self.selectedModelChoice(for: currentSession)
        let profile = OpenClawChatThinkingProfile.resolve(
            session: currentSession, defaults: self.sessionDefaults, model: modelChoice)
        let options = profile?.levels ?? []
        showsThinkingPicker = options.contains { $0.id != "off" } &&
            !Self.reasoningOptOutForcesOff(modelChoice, options: options)
        let target = currentModelPatchTarget()
        let preferredLevel = self.prefersExplicitThinkingLevel
            ? self.preferredThinkingLevel
            : Self.normalizedThinkingLevel(currentSession?.thinkingLevel) ??
            Self.normalizedThinkingLevel(profile?.defaultLevel) ?? self.preferredThinkingLevel
        let preferred: String? = if profile != nil {
            Self.normalizedThinkingLevel(
                preferredLevel,
                options: options,
                fallback: currentSession?.effectiveThinkingLevel ?? currentSession?.thinkingLevel,
                defaultLevel: profile?.defaultLevel)
        } else {
            self.thinkingLevelWithoutGatewayMetadata(
                preferredLevel,
                target: target,
                session: currentSession)
        }
        let current = preferred ?? Self.normalizedThinkingLevel(currentSession?.thinkingLevel)
        if let current {
            self.thinkingLevel = current
        }
        thinkingLevelOptions = options
    }

    /// A catalog `reasoning: false` row gates thinking to Off only when the Gateway's
    /// thinking levels include Off. Runtimes with mandatory thinking (Claude CLI) keep
    /// the opt-out on the row but advertise no Off level, and reject an Off override.
    private static func reasoningOptOutForcesOff(
        _ modelChoice: OpenClawChatModelChoice?,
        options: [OpenClawChatThinkingLevelOption]) -> Bool
    {
        modelChoice?.reasoning == false && (options.isEmpty || options.contains { $0.id == "off" })
    }

    private func thinkingLevelWithoutGatewayMetadata(
        _ level: String,
        target: ModelPatchTarget,
        session: OpenClawChatSessionEntry?) -> String?
    {
        let preferred = Self.normalizedThinkingLevel(level)
        guard preferred == "ultra" else { return preferred }
        if let patched = Self.normalizedThinkingLevel(
            successfulModelPatchResult(for: target, session: session)?.thinkingLevel)
        {
            return patched
        }
        // Older gateways accept the legacy Ultra spelling as High but do not
        // return capability metadata. Never advertise/send more than they run.
        if completedModelPatchTargets.contains(target) {
            return "high"
        }
        return preferred
    }

    func selectedModelChoice(
        for currentSession: OpenClawChatSessionEntry?) -> OpenClawChatModelChoice?
    {
        let selectionID = self.modelSelectionID
        if selectionID != Self.defaultModelSelectionID {
            return modelChoices.first(where: { $0.selectionID == selectionID })
        }
        if self.modelSelectionPolicy?.restricted == true {
            let defaults = self.modelPickerDefault
            return self.modelChoice(modelID: defaults.model, provider: defaults.provider)
        }
        return self.sessionModelChoice(for: currentSession)
    }

    func sessionModelChoice(
        for currentSession: OpenClawChatSessionEntry?,
        choicesByID: [String: OpenClawChatModelChoice]? = nil) -> OpenClawChatModelChoice?
    {
        let useDefaults = ChatPayloadDecoding.trimmedNonEmptyString(currentSession?.model) == nil
        return self.modelChoice(
            modelID: useDefaults ? self.sessionDefaults?.model : currentSession?.model,
            provider: useDefaults ? self.sessionDefaults?.modelProvider : currentSession?.modelProvider,
            choicesByID: choicesByID)
    }

    func modelChoice(
        modelID: String?,
        provider: String?,
        choicesByID: [String: OpenClawChatModelChoice]? = nil) -> OpenClawChatModelChoice?
    {
        guard let modelID = ChatPayloadDecoding.trimmedNonEmptyString(modelID) else { return nil }
        let provider = ChatPayloadDecoding.trimmedNonEmptyString(provider)
        let selectionID = provider.map { Self.providerQualifiedModelSelectionID(modelID: modelID, provider: $0) } ??
            modelID
        if let choicesByID {
            if let exact = choicesByID[selectionID] { return exact }
        } else if let exact = self.modelChoices.first(where: { $0.selectionID == selectionID }) {
            return exact
        }
        guard provider == nil else { return nil }
        let matches = self.modelChoices.filter { $0.modelID == modelID }
        return matches.count == 1 ? matches[0] : nil
    }

    static func normalizedThinkingLevel(_ level: String?) -> String? {
        guard let level else { return nil }
        let trimmed = level.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard !trimmed.isEmpty else { return nil }
        let collapsed = trimmed.replacingOccurrences(
            of: "[\\s_-]+",
            with: "",
            options: .regularExpression)

        switch collapsed {
        case "adaptive", "auto":
            return "adaptive"
        case "max":
            return "max"
        case "ultra":
            return "ultra"
        case "xhigh", "extrahigh":
            return "xhigh"
        case "off", "none":
            return "off"
        case "on", "enable", "enabled":
            return "low"
        case "min", "minimal", "think":
            return "minimal"
        case "low", "thinkhard":
            return "low"
        case "mid", "med", "medium", "thinkharder", "harder":
            return "medium"
        case "high", "ultrathink", "thinkhardest", "highest":
            return "high"
        default:
            return trimmed
        }
    }

    static func normalizedThinkingLevel(
        _ level: String?,
        options: [OpenClawChatThinkingLevelOption],
        fallback: String? = nil,
        defaultLevel: String? = nil) -> String?
    {
        guard let normalized = normalizedThinkingLevel(level) else { return nil }
        let advertised = options.compactMap { self.normalizedThinkingLevel($0.id) }
        if advertised.contains(normalized) { return normalized }
        if let fallback = normalizedThinkingLevel(fallback), advertised.contains(fallback) {
            return fallback
        }
        guard !advertised.isEmpty else { return normalized }
        let defaultLevel = self.normalizedThinkingLevel(defaultLevel).flatMap { advertised.contains($0) ? $0 : nil }
        // A fresh chat stores Off before it receives the Gateway's mandatory levels.
        if normalized == "off" || normalized == "persistent" { return defaultLevel ?? advertised.first }
        if normalized == "adaptive", let defaultLevel, defaultLevel != "off" { return defaultLevel }
        let requestedRank = self.thinkingLevelRank(normalized)
        guard requestedRank >= 0 else { return normalized }
        // Ultra and Persistent change how the agent works, so only a person picks them.
        let ordinary = advertised
            .filter { !["off", "ultra", "persistent"].contains($0) }
            .sorted { self.thinkingLevelRank($0) < self.thinkingLevelRank($1) }
        return ordinary.last { self.thinkingLevelRank($0) <= requestedRank } ?? ordinary.first ?? "off"
    }

    private static func thinkingLevelRank(_ level: String) -> Int {
        switch level {
        case "off": 0
        case "minimal": 10
        case "low": 20
        case "medium", "adaptive": 30
        case "high": 40
        case "xhigh": 60
        case "max": 70
        case "ultra": 80
        default: -1
        }
    }
}
