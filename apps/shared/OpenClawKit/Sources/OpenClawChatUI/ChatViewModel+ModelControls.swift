import Foundation

enum ChatModelCatalogIssue {
    case unsupportedGateway
    case loadFailed
}

extension OpenClawChatViewModel {
    public nonisolated static let defaultModelSelectionID = "__default__"
    public nonisolated static let inheritedThinkingSelectionID = "__inherited__"

    func projectedModelSelectionID(_ requested: String) -> String {
        guard !self.modelCatalogInvalidated else { return Self.defaultModelSelectionID }
        guard self.modelSelectionPolicy?.restricted == true else { return requested }
        return self.modelChoices.contains(where: { $0.selectionID == requested || $0.modelID == requested })
            ? requested : Self.defaultModelSelectionID
    }

    public var defaultModelLabel: String {
        let defaults = self.modelPickerDefault
        guard let defaultModelID = normalizedModelSelectionID(defaults.model, provider: defaults.provider) else {
            return "Default"
        }
        return "Default: \(defaultModelID)"
    }

    func invalidateModelChoices(awaitingRefresh: Bool = false) {
        #if os(iOS)
        self.refreshingConfirmedModel = false
        self.isAwaitingModelCatalog = awaitingRefresh
        #endif
        self.nextModelCatalogRequestID &+= 1
        self.presentationModelCatalogRequest?.task.cancel()
        self.presentationModelCatalogRequest = nil
        self.modelCatalogInvalidated = true
        self.hasReceivedModelCatalog = false
        self.modelChoices = []
        self.modelFavoritesAgentID = nil
    }

    public var modelCatalogMessage: String? {
        guard self.modelCatalogIssue == .loadFailed else { return nil }
        #if os(iOS)
        return String(localized: "Couldn’t load models.")
        #else
        return String(localized: "Model choices could not load. Reconnect and try again.")
        #endif
    }

    func presentationModelCatalogRead(session: SessionSnapshot) -> Task<Void, Never> {
        if self.modelChoices.isEmpty { self.modelCatalogIssue = nil }
        if let pending = self.presentationModelCatalogRequest,
           pending.session == session, pending.requestID == self.nextModelCatalogRequestID
        {
            return pending.task
        }
        self.nextModelCatalogRequestID &+= 1
        let requestID = self.nextModelCatalogRequestID
        let task = Task {
            defer {
                if self.presentationModelCatalogRequest?.requestID == requestID {
                    self.presentationModelCatalogRequest = nil
                }
            }
            await self.fetchModels(session: session, requestID: requestID)
        }
        self.presentationModelCatalogRequest = (session, requestID, task)
        return task
    }

    #if os(iOS)
    var showsSavedModelName: Bool {
        !self.hasAppliedLiveSessions && !self.isAwaitingModelCatalog &&
            self.selectedModelChoice(for: self.activeSessionEntry()) != nil
    }

    func restoreSavedModelName() {
        guard !self.hasAppliedLiveSessions, !self.isAwaitingModelCatalog, !self.isUpdatingSessionSettings
        else { return }
        if self.modelChoices.isEmpty, let key = self.modelCatalogCacheKey,
           let saved = ChatModelCatalogCache.load(key)
        {
            self.modelChoices = saved
        }
        guard !self.modelChoices.isEmpty else { return }
        self.syncSelectedModel()
        self.syncThinkingLevelOptions()
    }
    #endif

    func fetchModels(sessionSnapshot: SessionSnapshot? = nil) async {
        #if os(iOS)
        if let sessionSnapshot, !self.isCurrentSession(sessionSnapshot) { return }
        self.presentationModelCatalogRequest?.task.cancel()
        self.presentationModelCatalogRequest = nil
        #endif
        self.nextModelCatalogRequestID &+= 1
        await self.fetchModels(
            session: sessionSnapshot ?? self.currentSessionSnapshot(),
            requestID: self.nextModelCatalogRequestID)
    }

    private func fetchModels(session: SessionSnapshot, requestID: UInt64) async {
        #if os(iOS)
        if self.isLoading, !self.refreshingConfirmedModel, self.isWaitingForComposerModelName,
           requestID == self.nextModelCatalogRequestID
        {
            self.isAwaitingModelCatalog = true
        }
        defer {
            if self.isAwaitingModelCatalog, requestID == self.nextModelCatalogRequestID {
                self.isAwaitingModelCatalog = false
            }
        }
        #endif
        let target = self.currentModelPatchTarget()
        let settingsRevision = self.settingsPatchRevisionsByTarget[target, default: 0]
        // Show the last list this server sent at once; the answer below replaces it if it changed.
        let cacheKey = self.modelCatalogCacheKey
        self.loadModelFavoritesIfNeeded()
        if self.modelChoices.isEmpty, let cacheKey, let cached = ChatModelCatalogCache.load(cacheKey) {
            self.modelChoices = cached
            if self.inFlightSettingsPatchCountsByTarget[target] == nil {
                self.syncSelectedModel()
            }
            self.syncThinkingLevelOptions()
        }
        do {
            let catalog = try await transport.loadModelCatalog(
                sessionKey: session.key,
                agentID: session.deliveryAgentID)
            guard self.isCurrentSession(session), requestID == self.nextModelCatalogRequestID else {
                return
            }
            if self.modelChoices != catalog.choices {
                self.modelChoices = catalog.choices
            }
            if let cacheKey { ChatModelCatalogCache.store(catalog.choices, key: cacheKey) }
            self.modelSelectionPolicy = catalog.modelSelectionPolicy
            self.modelCatalogInvalidated = false
            self.hasReceivedModelCatalog = true
            self.modelAvailabilityIsSessionScoped = catalog.availabilityIsSessionScoped
            self.modelCatalogIssue = catalog.availabilityIsSessionScoped ? nil : .unsupportedGateway
            if target == self.currentModelPatchTarget(),
               settingsRevision == self.settingsPatchRevisionsByTarget[target, default: 0],
               self.inFlightSettingsPatchCountsByTarget[target] == nil
            {
                self.syncSelectedModel()
            }
            syncThinkingLevelOptions()
        } catch {
            guard self.isCurrentSession(session), requestID == self.nextModelCatalogRequestID else { return }
            #if os(iOS)
            // With a list on screen a failed refresh says nothing; with none, the model sheet says so with
            // its own Try again row, and tries again when it opens.
            guard self.modelChoices.isEmpty else { return }
            #endif
            self.modelCatalogIssue = .loadFailed
            self.syncThinkingLevelOptions()
        }
    }

    /// Loads the model list again from the model sheet: the failure clears first, so the sheet shows its
    /// loading state until the answer replaces it.
    func retryModelCatalog() async {
        self.modelCatalogIssue = nil
        await self.fetchModels()
    }

    public static let verboseLevelOptions = ["off", "on", "full"]

    public func modelSignInContext() async -> OpenClawChatModelSignInContext? {
        let session = self.currentSessionSnapshot()
        let agentID = session.deliveryAgentID ?? OpenClawChatSessionKey.agentID(from: session.key) ?? self.activeAgentId
        guard let context = await self.transport.acquireModelSignInContext(agentID: agentID) else {
            // The phone's accounts page says so in place.
            #if os(macOS)
            guard self.isCurrentSession(session) else { return nil }
            self.errorText = String(
                localized: "Model sign-in needs a newer version of OpenClaw. Update it or use /login.")
            #endif
            return nil
        }
        guard self.isCurrentSession(session) else { return nil }
        return self.modelSignInContext(context, in: session)
    }

    private func modelSignInContext(
        _ context: OpenClawChatModelSignInContext,
        in session: SessionSnapshot) -> OpenClawChatModelSignInContext
    {
        var bound = context
        bound.isCurrent = { [weak self] in
            guard let self, self.isCurrentSession(session) else { return false }
            let current = await context.isCurrent()
            return current && self.isCurrentSession(session)
        }
        bound.reconnect = { [weak self] in
            let next = await context.reconnect()
            guard let self, self.isCurrentSession(session) else { return .replaced }
            guard case let .ready(context) = next else { return next }
            return .ready(self.modelSignInContext(context, in: session))
        }
        return bound
    }

    public func refreshModelSignIn() async {
        await self.fetchModels()
    }

    public var modelPickerSections: ChatModelPickerSections {
        let defaults = self.modelPickerDefault
        let defaultProvider = ChatModelPickerStore.resolvedDefaultProvider(
            provider: defaults.provider,
            model: defaults.model)
        return ChatModelPickerStore.sections(
            choices: self.modelChoices,
            favorites: self.modelPickerFavorites,
            recents: self.modelPickerRecents,
            defaultProvider: defaultProvider)
    }

    /// The models of the chats in the chat list, most recently active first, merged with this device's picks.
    public var modelPickerRecentIDs: [String] {
        let sessions = self.modelChoices.isEmpty ? [] : self.sessions
        let choicesByID = sessions.count > 1 ? ChatModelPickerStore.choicesByID(self.modelChoices) : nil
        return ChatModelPickerStore.recentModelIDs(
            chats: sessions.compactMap { session in
                guard session.archived != true else { return nil }
                let choice = self.sessionModelChoice(for: session, choicesByID: choicesByID)
                return (choice?.selectionID, session.lastActivityAt ?? session.updatedAt ?? 0)
            },
            picks: self.modelPickerRecents)
    }

    /// The phone picker's catalog: every provider with all of its models, and the current model on the root.
    /// `recentOrder` holds Recent still while the sheet is open.
    public func modelPickerCatalog(recentOrder: [String]? = nil) -> ChatModelPickerCatalog {
        let defaults = self.modelPickerDefault
        return ChatModelPickerStore.catalog(
            choices: self.modelChoices,
            favorites: self.modelPickerFavorites,
            recents: recentOrder ?? self.modelPickerRecentIDs,
            current: self.selectedModelChoice(for: self.currentSessionEntry())?.selectionID,
            defaultProvider: ChatModelPickerStore.resolvedDefaultProvider(
                provider: defaults.provider,
                model: defaults.model))
    }

    /// The model the session runs on right now, however it got there, so the picker can mark it.
    public func isCurrentPickerModel(_ model: OpenClawChatModelChoice) -> Bool {
        self.selectedModelChoice(for: self.currentSessionEntry())?.selectionID == model.selectionID
    }

    /// On the Mac picking a model waits while settings save. A running reply does not lock it: the new model answers
    /// from the next message, as in the Control UI.
    var composerModelChoicesLocked: Bool {
        #if os(iOS)
        // A pick saves in the background: nothing waits for the previous save.
        return !self.composerModelMutationAvailable || !self.showsModelPicker || self.modelCatalogInvalidated
        #else
        return !self.composerModelMutationAvailable || self.isUpdatingSessionSettings
        #endif
    }

    public var modelSelectionTargetDescription: String? {
        switch self.sessionDefaults?.modelSelectionTarget {
        case "agent": String(localized: "Changes this agent's default")
        case "global": String(localized: "Changes the global default")
        default: nil
        }
    }

    public func isModelUnavailable(_ model: OpenClawChatModelChoice) -> Bool {
        self.modelAvailabilityIsSessionScoped && model.available == false
    }

    var modelPickerDefault: (model: String?, provider: String?) {
        guard !self.modelCatalogInvalidated else { return (nil, nil) }
        if let policy = self.modelSelectionPolicy, policy.restricted {
            return (policy.defaultModel, nil)
        }
        return (self.sessionDefaults?.model, self.sessionDefaults?.modelProvider)
    }

    public var canSelectDefaultModel: Bool {
        !self.modelCatalogInvalidated &&
            (self.modelSelectionPolicy?.restricted != true || self.modelSelectionPolicy?.defaultModel != nil)
    }

    public func canSelectModel(_ selectionID: String) -> Bool {
        guard !self.modelCatalogInvalidated else { return false }
        if selectionID == Self.defaultModelSelectionID { return self.canSelectDefaultModel }
        guard let model = self.modelChoices.first(where: { $0.selectionID == selectionID }) else {
            return self.modelSelectionPolicy?.restricted != true
        }
        return model.manualSelectionAllowed != false && !self.isModelUnavailable(model)
    }

    public func modelUnavailableDescription(_ model: OpenClawChatModelChoice) -> String? {
        guard self.isModelUnavailable(model) else { return nil }
        return model.availabilityReason?.pickerDescription ?? String(localized: "Unavailable")
    }

    public var selectedModelUnavailableReason: OpenClawChatModelUnavailableReason? {
        #if os(iOS)
        if self.isWaitingForComposerModelName { return nil }
        #endif
        guard self.modelAvailabilityIsSessionScoped,
              let selectedKey = self.selectedModelAvailabilityKey()
        else { return nil }
        let matches = self.modelChoices.filter {
            Self.modelAvailabilityKey(modelID: $0.modelID, provider: $0.provider) == selectedKey
        }
        guard !matches.isEmpty,
              matches.allSatisfy({ $0.available == false && $0.availabilityReason != nil })
        else { return nil }
        let reasons = matches.compactMap(\.availabilityReason)
        if reasons.contains(.cooldown) {
            return .cooldown
        }
        if let unknown = reasons.first(where: {
            if case .unknown = $0 { return true }
            return false
        }) {
            return unknown
        }
        return reasons.contains(.authFailed) ? .authFailed : .missingAuth
    }

    /// No model in the catalog can send until someone signs in to a provider: nothing is connected yet, rather
    /// than one model missing its sign-in. A failed sign-in means an account exists, so it doesn't count.
    public var hasNoConnectedModel: Bool {
        !self.modelChoices.isEmpty && self.modelChoices.allSatisfy {
            $0.available == false && $0.availabilityReason == .missingAuth
        }
    }

    public var composerModelAvailabilityMessage: String? {
        guard self.healthOK,
              !self.currentDraftUsesDurableQueue,
              let reason = self.selectedModelUnavailableReason,
              reason.blocksSend
        else { return nil }
        switch reason {
        #if os(iOS)
        // The phone says this in the status strip, as one phrase with Sign in beside it.
        case .missingAuth:
            return self.hasNoConnectedModel
                ? String(localized: "No model connected")
                : String(localized: "This model needs a sign-in")
        case .authFailed:
            return String(localized: "Sign-in failed for this model")
        #else
        case .missingAuth:
            return String(localized: "No provider credential is configured for this model. Set it up in Model Setup.")
        case .authFailed:
            return String(localized: "Authentication failed. Review the provider credential or sign-in, then retry.")
        #endif
        case .cooldown, .unknown:
            return nil
        }
    }

    private var currentDraftUsesDurableQueue: Bool {
        self.outbox != nil && (!self.attachments.isEmpty || self.hasPendingOutboxCommandsForCurrentSession)
    }

    private func selectedModelAvailabilityKey() -> String? {
        if self.modelSelectionID != Self.defaultModelSelectionID {
            return Self.modelAvailabilityKey(modelID: self.canonicalModelSelectionID, provider: nil)
        }
        if self.modelSelectionPolicy?.restricted == true {
            let defaults = self.modelPickerDefault
            return self.resolvedModelAvailabilityKey(modelID: defaults.model, provider: defaults.provider)
        }
        let session = self.currentSessionEntry()
        if let model = session?.model {
            return self.resolvedModelAvailabilityKey(modelID: model, provider: session?.modelProvider)
        }
        return self.resolvedModelAvailabilityKey(
            modelID: self.sessionDefaults?.model,
            provider: self.sessionDefaults?.modelProvider)
    }

    private func resolvedModelAvailabilityKey(modelID: String?, provider: String?) -> String? {
        guard let direct = Self.modelAvailabilityKey(modelID: modelID, provider: provider) else { return nil }
        if direct.contains("/") {
            return direct
        }
        let matches = Set(self.modelChoices.compactMap { choice -> String? in
            guard choice.modelID.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() == direct else {
                return nil
            }
            return Self.modelAvailabilityKey(modelID: choice.modelID, provider: choice.provider)
        })
        return matches.count == 1 ? matches.first : direct
    }

    private static func modelAvailabilityKey(modelID: String?, provider: String?) -> String? {
        guard let modelID = modelID?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(),
              !modelID.isEmpty
        else { return nil }
        if let separator = modelID.firstIndex(of: "/"), separator != modelID.startIndex {
            return modelID
        }
        guard let provider = provider?.trimmingCharacters(in: .whitespacesAndNewlines),
              !provider.isEmpty
        else { return modelID }
        return "\(provider.lowercased())/\(modelID)"
    }

    public func isDefaultModel(_ model: OpenClawChatModelChoice) -> Bool {
        let defaults = self.modelPickerDefault
        return ChatModelPickerStore.isDefaultModel(
            model,
            defaultProvider: defaults.provider,
            defaultModel: defaults.model)
    }

    public var isSelectedModelPinned: Bool {
        self.modelSelectionID != Self.defaultModelSelectionID &&
            self.modelPickerFavorites.contains(self.modelSelectionID)
    }

    public func toggleSelectedModelPinned() {
        guard self.modelSelectionID != Self.defaultModelSelectionID else { return }
        self.toggleModelPinned(self.modelSelectionID)
    }

    public var thinkingSelectionID: String {
        self.thinkingOverrideIsInherited ? Self.inheritedThinkingSelectionID : self.thinkingLevel
    }

    public var thinkingOverrideIsInherited: Bool {
        if self.hasAppliedLiveSessions {
            return self.currentSessionEntry()?.thinkingLevel == nil
        }
        return !self.prefersExplicitThinkingLevel
    }

    public var verboseLevel: String {
        if self.hasAppliedLiveSessions {
            return Self.normalizedVerboseLevel(self.currentSessionEntry()?.verboseLevel)
                ?? Self.inheritedThinkingSelectionID
        }
        return self.prefersExplicitVerboseLevel
            ? self.preferredVerboseLevel
            : Self.inheritedThinkingSelectionID
    }

    private var fastModeProfile: OpenClawChatFastModeProfile {
        let session = self.currentSessionEntry()
        return OpenClawChatFastModeProfile.resolve(session: session, model: self.selectedModelChoice(for: session))
    }

    public var fastModeSelectionID: String {
        let profile = self.fastModeProfile
        guard profile.override != nil else {
            return Self.inheritedThinkingSelectionID
        }
        return profile.isEnabled ? "on" : "off"
    }

    public var fastModeIsEnabled: Bool {
        self.fastModeProfile.isEnabled
    }

    /// Ultrafast is offered only when the selected model's account advertises the tier.
    public var selectedModelSupportsUltrafast: Bool {
        let model = self.selectedModelChoice(for: self.currentSessionEntry())
        return self.selectedModelSupportsFastMode && model?.available != false &&
            model?.serviceTiers?.contains("ultrafast") == true
    }

    public var composerSpeedOptions: [String] {
        guard self.selectedModelSupportsFastMode else { return ["off"] }
        return self.selectedModelSupportsUltrafast ? ["off", "on", "ultrafast"] : ["off", "on"]
    }

    var composerOffersSpeedChoices: Bool {
        self.composerSpeedOptions.count > 1
    }

    /// The speed the next reply runs at, inherited or chosen.
    public var composerSpeedSelection: String {
        let profile = self.fastModeProfile
        if profile.override == .ultrafast || (profile.override == nil && profile.effective == .ultrafast) {
            return self.selectedModelSupportsUltrafast ? "ultrafast" : "on"
        }
        return profile.isEnabled ? "on" : "off"
    }

    #if os(iOS)
    var isWaitingForComposerModelName: Bool {
        if self.isAwaitingModelCatalog { return true }
        guard self.isLoading || self.showsLatestRowsOnly else { return false }
        if self.showsSavedModelName { return false }
        let hasModelName = self.selectedModelChoice(for: self.activeSessionEntry()) != nil
        guard self.hasCurrentSessionMetadata || self.historyModelMetadataGeneration == self.sessionMetadataGeneration
        else {
            return !self.refreshingConfirmedModel || !hasModelName
        }
        return !self.hasReceivedModelCatalog && self.modelCatalogIssue == nil && !hasModelName
    }
    #endif

    /// The model ref the chip names: the pick, or the default it stands for.
    private var composerInlineResolvedModelID: String? {
        let selectionID = self.modelSelectionID
        let defaults = self.modelPickerDefault
        return if selectionID == Self.defaultModelSelectionID {
            self.normalizedModelSelectionID(defaults.model, provider: defaults.provider)
        } else {
            selectionID
        }
    }

    #if os(iOS)
    /// The provider and model id behind the chip's name, for the mark before it. Without a catalog row the
    /// ref itself still names its provider; a bare id names none.
    var composerInlineModelRef: (provider: String, modelID: String)? {
        guard let resolvedID = self.composerInlineResolvedModelID ?? self.currentSessionEntry()?.model?.trimmedNonEmpty
        else { return nil }
        if let choice = self.modelChoice(modelID: resolvedID, provider: nil) {
            return (choice.provider, choice.modelID)
        }
        guard let slash = resolvedID.firstIndex(of: "/") else { return nil }
        return (String(resolvedID[..<slash]), String(resolvedID[resolvedID.index(after: slash)...]))
    }
    #endif

    public var composerInlineModelLabel: String {
        let resolvedID = self.composerInlineResolvedModelID
        #if os(iOS)
        // Without the model list or the chat defaults, the chat's own model still names the chip.
        guard let resolvedID = resolvedID ?? self.currentSessionEntry()?.model?.trimmedNonEmpty else {
            return String(localized: "Model")
        }
        #else
        guard let resolvedID else { return "Default" }
        #endif
        guard let choice = self.modelChoice(modelID: resolvedID, provider: nil) else {
            #if os(iOS)
            let ref = self.composerInlineModelRef
            return ChatModelDisplayName.name(
                ref?.modelID ?? resolvedID, provider: ref?.provider, choices: self.modelChoices)
            #else
            return ChatModelDisplayName.bareID(resolvedID)
            #endif
        }
        return Self.shortModelLabel(
            name: choice.name, provider: choice.provider, modelID: choice.modelID, choices: self.modelChoices)
    }

    #if os(iOS)
    var composerInlineModelMarkAsset: String? {
        self.composerInlineModelRef.flatMap { ChatProviderMarks.assetName(for: $0.provider) }
    }

    /// The chip's visible name. Beside the maker's mark it drops the family word ("6.2 Astra"); VoiceOver
    /// keeps `composerInlineModelLabel`.
    public var composerInlineModelChipName: String {
        let label = self.composerInlineModelLabel
        guard let ref = self.composerInlineModelRef, ChatProviderMarks.iconName(for: ref.provider) != nil else {
            return label
        }
        return ChatModelCompactName.name(label, modelID: ref.modelID, maker: ref.provider)
    }
    #endif

    nonisolated static func shortModelLabel(
        name: String,
        provider: String,
        modelID: String,
        choices: [OpenClawChatModelChoice]) -> String
    {
        guard let trimmed = ChatModelDisplayName.catalogName(name, id: modelID, provider: provider) else {
            #if os(iOS)
            return ChatModelDisplayName.name(modelID, provider: provider, choices: choices)
            #else
            return ChatModelDisplayName.bareID(modelID)
            #endif
        }
        let providerLabel = provider
            .split(whereSeparator: { $0 == "-" || $0 == "_" })
            .map { $0.prefix(1).uppercased() + $0.dropFirst() }
            .joined(separator: " ")
        guard !providerLabel.isEmpty else { return trimmed }
        let lowered = trimmed.lowercased()
        if lowered.hasPrefix(providerLabel.lowercased() + " ") {
            return String(trimmed.dropFirst(providerLabel.count + 1))
        }
        let suffix = " (\(providerLabel.lowercased()))"
        if lowered.hasSuffix(suffix) {
            return String(trimmed.dropLast(suffix.count))
        }
        return trimmed
    }

    public var canonicalModelSelectionID: String {
        let selectionID = self.modelSelectionID
        if selectionID == Self.defaultModelSelectionID {
            return Self.defaultModelSelectionID
        }
        return self.normalizedModelSelectionID(selectionID) ?? selectionID
    }

    public var composerInlineEffortLabel: String {
        let effort = self.thinkingOverrideIsInherited
            ? String(
                format: String(localized: "Inherited %@"),
                self.thinkingLevel)
            : self.thinkingLevel
        return self.fastModeIsEnabled
            ? String(
                format: String(localized: "%@, Fast"),
                effort)
            : effort
    }

    #if !os(iOS) && !os(macOS)
    public var composerInlineEffortAngle: Double {
        guard self.thinkingLevel != "off",
              let index = self.thinkingLevelOptions.firstIndex(where: { $0.id == self.thinkingLevel })
        else { return -120 }
        guard self.thinkingLevelOptions.count > 1 else { return 120 }
        let fraction = Double(index) / Double(self.thinkingLevelOptions.count - 1)
        return -120 + fraction * 240
    }
    #endif

    public var selectedModelSupportsFastMode: Bool {
        self.fastModeProfile.supportsFastMode
    }

    public var showsFastModeControls: Bool {
        self.fastModeProfile.showsControls
    }

    public var isUpdatingSessionSettings: Bool {
        self.inFlightSettingsPatchCountsByTarget[self.currentModelPatchTarget()] != nil
    }

    static func normalizedVerboseLevel(_ level: String?) -> String? {
        let normalized = level?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        return Self.verboseLevelOptions.contains(normalized ?? "") ? normalized : nil
    }

    func performSelectVerboseLevel(_ level: String) {
        let clearsOverride = level == Self.inheritedThinkingSelectionID
        let next = clearsOverride ? nil : Self.normalizedVerboseLevel(level)
        guard clearsOverride || next != nil else { return }
        let target = self.currentModelPatchTarget()
        let sessionKey = self.sessionKey
        let baselineSessionLevel = self.currentSessionEntry()?.verboseLevel
        guard clearsOverride ? baselineSessionLevel != nil : Self.normalizedVerboseLevel(baselineSessionLevel) != next
        else { return }

        self.errorText = nil
        if self.acceptedVerboseLevelsByTarget[target] == nil {
            self.acceptedVerboseLevelsByTarget[target] = baselineSessionLevel.map(VerboseLevelState.value)
                ?? VerboseLevelState.none
        }

        self.updateCurrentSessionVerboseLevel(next, sessionKey: sessionKey)
        self.nextVerboseSelectionRequestID &+= 1
        let verboseRequestID = self.nextVerboseSelectionRequestID
        let requestedPreference = PreferenceState(
            level: next ?? self.preferredVerboseLevel,
            isExplicit: !clearsOverride)
        self.verbosePreferenceRequests[verboseRequestID] = .pending(requestedPreference)
        self.reconcileVerbosePreferenceRequests()
        let requestID = self.reserveSessionSettingsRequest(for: target)
        self.enqueueSessionSettingsPatch(requestID: requestID, target: target) { [weak self] routeLease in
            guard let self else { return }
            do {
                guard let routeLease else { throw OpenClawChatTransportSendError.notDispatched }
                let result = try await routeLease.patchSessionSettings(
                    target.canonicalSessionKey,
                    target.agentID,
                    OpenClawChatSessionSettingsPatch(verboseLevel: .some(next)))
                let accepted = clearsOverride ? nil : (Self.normalizedVerboseLevel(result?.verboseLevel) ?? next)
                self.acceptedVerboseLevelsByTarget[target] = accepted.map(VerboseLevelState.value)
                    ?? VerboseLevelState.none
                self.recordModelControlPatchSuccess(
                    result: result,
                    requestID: requestID,
                    target: target,
                    verboseLevelOverride: .some(accepted))
                self.verbosePreferenceRequests[verboseRequestID] = .succeeded(PreferenceState(
                    level: accepted ?? requestedPreference.level,
                    isExplicit: !clearsOverride))
                self.reconcileVerbosePreferenceRequests()
                if let state = self.modelControlState(for: target, originalSessionKey: sessionKey) {
                    self.updateCurrentSessionVerboseLevel(
                        accepted,
                        sessionKey: state.key,
                        exactMatchOnly: state.exactMatchOnly)
                }
            } catch {
                self.verbosePreferenceRequests[verboseRequestID] = .failed
                self.reconcileVerbosePreferenceRequests()
                if let state = self.modelControlState(for: target, originalSessionKey: sessionKey) {
                    self.updateCurrentSessionVerboseLevel(
                        self.acceptedVerboseLevelsByTarget[target]?.level,
                        sessionKey: state.key,
                        exactMatchOnly: state.exactMatchOnly)
                    if !state.exactMatchOnly {
                        self.reportFailure(
                            String(localized: "Couldn’t change the detail level."),
                            error,
                            while: "select verbose level")
                    }
                }
            }
        }
    }

    private func reconcileVerbosePreferenceRequests() {
        let resolved = self.verbosePreferenceRequests.keys.sorted(by: >)
            .compactMap { self.verbosePreferenceRequests[$0]?.state }
            .first ?? self.confirmedVerbosePreference
        if resolved.level != self.preferredVerboseLevel {
            self.preferredVerboseLevel = resolved.level
            self.onVerboseLevelChanged?(resolved.level)
        }
        self.prefersExplicitVerboseLevel = resolved.isExplicit
        if resolved != self.emittedVerbosePreference {
            self.emittedVerbosePreference = resolved
            self.onVerbosePreferenceChanged?(resolved.isExplicit ? resolved.level : nil)
        }
        guard !self.verbosePreferenceRequests.values.contains(where: {
            if case .pending = $0 { return true }
            return false
        }) else { return }
        self.confirmedVerbosePreference = resolved
        self.verbosePreferenceRequests.removeAll()
    }

    func performSelectFastMode(_ selectionID: String) {
        let next: OpenClawChatFastMode?
        switch selectionID {
        case Self.inheritedThinkingSelectionID: next = nil
        case "on": next = .on
        case "off": next = .off
        case "ultrafast": next = .ultrafast
        default: return
        }
        guard next == nil || self.selectedModelSupportsFastMode else { return }
        guard next != .ultrafast || self.selectedModelSupportsUltrafast else { return }
        let target = self.currentModelPatchTarget()
        let sessionKey = self.sessionKey
        let baselineFastMode = self.currentSessionEntry()?.fastMode
        let baselineEffectiveFastMode = self.currentSessionEntry()?.effectiveFastMode
        guard baselineFastMode != next else { return }

        self.errorText = nil
        if self.acceptedFastModesByTarget[target] == nil {
            self.acceptedFastModesByTarget[target] = FastModeState(
                override: baselineFastMode,
                effective: baselineEffectiveFastMode)
        }

        self.updateCurrentSessionFastMode(
            next,
            effective: next ?? baselineEffectiveFastMode,
            sessionKey: sessionKey)
        let requestID = self.reserveSessionSettingsRequest(for: target)
        self.optimisticSettingsLanes[target, default: .init()].latestFastModeRequestID = requestID
        self.enqueueSessionSettingsPatch(
            requestID: requestID,
            target: target,
            mayFinishAfterSend: true)
        { [weak self] routeLease in
            guard let self else { return }
            // Latest wins: a speed that a newer pick replaced before its turn is never sent.
            guard requestID == self.optimisticSettingsLanes[target]?.latestFastModeRequestID else { return }
            do {
                guard let routeLease else { throw OpenClawChatTransportSendError.notDispatched }
                let result = try await Self.retryingOnce {
                    try await routeLease.patchSessionSettings(
                        target.canonicalSessionKey,
                        target.agentID,
                        OpenClawChatSessionSettingsPatch(fastMode: .some(next)))
                }
                let acceptedOverride = next == nil ? nil : (result?.fastMode ?? next)
                let acceptedEffective = result?.effectiveFastMode
                    ?? result?.fastMode
                    ?? acceptedOverride
                    ?? baselineEffectiveFastMode
                self.acceptedFastModesByTarget[target] = FastModeState(
                    override: acceptedOverride,
                    effective: acceptedEffective)
                self.recordModelControlPatchSuccess(
                    result: result,
                    requestID: requestID,
                    target: target,
                    fastModeOverride: .some(acceptedOverride),
                    effectiveFastMode: acceptedEffective)
                // A newer pick made while this one was saving keeps the screen.
                if requestID == self.optimisticSettingsLanes[target]?.latestFastModeRequestID,
                   let state = self.modelControlState(for: target, originalSessionKey: sessionKey)
                {
                    self.updateCurrentSessionFastMode(
                        acceptedOverride,
                        effective: acceptedEffective,
                        sessionKey: state.key,
                        exactMatchOnly: state.exactMatchOnly)
                }
            } catch {
                if requestID == self.optimisticSettingsLanes[target]?.latestFastModeRequestID,
                   let state = self.modelControlState(for: target, originalSessionKey: sessionKey)
                {
                    let accepted = self.acceptedFastModesByTarget[target]
                    self.updateCurrentSessionFastMode(
                        accepted?.override,
                        effective: accepted?.effective,
                        sessionKey: state.key,
                        exactMatchOnly: state.exactMatchOnly)
                    guard !state.exactMatchOnly else { return }
                    #if os(iOS)
                    self.reportSettingsChangeFailure(String(localized: "Couldn’t change effort")) { [weak self] in
                        self?.selectFastMode(selectionID)
                    }
                    #else
                    self.reportFailure(
                        String(localized: "Couldn’t change Fast mode."),
                        error,
                        while: "select fast mode")
                    #endif
                }
            }
        }
    }

    func applyModelControlPatchResult(
        _ result: OpenClawChatModelPatchResult,
        sessionKey: String,
        fastOverrideCleared: Bool = false,
        verboseOverrideCleared: Bool = false)
    {
        let session = self.currentSessionEntry()
        if fastOverrideCleared || result.fastMode != nil || result.effectiveFastMode != nil {
            self.updateCurrentSessionFastMode(
                fastOverrideCleared ? nil : result.fastMode ?? session?.fastMode,
                effective: result.effectiveFastMode ?? result.fastMode ?? session?.effectiveFastMode,
                sessionKey: sessionKey)
        }
        if verboseOverrideCleared {
            self.updateCurrentSessionVerboseLevel(nil, sessionKey: sessionKey)
        } else if let verboseLevel = Self.normalizedVerboseLevel(result.verboseLevel) {
            self.updateCurrentSessionVerboseLevel(verboseLevel, sessionKey: sessionKey)
        }
    }

    private func recordModelControlPatchSuccess(
        result: OpenClawChatModelPatchResult?,
        requestID: UInt64,
        target: ModelPatchTarget,
        fastModeOverride: OpenClawChatFastMode?? = nil,
        effectiveFastMode: OpenClawChatFastMode? = nil,
        verboseLevelOverride: String?? = nil)
    {
        let previous = self.lastSuccessfulSettingsPatchResultsByTarget[target]
        let recordedFastMode: OpenClawChatFastMode? = if let fastModeOverride {
            fastModeOverride
        } else {
            result?.fastMode ?? previous?.fastMode
        }
        let recordedVerboseLevel: String? = if let verboseLevelOverride {
            verboseLevelOverride
        } else {
            result?.verboseLevel ?? previous?.verboseLevel
        }
        if let fastModeOverride {
            self.lastSuccessfulFastOverrideClearedByTarget[target] = fastModeOverride == nil
        }
        if let verboseLevelOverride {
            self.lastSuccessfulVerboseOverrideClearedByTarget[target] = verboseLevelOverride == nil
        }
        self.lastSuccessfulSettingsPatchRequestIDsByTarget[target] = requestID
        self.lastSuccessfulSettingsPatchResultsByTarget[target] = OpenClawChatModelPatchResult(
            key: result?.key ?? previous?.key ?? target.canonicalSessionKey,
            modelProvider: result?.modelProvider ?? previous?.modelProvider,
            model: result?.model ?? previous?.model,
            thinkingLevel: result?.thinkingLevel ?? previous?.thinkingLevel,
            thinkingLevels: result?.thinkingLevels ?? previous?.thinkingLevels,
            fastMode: recordedFastMode,
            effectiveFastMode: result?.effectiveFastMode ?? effectiveFastMode ?? previous?.effectiveFastMode,
            verboseLevel: recordedVerboseLevel)
    }

    func modelControlState(for target: ModelPatchTarget, originalSessionKey: String)
        -> (key: String, exactMatchOnly: Bool)?
    {
        if target == self.currentModelPatchTarget() {
            return (originalSessionKey, false)
        }
        guard let key = self.inactiveSettingsStateKey(for: target) else { return nil }
        return (key, true)
    }

    private func updateCurrentSessionVerboseLevel(
        _ level: String?,
        sessionKey: String,
        exactMatchOnly: Bool = false)
    {
        guard let index = self.sessionIndexForModelState(sessionKey: sessionKey, exactMatchOnly: exactMatchOnly)
        else { return }
        self.sessions[index].verboseLevel = level
    }

    private func updateCurrentSessionFastMode(
        _ mode: OpenClawChatFastMode?,
        effective: OpenClawChatFastMode?,
        sessionKey: String,
        exactMatchOnly: Bool = false)
    {
        guard let index = self.sessionIndexForModelState(sessionKey: sessionKey, exactMatchOnly: exactMatchOnly)
        else { return }
        self.sessions[index].fastMode = mode
        self.sessions[index].effectiveFastMode = effective
    }
}
