import Foundation
import OpenClawKit

extension OpenClawChatViewModel {
    #if !os(iOS) && !os(macOS)
    var hasActiveRunForComposerSettings: Bool {
        self.pendingRunCount > 0 || self.hasAdvertisedLiveRun ||
            self.hasActiveSessionRunWithoutChatSnapshot
    }
    #endif

    public func selectThinkingLevel(_ level: String) {
        guard self.composerEffortMutationAvailable else { return }
        self.performSelectThinkingLevel(level)
    }

    public func selectVerboseLevel(_ level: String) {
        guard self.composerVerboseMutationAvailable else { return }
        self.performSelectVerboseLevel(level)
    }

    public func selectFastMode(_ selectionID: String) {
        guard self.composerEffortMutationAvailable else { return }
        self.performSelectFastMode(selectionID)
    }

    var supportsComposerCapabilities: Bool {
        self.transport.supportsComposerCapabilities
    }

    private var isLocalComposerDraft: Bool {
        self.newChatDraft?.key == self.sessionKey
    }

    var composerCapabilityOwnerID: String {
        let target = self.currentModelPatchTarget()
        return self.composerCapabilityOwnerID(target: target, sessionID: self.composerCapabilitySessionID)
    }

    private func composerCapabilityOwnerID(target: ModelPatchTarget, sessionID: String?) -> String {
        [
            target.canonicalSessionKey,
            target.agentID ?? "",
            target.sessionRoutingContract ?? "",
            self.isLocalComposerDraft ? "" : sessionID ?? "",
        ].joined(separator: "\u{1f}")
    }

    private var composerCapabilitySessionID: String? {
        self.sessionId?.trimmedNonEmpty ?? self.currentSessionEntry()?.sessionId?.trimmedNonEmpty
    }

    private var composerCapabilityOwnerMatches: Bool {
        self.composerCapabilityState.ownerID == self.composerCapabilityOwnerID
    }

    var composerCapabilityCatalog: OpenClawChatComposerCapabilityCatalog {
        guard self.composerCapabilityState.phase != .loading else { return OpenClawChatComposerCapabilityCatalog() }
        return self.composerAddCatalog
    }

    /// The last read for this chat. Add can display it during a refresh, but it cannot authorize a change.
    var composerAddCatalog: OpenClawChatComposerCapabilityCatalog {
        self.composerCapabilityOwnerMatches
            ? self.composerCapabilityState.catalog
            : OpenClawChatComposerCapabilityCatalog()
    }

    var composerCapabilityControlsAvailable: Bool {
        !self.isAwaitingSessionOpen && self.composerCapabilityCatalog.sessionSettingsAvailable
    }

    var composerAccessRefreshing: Bool {
        self.composerCapabilityState.missedChanges && self.composerCapabilityOwnerMatches
    }

    private func composerMutationAllowed(_ granted: Bool) -> Bool {
        guard !self.isAwaitingSessionOpen else { return false }
        guard !self.isSubmittingDraft || self.newChatDraft?.key != self.sessionKey else { return false }
        return !self.supportsComposerCapabilities || granted
    }

    var composerModelMutationAvailable: Bool {
        !self.composerAccessRefreshing &&
            self.composerMutationAllowed(self.composerCapabilityCatalog.modelMutationAvailable)
    }

    private var composerEffortGranted: Bool {
        self.composerMutationAllowed(self.composerCapabilityCatalog.effortMutationAvailable)
    }

    var composerEffortMutationAvailable: Bool {
        !self.composerAccessRefreshing && self.composerEffortGranted
    }

    /// Why the phone's effort controls are locked: shown under them in the bar and read as the chip's hint.
    /// Nil while they can change, including the moment a change saves, so the bar does not grow and shrink
    /// on every pick. A running reply does not lock them: a change applies from the next message.
    var composerPhoneEffortLockReason: String? {
        if !self.composerEffortGranted {
            return String(localized: "You don’t have permission to change this.")
        }
        return nil
    }

    /// Whether the effort control has anything to offer: levels to choose, or speed options.
    var composerOffersEffortChoices: Bool {
        self.showsThinkingPicker || self.composerOffersSpeedChoices
    }

    public var composerVerboseMutationAvailable: Bool {
        !self.composerAccessRefreshing &&
            self.composerMutationAllowed(self.composerCapabilityCatalog.verboseMutationAvailable)
    }

    var composerCapabilitiesLoading: Bool {
        self.composerCapabilityOwnerMatches && self.composerCapabilityState.phase == .loading
    }

    /// A switch keeps its pending value until the patch and its catalog refresh finish.
    var composerCapabilitiesBusy: Bool {
        self.composerCapabilitiesBusy(ownerMatches: self.composerCapabilityOwnerMatches)
    }

    private func composerCapabilitiesBusy(ownerMatches: Bool) -> Bool {
        ownerMatches &&
            (self.composerCapabilityState.phase == .loading || self.composerCapabilityState.missedChanges ||
                self.composerCapabilityState.isMutating)
    }

    var composerCapabilityMutationDisabled: Bool {
        self.composerCapabilityMutationDisabled(
            ownerMatches: self.composerCapabilityOwnerMatches, catalog: self.composerCapabilityState.catalog)
    }

    private func composerCapabilityMutationDisabled(
        ownerMatches: Bool,
        catalog: OpenClawChatComposerCapabilityCatalog) -> Bool
    {
        !ownerMatches || !catalog.sessionSettingsAvailable ||
            self.composerCapabilityState.phase != .loaded || self.composerCapabilityState.missedChanges ||
            self.composerCapabilityState.isMutating || self.isUpdatingSessionSettings
    }

    var composerCapabilityNotice: String? {
        self.composerCapabilityOwnerMatches ? self.composerCapabilityState.notice : nil
    }

    var composerCapabilityErrorMessage: String? {
        self.composerCapabilityOwnerMatches ? self.composerCapabilityState.errorMessage : nil
    }

    func composerSessionSettingsExpectation() -> OpenClawChatSessionSettingsExpectation? {
        guard self.composerCapabilityOwnerMatches,
              self.composerCapabilityCatalog.sessionSettingsCASAvailable,
              let entry = self.currentSessionEntry()
        else { return nil }
        return OpenClawChatSessionSettingsExpectation(
            permissionMode: entry.permissionMode,
            toolOverrides: entry.toolOverrides)
    }

    func durableSessionSettingsExpectation() -> OpenClawChatSessionSettingsExpectation {
        let entry = self.currentSessionEntry()
        return OpenClawChatSessionSettingsExpectation(
            permissionMode: entry?.permissionMode,
            toolOverrides: entry?.toolOverrides)
    }

    func waitForCapabilitySettingsBarrier(
        in sessionKey: String,
        canonicalSessionKey: String? = nil,
        agentID: String? = nil,
        sessionRoutingContract: String? = nil,
        preferenceWaitLimit: Duration? = nil) async -> String?
    {
        let target = self.sessionSettingsPatchTarget(
            in: sessionKey,
            canonicalSessionKey: canonicalSessionKey,
            agentID: agentID,
            sessionRoutingContract: sessionRoutingContract)
        let hadPendingMutation = (self.inFlightSettingsPatchCountsByTarget[target] ?? 0) > 0
        let failureRevision = self.capabilityPatchFailureRevisionsByTarget[target, default: 0]
        await self.waitForPendingSessionSettings(for: target, atMost: preferenceWaitLimit)
        guard hadPendingMutation,
              self.capabilityPatchFailureRevisionsByTarget[target, default: 0] != failureRevision
        else { return nil }
        return self.capabilityPatchFailureMessagesByTarget[target]
    }

    var composerPermissionMutationDisabledReason: String? {
        if !self.composerCapabilityOwnerMatches || self.composerCapabilitiesLoading {
            return String(localized: "Loading chat settings…")
        }
        if !self.composerCapabilityControlsAvailable {
            return String(localized: "Update OpenClaw to change chat settings.")
        }
        if !self.composerCapabilityCatalog.sessionSettingsCASAvailable {
            return String(localized: "Update the Gateway to change permissions.")
        }
        if self.composerCapabilityState.isMutating || self.isUpdatingSessionSettings {
            return String(localized: "Saving chat settings…")
        }
        if !self.composerCapabilityCatalog.permissionMutationAvailable {
            return String(localized: "You need write access to change permissions.")
        }
        return nil
    }

    var composerToolOverrideMutationDisabledReason: String? {
        self.composerToolOverrideMutationDisabledReason(
            ownerMatches: self.composerCapabilityOwnerMatches, catalog: self.composerCapabilityState.catalog)
    }

    private func composerToolOverrideMutationDisabledReason(
        ownerMatches: Bool,
        catalog: OpenClawChatComposerCapabilityCatalog) -> String?
    {
        if !ownerMatches || self.composerCapabilityState.phase == .loading {
            return String(localized: "Loading chat settings…")
        }
        if !catalog.sessionSettingsAvailable {
            return String(localized: "Update OpenClaw to change chat settings.")
        }
        if catalog.toolOverrideMutationRequiresGatewayUpgrade {
            return String(localized: "Update OpenClaw to change tools.")
        }
        if self.composerCapabilityState.isMutating || self.isUpdatingSessionSettings {
            return String(localized: "Saving chat settings…")
        }
        if !catalog.toolOverrideMutationAvailable {
            return String(localized: "You need admin access to change tools.")
        }
        return nil
    }

    var composerWebSearchMutationDisabledReason: String? {
        if self.composerCapabilitiesLoading {
            return String(localized: "Loading chat settings…")
        }
        if !self.composerCapabilityCatalog.webSearchAvailable {
            return self
                .composerCapabilityErrorMessage ?? String(localized: "Web search is unavailable on this Gateway.")
        }
        if !self.composerCapabilityCatalog.webSearchBaseEnabled {
            return String(localized: "Web search is off in the Gateway configuration.")
        }
        return self.composerToolOverrideMutationDisabledReason
    }

    func composerSkillDisabledReason(_ skill: OpenClawChatComposerSkill) -> String? {
        if !skill.baseEnabled {
            return String(localized: "Disabled in the Gateway configuration.")
        }
        if skill.missingDependencies {
            return String(localized: "Missing dependencies.")
        }
        if skill.blocked {
            return String(localized: "Blocked by policy.")
        }
        return self.composerToolOverrideMutationDisabledReason
    }

    func composerSkillStatusMessage(_ skill: OpenClawChatComposerSkill) -> String? {
        if let disabledReason = self.composerSkillDisabledReason(skill) {
            return disabledReason
        }
        if skill.agentFiltered, self.composerToolOverrides.skills[skill.key] == nil {
            return String(localized: "Off for this agent. Turn it on for this chat.")
        }
        return nil
    }

    var composerClearToolOverridesDisabled: Bool {
        self.composerCapabilityMutationDisabled ||
            !self.composerCapabilityCatalog.toolOverrideMutationAvailable ||
            self.composerToolOverrides.isEmpty
    }

    func dismissComposerCapabilityNotice() {
        self.composerCapabilityState.notice = nil
    }

    var composerPermissionMode: OpenClawChatPermissionMode? {
        self.currentSessionEntry()?.permissionMode
    }

    var composerToolOverrides: OpenClawChatSessionToolOverrides {
        self.composerCapabilitySwitches.overrides
    }

    var composerCapabilitySwitches: ChatComposerCapabilitySwitches {
        let entry = self.currentSessionEntry()
        return self.composerCapabilitySwitches(entry: entry, target: self.currentModelPatchTarget(entry: entry))
    }

    private func composerCapabilitySwitches(
        entry: OpenClawChatSessionEntry?,
        target: ModelPatchTarget) -> ChatComposerCapabilitySwitches
    {
        let confirmed = self.confirmedCapabilityToolOverridesByTarget[target]
        return ChatComposerCapabilitySwitches(
            overrides: confirmed?.overrides ?? entry?.toolOverrides ?? .init(),
            confirmed: confirmed)
    }

    func composerAddCapabilities(entry: OpenClawChatSessionEntry?) -> ChatComposerAddCapabilities {
        let target = self.currentModelPatchTarget(entry: entry)
        let ownerID = self.composerCapabilityOwnerID(
            target: target, sessionID: self.sessionId?.trimmedNonEmpty ?? entry?.sessionId?.trimmedNonEmpty)
        let ownerMatches = self.composerCapabilityState.ownerID == ownerID
        let catalog = ownerMatches ? self.composerCapabilityState.catalog : .init()
        let rows = ownerMatches ? self.composerCapabilityState.addRows : nil
        let switches = self.composerCapabilitySwitches(entry: entry, target: target)
        let showsReset = (rows?.settings ?? self.supportsComposerCapabilities) && switches.overrides.overrideCount > 0
        return ChatComposerAddCapabilities(
            catalog: catalog,
            switches: switches,
            ownerID: ownerID,
            rows: rows,
            busy: self.composerCapabilitiesBusy(ownerMatches: ownerMatches),
            loading: ownerMatches && self.composerCapabilityState.phase == .loading,
            showsReset: showsReset,
            resetDisabled: showsReset && (self.composerCapabilityMutationDisabled(
                ownerMatches: ownerMatches, catalog: catalog) || !catalog.toolOverrideMutationAvailable),
            resetHint: showsReset
                ? self.composerToolOverrideMutationDisabledReason(ownerMatches: ownerMatches, catalog: catalog) : nil)
    }

    var composerWebSearchEnabled: Bool {
        self.composerCapabilityCatalog.webSearchAvailable &&
            self.composerCapabilityCatalog.webSearchBaseEnabled && self.composerToolOverrides.webSearch != false
    }

    func composerSkillEnabled(_ skill: OpenClawChatComposerSkill) -> Bool {
        self.composerCapabilitySwitches.skillEnabled(skill)
    }

    func composerConnectorEnabled(_ connector: OpenClawChatComposerConnector) -> Bool {
        self.composerCapabilitySwitches.connectorEnabled(connector)
    }

    /// Add lists what this chat can use, so opening it reads again what an earlier chat loaded.
    func loadComposerCapabilitiesForAdd() async {
        if self.composerCapabilityState.reusesLastRead, self.composerCapabilityOwnerMatches,
           self.composerCapabilityState.phase == .loaded
        {
            self.composerCapabilityState.missedChanges = true
        }
        let force = !self.composerCapabilityOwnerMatches || self.composerCapabilityErrorMessage != nil
        // Closing the sheet cancels its task. The read must still finish, or it counts as failed.
        await Task { await self.loadComposerCapabilities(force: force) }.value
    }

    func loadComposerCapabilities(force: Bool = false) async {
        guard self.supportsComposerCapabilities, !self.isAwaitingSessionOpen else { return }
        let ownerID = self.composerCapabilityOwnerID
        if !force,
           self.composerCapabilityState.ownerID == ownerID,
           !self.composerCapabilityState.missedChanges,
           self.composerCapabilityState.phase == .loaded || self.composerCapabilityState.phase == .loading
        {
            return
        }
        if !force,
           let inFlight = self.composerCapabilityState.inFlightLoad,
           inFlight.ownerID == ownerID
        {
            return
        }
        self.composerCapabilityState.inFlightLoad?.task.cancel()
        self.composerCapabilityState.loadGeneration &+= 1
        let loadGeneration = self.composerCapabilityState.loadGeneration
        if !self.composerCapabilityOwnerMatches {
            self.composerCapabilityState.missedChanges = false
            self.composerCapabilityState.addRows = nil
            self.composerCapabilityState.catalog = OpenClawChatComposerCapabilityCatalog()
        }
        self.composerCapabilityState.ownerID = ownerID
        self.composerCapabilityState.notice = nil
        self.composerCapabilityState.errorMessage = nil
        let target = self.currentModelPatchTarget()
        let agentID = target.agentID ?? OpenClawChatSessionKey.agentID(from: target.canonicalSessionKey)
        if !force, !self.composerCapabilityState.missedChanges,
           let lastRead = self.composerCapabilityState.lastRead, lastRead.agentID == agentID
        {
            self.composerCapabilityState.reusesLastRead = true
            self.composerCapabilityState.catalog = lastRead.catalog
            self.composerCapabilityState.addRows = ChatComposerAddRows(lastRead.catalog)
            self.composerCapabilityState.phase = .loaded
            return
        }
        if !self.composerCapabilityState.missedChanges { self.composerCapabilityState.phase = .loading }
        self.composerCapabilityState.reusesLastRead = false
        self.composerCapabilityState.lastRead = nil
        let isLocalDraft = self.isLocalComposerDraft
        let task = Task { [weak self] in
            guard let self else { return }
            defer {
                if self.composerCapabilityState.inFlightLoad?.generation == loadGeneration {
                    self.composerCapabilityState.inFlightLoad = nil
                }
            }
            let catalog = await self.transport.loadComposerCapabilityCatalog(
                sessionKey: target.canonicalSessionKey,
                agentID: target.agentID,
                isLocalDraft: isLocalDraft)
            guard !Task.isCancelled,
                  self.composerCapabilityState.loadGeneration == loadGeneration,
                  self.composerCapabilityOwnerID == ownerID,
                  self.currentModelPatchTarget() == target
            else { return }
            self.composerCapabilityState.missedChanges = false
            self.composerCapabilityState.catalog = catalog
            self.composerCapabilityState.addRows = ChatComposerAddRows(catalog)
            self.composerCapabilityState.phase = catalog.permissionMutationAvailable ||
                catalog.skillsAvailable || catalog.connectorsAvailable || catalog.toolAccessAvailable
                ? .loaded
                : .failed
            if self.composerCapabilityState.phase == .failed {
                self.composerCapabilityState.errorMessage = String(localized: "Composer capabilities are unavailable.")
            } else {
                self.composerCapabilityState.errorMessage = catalog.loadFailureMessage
                if let agentID, !isLocalDraft, catalog.loadFailureMessage == nil {
                    self.composerCapabilityState.lastRead = (agentID, catalog)
                }
            }
        }
        self.composerCapabilityState.inFlightLoad = (loadGeneration, ownerID, task)
        await task.value
    }

    /// Health recovery retries a snapshot that never loaded on a healthy route: one loaded before the
    /// operator connected has no scopes, and its owner ID need not change on connect. A loaded snapshot
    /// stays; replacement sockets invalidate it through the reconnect events.
    func reloadUnsettledComposerCapabilities() {
        guard self.supportsComposerCapabilities,
              !self.composerCapabilityOwnerMatches || self.composerCapabilityState.phase != .loaded
        else { return }
        Task { [weak self] in
            // The recovery pass reloads capabilities after its transcript settles.
            guard let self, self.pendingTransportRecoveryID == nil else { return }
            await self.loadComposerCapabilities(force: self.composerCapabilityState.lastRead == nil)
        }
    }

    func invalidateComposerCapabilities(keepingCatalog: Bool = false, switchingChat: Bool = false) {
        self.composerCapabilityState.inFlightLoad?.task.cancel()
        self.composerCapabilityState.inFlightLoad = nil
        if !switchingChat { self.composerCapabilityState.lastRead = nil }
        self.capabilityPatchFailureRevisionsByTarget.removeAll()
        self.capabilityPatchFailureMessagesByTarget.removeAll()
        self.confirmedCapabilityToolOverridesByTarget.removeAll()
        self.composerCapabilityState.loadGeneration &+= 1
        self.composerCapabilityState.mutationGeneration &+= 1
        self.composerCapabilityState.isMutating = false
        self.composerCapabilityState.notice = nil
        self.composerCapabilityState.errorMessage = nil
        self.composerCapabilityState.missedChanges = keepingCatalog && self.composerCapabilityOwnerMatches &&
            self.composerCapabilityState.phase == .loaded
        guard !self.composerCapabilityState.missedChanges else { return }
        self.composerCapabilityState.ownerID = ""
        self.composerCapabilityState.phase = .idle
        self.composerCapabilityState.addRows = nil
        self.composerCapabilityState.catalog = OpenClawChatComposerCapabilityCatalog()
    }

    func selectComposerPermissionMode(_ mode: OpenClawChatPermissionMode?) {
        guard self.composerCapabilityControlsAvailable,
              self.composerCapabilityCatalog.permissionMutationAvailable
        else { return }
        guard mode != .full || self.composerCapabilityCatalog.canSelectFullPermission else { return }
        guard mode != self.composerPermissionMode else { return }
        self.performComposerCapabilityPatch(
            OpenClawChatSessionSettingsPatch(permissionMode: .some(mode)),
            notice: Self.permissionsNextRunNotice)
    }

    func toggleComposerWebSearch() {
        guard self.composerCapabilityControlsAvailable,
              self.composerCapabilityCatalog.webSearchAvailable,
              self.composerCapabilityCatalog.webSearchBaseEnabled,
              self.composerCapabilityCatalog.toolOverrideMutationAvailable
        else { return }
        var next = self.composerToolOverrides
        let desired = !self.composerWebSearchEnabled
        next.webSearch = desired == self.composerCapabilityCatalog.webSearchBaseEnabled ? nil : desired
        self.patchComposerToolOverrides(next)
    }

    func toggleComposerSkill(_ skill: OpenClawChatComposerSkill) {
        guard self.composerCapabilityControlsAvailable,
              self.composerCapabilityCatalog.toolOverrideMutationAvailable,
              skill.baseEnabled, !skill.missingDependencies,
              !skill.blocked
        else { return }
        var next = self.composerToolOverrides
        let desired = !self.composerSkillEnabled(skill)
        let baseEnabled = !skill.agentFiltered
        next.skills[skill.key] = desired == baseEnabled ? nil : desired
        self.patchComposerToolOverrides(next)
    }

    func toggleComposerConnector(_ connector: OpenClawChatComposerConnector) {
        guard self.composerCapabilityControlsAvailable,
              self.composerCapabilityCatalog.toolOverrideMutationAvailable
        else { return }
        var next = self.composerToolOverrides
        let desired = !self.composerConnectorEnabled(connector)
        next.mcpServers[connector.name] = desired == connector.baseEnabled ? nil : desired
        self.patchComposerToolOverrides(next)
    }

    func toggleComposerTool(server: String, tool: String) {
        guard self.composerCapabilityControlsAvailable,
              self.composerCapabilityCatalog.toolOverrideMutationAvailable
        else { return }
        var next = self.composerToolOverrides
        let connector = self.composerCapabilityCatalog.connectors.first { $0.name == server }
        let effectiveDenied = if let confirmed = self
            .confirmedCapabilityToolOverridesByTarget[self.currentModelPatchTarget()]
        {
            confirmed.overrides?.mcpToolsDeny[server] ?? []
        } else {
            connector?.tools.filter(\.sessionDenied).map(\.name) ?? []
        }
        var denied = Set(next.mcpToolsDeny[server] ?? effectiveDenied)
        if denied.contains(tool) {
            denied.remove(tool)
        } else {
            denied.insert(tool)
        }
        next.mcpToolsDeny[server] = denied.isEmpty ? nil : denied.sorted()
        self.patchComposerToolOverrides(next)
    }

    func clearComposerToolOverrides() {
        guard !self.composerClearToolOverridesDisabled else { return }
        self.performComposerCapabilityPatch(
            OpenClawChatSessionSettingsPatch(toolOverrides: .some(nil)),
            notice: Self.toolOverridesClearedNextRunNotice)
    }

    static var toolOverridesClearedNextRunNotice: String {
        String(localized: "Tool overrides will be cleared for the next reply.")
    }

    var composerPermissionAppliesNextReply: Bool {
        guard let session = self.activeSessionEntry(), session.hasActiveRun == true,
              let runtime = session.agentRuntime?.id else { return false }
        return runtime != "openclaw"
    }

    static var permissionsNextRunNotice: String {
        String(localized: "New permissions apply to the next reply.")
    }

    static var toolChangesNextRunNotice: String {
        String(localized: "Tool changes apply to the next reply.")
    }

    func patchComposerToolOverrides(_ overrides: OpenClawChatSessionToolOverrides) {
        let normalized = overrides.isEmpty ? nil : overrides
        self.performComposerCapabilityPatch(
            OpenClawChatSessionSettingsPatch(toolOverrides: .some(normalized)),
            notice: Self.toolChangesNextRunNotice)
    }

    private func performComposerCapabilityPatch(
        _ patch: OpenClawChatSessionSettingsPatch,
        notice: String?)
    {
        guard self.composerCapabilityOwnerMatches,
              self.composerCapabilityControlsAvailable,
              self.composerCapabilityState.phase == .loaded,
              !self.composerCapabilityState.missedChanges,
              !self.composerCapabilityState.isMutating
        else { return }
        if self.isNewChatDraft {
            guard !self.isSubmittingDraft else { return }
            _ = self.stageNewChatDraftSettings(patch)
            self.composerCapabilityState.notice = notice
            return
        }
        guard let expectedSessionID = self.composerCapabilitySessionID else {
            self.composerCapabilityState.errorMessage = String(
                localized: "Reload this chat before changing its tools.")
            return
        }
        let target = self.currentModelPatchTarget()
        let originalSessionKey = self.sessionKey
        let originalOutboxScope = self.outboxBranchScope(for: self.currentSessionSnapshot())
        let ownerID = self.composerCapabilityOwnerID
        let expectedToolOverrides: OpenClawChatSessionToolOverrides?? = patch.toolOverrides == nil
            ? nil
            : .some(self.currentSessionEntry()?.toolOverrides)
        let expectedPermissionMode: OpenClawChatPermissionMode?? = patch.permissionMode == nil
            ? nil
            : .some(self.currentSessionEntry()?.permissionMode)
        let scopedPatch = patch.withExpectedSessionID(
            expectedSessionID,
            expectedPermissionMode: expectedPermissionMode,
            expectedToolOverrides: expectedToolOverrides)
        self.composerCapabilityState.mutationGeneration &+= 1
        let mutationGeneration = self.composerCapabilityState.mutationGeneration
        self.composerCapabilityState.isMutating = true
        self.composerCapabilityState.errorMessage = nil
        self.composerCapabilityState.notice = nil
        let requestID = self.reserveSessionSettingsRequest(for: target)
        self.enqueueSessionSettingsPatch(requestID: requestID, target: target) { [weak self] routeLease in
            guard let self else { return }
            @MainActor
            func isCurrentMutation() -> Bool {
                self.composerCapabilityState.mutationGeneration == mutationGeneration &&
                    self.composerCapabilityOwnerID == ownerID &&
                    self.composerCapabilitySessionID == expectedSessionID &&
                    target == self.currentModelPatchTarget() &&
                    self.sessionKey == originalSessionKey
            }
            defer {
                if self.composerCapabilityState.mutationGeneration == mutationGeneration {
                    self.composerCapabilityState.isMutating = false
                }
            }
            do {
                guard let routeLease else {
                    throw OpenClawChatTransportSendError.notDispatched
                }
                guard isCurrentMutation() else { return }
                if let outbox = self.outbox, let originalOutboxScope {
                    let parked = await outbox.parkQueuedCommands(
                        in: originalOutboxScope,
                        lastError: OpenClawChatSQLiteTranscriptCache.outboxSettingsChangedError)
                    guard isCurrentMutation() else { return }
                    guard parked else {
                        throw NSError(
                            domain: "OpenClawChatOutbox",
                            code: 1,
                            userInfo: [
                                NSLocalizedDescriptionKey: String(
                                    localized: "Could not secure queued messages before changing session settings."),
                            ])
                    }
                }
                let result = try await routeLease.patchSessionSettings(
                    target.canonicalSessionKey,
                    target.agentID,
                    scopedPatch)
                guard isCurrentMutation() else { return }
                guard let index = self.sessionIndexForModelState(sessionKey: originalSessionKey) else { return }
                if let permissionMode = patch.permissionMode {
                    self.sessions[index].permissionMode = result?.permissionMode ?? permissionMode
                }
                if let toolOverrides = patch.toolOverrides {
                    let accepted = result?.toolOverrides ?? toolOverrides
                    self.sessions[index].toolOverrides = accepted
                    self.confirmedCapabilityToolOverridesByTarget[target] = accepted
                        .map(ToolOverridesState.value) ?? ToolOverridesState.none
                }
                if patch.toolOverrides != nil {
                    await self.loadComposerCapabilities(force: true)
                }
                guard isCurrentMutation() else { return }
                self.composerCapabilityState.notice = notice
            } catch {
                self.capabilityPatchFailureRevisionsByTarget[target, default: 0] &+= 1
                self.capabilityPatchFailureMessagesByTarget[target] = error.localizedDescription
                if let outbox = self.outbox, let scope = originalOutboxScope {
                    _ = await outbox.parkQueuedCommands(in: scope, lastError: error.localizedDescription)
                }
                guard isCurrentMutation() else { return }
                self.composerCapabilityState.errorMessage = error.localizedDescription
                self.postSettingChangeFailure(patch) {
                    self.reportFailure(
                        String(localized: "Couldn’t update this chat’s settings."),
                        error,
                        while: "update chat capabilities")
                }
            }
        }
    }
}
