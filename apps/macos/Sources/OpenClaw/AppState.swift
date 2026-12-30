import AppKit
import CoreLocation
import Foundation
import KeyboardShortcuts
import Observation
import OpenClawKit
import ServiceManagement
import SwiftUI

@MainActor
final class VoiceWakeGlobalSyncScheduler {
    private let delay: @Sendable () async throws -> Void
    private let deliver: @Sendable ([String]) async -> Void
    private var debounceTask: Task<Void, Never>?
    private var deliveryTail: Task<Void, Never>?
    private var generation: UInt64 = 0

    init(
        delay: @escaping @Sendable () async throws -> Void = {
            try await Task.sleep(for: .milliseconds(650))
        },
        deliver: @escaping @Sendable ([String]) async -> Void = { triggers in
            await GatewayConnection.shared.voiceWakeSetTriggers(triggers)
        })
    {
        self.delay = delay
        self.deliver = deliver
    }

    @discardableResult
    func schedule(_ triggers: [String]) -> Task<Void, Never> {
        self.generation &+= 1
        let generation = self.generation
        self.debounceTask?.cancel()
        let delay = self.delay
        let task = Task { [weak self] in
            do {
                try await delay()
            } catch {
                return
            }
            guard !Task.isCancelled, let self, self.generation == generation else { return }
            self.enqueueDelivery(triggers, generation: generation)
        }
        self.debounceTask = task
        return task
    }

    private func enqueueDelivery(_ triggers: [String], generation: UInt64) {
        let previousDelivery = self.deliveryTail
        let deliver = self.deliver
        self.deliveryTail = Task { [weak self, previousDelivery] in
            await previousDelivery?.value
            guard let self, self.generation == generation else { return }
            await deliver(triggers)
        }
    }
}

@MainActor
@Observable
final class AppState {
    private static let logger = Logger(subsystem: "ai.openclaw", category: "app-state")

    let isPreview: Bool
    @ObservationIgnored private let gatewayConfigSaver: ([String: Any], Bool) -> Bool
    @ObservationIgnored private let voiceEnvironment: AppVoiceRuntime.Environment
    @ObservationIgnored private(set) lazy var voiceRuntime = AppVoiceRuntime(
        state: self, environment: self.voiceEnvironment)
    @ObservationIgnored let bundleLocationAllowsPersistentIntegration: Bool
    @ObservationIgnored private var isHydratingLaunchAtLogin = false
    @ObservationIgnored private let launchAtLoginManager: LaunchAgentManager?
    @ObservationIgnored private var launchAtLoginTask: Task<Void, Error>?
    private(set) var launchAtLoginError: String?
    private var isInitializing = true
    private var isApplyingGatewayConfig = false
    /// In-process copy of `primaryGatewayDeferredFingerprintKey`; see `ConnectionModeResolver`.
    @ObservationIgnored private var primaryGatewayDeferredFingerprint: Data?
    private enum GatewayConfigSyncState: Equatable {
        case current
        case pending
        case failed
    }

    private var gatewayConfigSyncState = GatewayConfigSyncState.current
    @ObservationIgnored private var gatewayConfigSyncTask: Task<Void, Never>?
    @ObservationIgnored private(set) var gatewayRoutingGeneration: UInt64 = 0
    #if DEBUG
    @ObservationIgnored private var gatewayConfigSyncEnabledForTesting = false
    #endif
    private var configWatcher: ConfigFileWatcher?
    private var lastConfigFingerprint: Data?
    private var lastObservedGatewayConfig: [GatewayConfigField: Data] = [:]
    private var lastObservedGatewayFingerprint: Data?
    private var dirtyGatewayConfigFields: Set<GatewayConfigField> = []
    private var conflictedGatewayConfigFields: Set<GatewayConfigField> = []
    private var suppressVoiceWakeGlobalSync = false
    @ObservationIgnored private var voiceWakeEnableGeneration: UInt64 = 0
    @ObservationIgnored private var talkEnableGeneration: UInt64 = 0
    @ObservationIgnored private var talkTransitionTask: Task<Void, Never>?
    @ObservationIgnored private var locationModeGeneration: UInt64 = 0
    @ObservationIgnored private let voiceWakeGlobalSyncScheduler = VoiceWakeGlobalSyncScheduler()
    @ObservationIgnored private var activeComputerPresenceTask: Task<Void, Never>?
    @ObservationIgnored private var activeComputerPresenceUpdateGeneration: UInt64 = 0
    @ObservationIgnored private var computerControlHostReconciliationTask: Task<Void, Never>?
    @ObservationIgnored private var computerControlHostGeneration: UInt64 = 0

    var isPaused: Bool {
        didSet { self.persistPreference(self.isPaused, key: pauseDefaultsKey) }
    }

    var launchAtLogin: Bool {
        didSet {
            guard Self.shouldPersistLaunchAtLoginChange(
                isInitializing: self.isInitializing,
                isHydrating: self.isHydratingLaunchAtLogin,
                isEnabling: self.launchAtLogin,
                bundleLocationAllowsPersistentIntegration: self.bundleLocationAllowsPersistentIntegration)
            else { return }
            guard let manager = self.launchAtLoginManager else { return }
            let previous = oldValue
            self.launchAtLoginError = nil
            var failure: String?
            let operation = manager.set(
                enabled: self.launchAtLogin, bundlePath: Bundle.main.bundlePath)
            { [weak self] enabled, error in
                failure = error
                guard let self else { return }
                self.hydrateLaunchAtLogin(enabled ?? previous)
                self.launchAtLoginError = error
                NotificationCenter.default.post(name: .openclawDeviceSettingsChanged, object: nil)
            }
            self.launchAtLoginTask = Task { @MainActor in
                _ = await operation.value
                if let failure {
                    throw NSError(domain: "OpenClaw", code: 1, userInfo: [NSLocalizedDescriptionKey: failure])
                }
            }
        }
    }

    var onboardingSeen: Bool {
        didSet { self.persistPreference(self.onboardingSeen, key: onboardingSeenKey) }
    }

    var debugPaneEnabled: Bool {
        didSet {
            self.persistPreference(self.debugPaneEnabled, key: debugPaneEnabledKey)
            CanvasManager.shared.refreshDebugStatus()
        }
    }

    var swabbleEnabled: Bool {
        didSet {
            self.persistPreference(self.swabbleEnabled, key: swabbleEnabledKey)
            self.refreshVoiceWake()
        }
    }

    var swabbleTriggerWords: [String] {
        didSet {
            // Preserve the raw editing state; sanitization happens when we actually use the triggers.
            self.ifNotPreview {
                AppDefaults.standard.set(self.swabbleTriggerWords, forKey: swabbleTriggersKey)
                self.scheduleVoiceWakeGlobalSyncIfNeeded()
            }
            if self.swabbleEnabled { self.refreshVoiceWake() }
        }
    }

    var voiceWakeTriggerChime: VoiceWakeChime {
        didSet { self.ifNotPreview { self.storeChime(self.voiceWakeTriggerChime, key: voiceWakeTriggerChimeKey) } }
    }

    var voiceWakeSendChime: VoiceWakeChime {
        didSet { self.ifNotPreview { self.storeChime(self.voiceWakeSendChime, key: voiceWakeSendChimeKey) } }
    }

    var iconAnimationsEnabled: Bool {
        didSet { self.persistPreference(self.iconAnimationsEnabled, key: iconAnimationsEnabledKey) }
    }

    var showDockIcon: Bool {
        didSet {
            self.ifNotPreview {
                AppDefaults.standard.set(self.showDockIcon, forKey: showDockIconKey)
                DockIconManager.shared.updateDockVisibility()
            }
        }
    }

    var nativeExperienceEnabled: Bool {
        didSet {
            self.persistPreference(self.nativeExperienceEnabled, key: nativeExperienceEnabledKey)
        }
    }

    var voiceWakeMicID: String {
        didSet {
            self.persistPreference(self.voiceWakeMicID, key: voiceWakeMicKey)
            if self.swabbleEnabled, !self.talkEnabled { self.refreshVoiceWake() }
            if self.voiceRuntime.isActive, self.talkEnabled {
                Task { [runtime = self.voiceRuntime.talkRuntime] in await runtime.inputDeviceSelectionDidChange() }
            }
        }
    }

    var voiceWakeMicName: String {
        didSet { self.persistPreference(self.voiceWakeMicName, key: voiceWakeMicNameKey) }
    }

    var voiceWakeLocaleID: String {
        didSet {
            self.persistPreference(self.voiceWakeLocaleID, key: voiceWakeLocaleKey)
            if self.swabbleEnabled { self.refreshVoiceWake() }
        }
    }

    var voiceWakeAdditionalLocaleIDs: [String] {
        didSet { self.persistPreference(self.voiceWakeAdditionalLocaleIDs, key: voiceWakeAdditionalLocalesKey) }
    }

    var voicePushToTalkEnabled: Bool {
        didSet { self.persistPreference(self.voicePushToTalkEnabled, key: voicePushToTalkEnabledKey) }
    }

    var voiceWakeTriggersTalkMode: Bool {
        didSet {
            self.persistPreference(self.voiceWakeTriggersTalkMode, key: voiceWakeTriggersTalkModeKey)
            if self.swabbleEnabled { self.refreshVoiceWake() }
        }
    }

    var voiceWakeMeterActive = false

    var talkEnabled: Bool {
        didSet {
            self.persistPreference(self.talkEnabled, key: talkEnabledKey)
            self.applyTalkEnabled()
        }
    }

    var talkRealtimeRelayEnabled = isTalkRealtimeRelayEnabled() {
        didSet { self.persistTalkRealtimeRelayPreference(previousValue: oldValue) }
    }

    var talkStartChimeEnabled: Bool {
        didSet { self.persistPreference(self.talkStartChimeEnabled, key: TalkChimePlayer.startPreferenceKey) }
    }

    var talkEndChimeEnabled: Bool {
        didSet { self.persistPreference(self.talkEndChimeEnabled, key: TalkChimePlayer.endPreferenceKey) }
    }

    var talkReplyChimeEnabled: Bool {
        didSet { self.persistPreference(self.talkReplyChimeEnabled, key: TalkChimePlayer.replyPreferenceKey) }
    }

    var talkPhaseSoundsEnabled: Bool {
        didSet {
            self.persistPreference(self.talkPhaseSoundsEnabled, key: talkPhaseSoundsEnabledKey)
        }
    }

    var talkShiftToStopEnabled: Bool {
        didSet {
            self.persistPreference(self.talkShiftToStopEnabled, key: talkShiftToStopEnabledKey)
            if self.voiceRuntime.isActive {
                self.voiceRuntime.interruptMonitor.setEnabled(self.talkShiftToStopEnabled && self.talkEnabled)
            }
        }
    }

    /// Gateway-wide UI accent after the saved preference and operator seam color are resolved.
    var seamColorHex: String?

    /// Caller's per-profile accent (users.prefs.get). Kept separate from
    /// seamColorHex so Gateway config refreshes cannot clobber it.
    var profileAccent: GatewayUserPreferences.ProfileAccent = .inherited

    /// Accent the UI renders: the profile accent wins over the gateway-wide color.
    var effectiveAccentHex: String? {
        switch self.profileAccent {
        case .inherited: self.seamColorHex
        case .theme: nil
        case let .color(hex): hex
        }
    }

    var iconOverride: IconOverrideSelection {
        didSet { self.persistPreference(self.iconOverride.rawValue, key: iconOverrideKey) }
    }

    var isWorking: Bool = false
    var earBoostActive: Bool = false
    var blinkTick: Int = 0
    var sendCelebrationTick: Int = 0
    var heartbeatsEnabled: Bool {
        didSet {
            self.ifNotPreview {
                AppDefaults.standard.set(self.heartbeatsEnabled, forKey: heartbeatsEnabledKey)
                Task { _ = await GatewayConnection.shared.setHeartbeatsEnabled(self.heartbeatsEnabled) }
            }
        }
    }

    var connectionMode: ConnectionMode {
        didSet {
            self.persistPreference(self.connectionMode.rawValue, key: connectionModeKey)
            if oldValue != self.connectionMode {
                self.markGatewayConfigDirty([.mode])
                self.updatePrimaryGatewayDeferral()
            }
            syncGatewayConfigIfNeeded()
        }
    }

    private(set) var hostsLocalGatewayWithRemotePrimary: Bool
    private(set) var localGatewayHostingNotice: String?

    var remoteTransport: RemoteTransport {
        didSet {
            if oldValue != self.remoteTransport {
                let fields: Set<GatewayConfigField> = switch self.remoteTransport {
                case .direct:
                    [.remoteTransport, .remoteUrl]
                case .ssh:
                    [.remoteTransport, .remoteUrl, .remoteTarget, .remoteIdentity, .remoteHostKeyPolicy]
                }
                self.markGatewayConfigDirty(fields)
            }
            syncGatewayConfigIfNeeded()
        }
    }

    var canvasEnabled: Bool {
        didSet { self.persistPreference(self.canvasEnabled, key: canvasEnabledKey) }
    }

    var quickChatEnabled: Bool {
        didSet { self.persistPreference(self.quickChatEnabled, key: quickChatEnabledKey) }
    }

    var cookieSyncEnabled: Bool {
        didSet {
            self.persistPreference(self.cookieSyncEnabled, key: cookieSyncEnabledKey)
        }
    }

    var cookieSyncIntoProfile: String {
        didSet {
            self.persistPreference(self.cookieSyncIntoProfile, key: cookieSyncIntoProfileKey)
        }
    }

    var cookieSyncDomains: [String] {
        didSet {
            self.persistPreference(self.cookieSyncDomains, key: cookieSyncDomainsKey)
        }
    }

    var activeComputerPresenceEnabled: Bool {
        didSet { self.scheduleActiveComputerPresenceUpdate() }
    }

    /// Tracks whether the Canvas panel is currently visible (not persisted).
    var canvasPanelVisible: Bool = false

    var peekabooBridgeEnabled: Bool {
        didSet {
            self.persistPreference(self.peekabooBridgeEnabled, key: peekabooBridgeEnabledKey)
            self.applyComputerControlHostState()
        }
    }

    /// The selected provider owns the complete Computer Control execution surface.
    /// Keep the unselected host stopped so one node execution never mixes backends.
    func applyComputerControlHostState() {
        self.ifNotPreview {
            let computerControlEnabled = isComputerControlEnabled()
            let provider = ComputerControlProvider.current()
            let launchPlan = AppLaunchRuntimePlan.current
            let peekabooBridgeEnabled = self.peekabooBridgeEnabled
            self.computerControlHostGeneration &+= 1
            let generation = self.computerControlHostGeneration
            let predecessor = self.computerControlHostReconciliationTask
            let task = Task { @MainActor [weak self] in
                await predecessor?.value
                guard let self, generation == self.computerControlHostGeneration else { return }
                switch provider {
                case .cua where computerControlEnabled:
                    await PeekabooBridgeHostCoordinator.shared.setEnabled(false)
                    guard generation == self.computerControlHostGeneration else { return }
                    await CuaDriverHostCoordinator.shared.setEnabled(true)
                case .peekaboo, .cua:
                    if provider == .cua || launchPlan.allowsCuaComputerControl {
                        await CuaDriverHostCoordinator.shared.setEnabled(false)
                    }
                    guard generation == self.computerControlHostGeneration else { return }
                    await PeekabooBridgeHostCoordinator.shared.setEnabled(
                        provider == .peekaboo && peekabooBridgeEnabled && computerControlEnabled)
                }
            }
            self.computerControlHostReconciliationTask = task
        }
    }

    var remoteTarget: String {
        didSet {
            self.persistPreference(self.remoteTarget, key: remoteTargetKey)
            if oldValue != self.remoteTarget {
                self.markGatewayConfigDirty([.remoteTarget, .remoteUrl, .remoteHostKeyPolicy])
            }
            syncGatewayConfigIfNeeded()
        }
    }

    var remoteUrl: String {
        didSet {
            if oldValue != self.remoteUrl {
                self.markGatewayConfigDirty([.remoteUrl])
            }
            syncGatewayConfigIfNeeded()
        }
    }

    var remoteToken: String {
        didSet {
            guard oldValue != self.remoteToken else { return }
            self.markGatewayConfigDirty([.remoteToken])
            self.remoteTokenUnsupported = false
            syncGatewayConfigIfNeeded()
        }
    }

    var remoteTokenDirty: Bool {
        self.dirtyGatewayConfigFields.contains(.remoteToken)
    }

    var gatewayConfigSyncFailure: String? {
        guard self.gatewayConfigSyncState == .failed else { return nil }
        return String(localized: "Could not save Gateway settings. Check your connection settings and try again.")
    }

    var gatewayConfigConflict: GatewayConfigConflict? {
        let fields = GatewayConfigField.allCases.filter(self.conflictedGatewayConfigFields.contains)
        guard !fields.isEmpty else { return nil }
        let fieldNames = fields.map(\.displayName)
        let fieldList = ListFormatter.localizedString(byJoining: fieldNames)
        let message = String(format: String(localized: """
        These settings changed outside the app while you were editing: %@. \
        Choose which version to keep.
        """), fieldList)
        return GatewayConfigConflict(
            fields: fields,
            fieldNames: fieldNames,
            message: message)
    }

    private(set) var remoteTokenUnsupported = false

    var remoteIdentity: String {
        didSet {
            self.persistPreference(self.remoteIdentity, key: remoteIdentityKey)
            if oldValue != self.remoteIdentity {
                self.markGatewayConfigDirty([.remoteIdentity])
            }
            syncGatewayConfigIfNeeded()
        }
    }

    var remoteProjectRoot: String {
        didSet { self.persistPreference(self.remoteProjectRoot, key: remoteProjectRootKey) }
    }

    var remoteCliPath: String {
        didSet { self.persistPreference(self.remoteCliPath, key: remoteCliPathKey) }
    }

    init(
        preview: Bool = false,
        gatewayConfigSaver: @escaping ([String: Any], Bool) -> Bool = {
            OpenClawConfigFile.saveDict($0, allowGatewayModeRemoval: $1)
        },
        voiceEnvironment: AppVoiceRuntime.Environment = .live,
        launchAtLoginManager: LaunchAgentManager? = nil)
    {
        let isPreview = preview || ProcessInfo.processInfo.isRunningTests
        self.isPreview = isPreview
        self.launchAtLoginManager = launchAtLoginManager ?? (isPreview ? nil : LaunchAgentManager.shared)
        self.bundleLocationAllowsPersistentIntegration =
            !AppProfile.current.isActive &&
            (isPreview || ApplicationRelocator.currentBundleAllowsPersistentIntegration())
        self.gatewayConfigSaver = gatewayConfigSaver
        self.voiceEnvironment = voiceEnvironment
        self.isPaused = AppLaunchRuntimePlan.current.resolvePaused(AppDefaults.standard.bool(forKey: pauseDefaultsKey))
        self.launchAtLogin = false
        self.onboardingSeen = AppDefaults.standard.bool(forKey: onboardingSeenKey)
        self.debugPaneEnabled = AppDefaults.standard.bool(forKey: debugPaneEnabledKey)
        self.nativeExperienceEnabled = AppDefaults.standard.bool(forKey: nativeExperienceEnabledKey)
        self.swabbleEnabled = AppDefaults.standard.bool(forKey: swabbleEnabledKey)
        self.swabbleTriggerWords = AppDefaults.standard
            .stringArray(forKey: swabbleTriggersKey) ?? defaultVoiceWakeTriggers
        self.voiceWakeTriggerChime = Self.loadChime(
            key: voiceWakeTriggerChimeKey,
            fallback: .system(name: "Glass"))
        self.voiceWakeSendChime = Self.loadChime(
            key: voiceWakeSendChimeKey,
            fallback: .system(name: "Glass"))
        self.iconAnimationsEnabled = Self.loadEnabledPreference(key: iconAnimationsEnabledKey)
        self.showDockIcon = Self.loadEnabledPreference(key: showDockIconKey)
        self.voiceWakeMicID = AppDefaults.standard.string(forKey: voiceWakeMicKey) ?? ""
        self.voiceWakeMicName = AppDefaults.standard.string(forKey: voiceWakeMicNameKey) ?? ""
        self.voiceWakeLocaleID = AppDefaults.standard.string(forKey: voiceWakeLocaleKey) ?? Locale.current.identifier
        self.voiceWakeAdditionalLocaleIDs = AppDefaults.standard
            .stringArray(forKey: voiceWakeAdditionalLocalesKey) ?? []
        self.voicePushToTalkEnabled = AppDefaults.standard
            .object(forKey: voicePushToTalkEnabledKey) as? Bool ?? false
        self.voiceWakeTriggersTalkMode = AppDefaults.standard
            .object(forKey: voiceWakeTriggersTalkModeKey) as? Bool ?? false
        self.talkEnabled = AppDefaults.standard.bool(forKey: talkEnabledKey)
        self.talkStartChimeEnabled = Self.loadTalkChimePreference(key: TalkChimePlayer.startPreferenceKey)
        self.talkEndChimeEnabled = Self.loadTalkChimePreference(key: TalkChimePlayer.endPreferenceKey)
        self.talkReplyChimeEnabled = Self.loadTalkChimePreference(key: TalkChimePlayer.replyPreferenceKey)
        self.talkPhaseSoundsEnabled = Self.loadEnabledPreference(key: talkPhaseSoundsEnabledKey)
        self.talkShiftToStopEnabled = Self.loadEnabledPreference(key: talkShiftToStopEnabledKey)
        self.heartbeatsEnabled = Self.loadEnabledPreference(key: heartbeatsEnabledKey)
        if let storedOverride = AppDefaults.standard.string(forKey: iconOverrideKey),
           let selection = IconOverrideSelection(rawValue: storedOverride)
        {
            self.iconOverride = selection
        } else {
            self.iconOverride = .system
            AppDefaults.standard.set(IconOverrideSelection.system.rawValue, forKey: iconOverrideKey)
        }

        let configRoot = OpenClawConfigFile.loadDict()
        self.lastConfigFingerprint = Self.configFingerprint(configRoot)
        self.lastObservedGatewayConfig = Self.gatewayConfigSnapshot(configRoot)
        self.lastObservedGatewayFingerprint = Self.gatewayRoutingFingerprint(configRoot)
        let configRemoteToken = GatewayRemoteConfig.resolveTokenValue(root: configRoot)
        let configRemoteResolution = GatewayRemoteConfig.resolveTransportResolution(root: configRoot)
        let configRemoteTransport = configRemoteResolution.transport
        let configRemoteUrl = configRemoteResolution.directURL?.absoluteString
            ?? GatewayRemoteConfig.resolveUrlString(root: configRoot)
        let resolvedConnectionMode = ConnectionModeResolver.resolve(root: configRoot).mode
        self.remoteTransport = configRemoteTransport
        self.connectionMode = resolvedConnectionMode
        if let deferred = AppDefaults.standard.data(forKey: primaryGatewayDeferredFingerprintKey) {
            if ConnectionModeResolver.primaryGatewayIsDeferred(root: configRoot) {
                self.primaryGatewayDeferredFingerprint = deferred
            } else if !isPreview {
                // Another writer changed the gateway section since "Set up later"; the file wins.
                AppDefaults.standard.removeObject(forKey: primaryGatewayDeferredFingerprintKey)
            }
        }
        self.hostsLocalGatewayWithRemotePrimary = AppDefaults.standard
            .bool(forKey: hostsLocalGatewayWithRemotePrimaryKey)

        let configRemote = (configRoot["gateway"] as? [String: Any])?["remote"] as? [String: Any]
        let hasConfigRemoteTarget = configRemote?.keys.contains("sshTarget") == true
        let configRemoteTarget = (configRemote?["sshTarget"] as? String)?
            .trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let storedRemoteTarget = AppDefaults.standard.string(forKey: remoteTargetKey) ?? ""
        if resolvedConnectionMode == .remote,
           hasConfigRemoteTarget
        {
            self.remoteTarget = configRemoteTarget
        } else if resolvedConnectionMode == .remote,
                  configRemoteTransport != .direct,
                  storedRemoteTarget.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
                  let host = AppState.remoteHost(from: configRemoteUrl),
                  !LoopbackHost.isLoopbackHost(host)
        {
            self.remoteTarget = "\(NSUserName())@\(host)"
        } else {
            self.remoteTarget = storedRemoteTarget
        }
        self.remoteUrl = configRemoteUrl ?? ""
        self.remoteToken = configRemoteToken.textFieldValue
        self.remoteTokenUnsupported = configRemoteToken.isUnsupportedNonString
        let hasConfigRemoteIdentity = configRemote?.keys.contains("sshIdentity") == true
        let configRemoteIdentity = (configRemote?["sshIdentity"] as? String)?
            .trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        self.remoteIdentity = hasConfigRemoteIdentity
            ? configRemoteIdentity
            : AppDefaults.standard.string(forKey: remoteIdentityKey)?.nonEmpty ?? ""
        self.remoteProjectRoot = AppDefaults.standard.string(forKey: remoteProjectRootKey)?.nonEmpty ?? ""
        self.remoteCliPath = AppDefaults.standard.string(forKey: remoteCliPathKey)?.nonEmpty ?? ""
        self.canvasEnabled = AppDefaults.standard.object(forKey: canvasEnabledKey) as? Bool ?? true
        self.quickChatEnabled = Self.loadEnabledPreference(
            key: quickChatEnabledKey,
            defaultValue: AppDefaults.standard.string(forKey: lastLaunchedAppVersionKey) != nil ||
                AppDefaults.standard.bool(forKey: onboardingSeenKey) ||
                KeyboardShortcuts.Name.hasStoredQuickChatShortcut)
        self.cookieSyncEnabled = AppDefaults.standard.object(forKey: cookieSyncEnabledKey) as? Bool ?? false
        self.cookieSyncIntoProfile = AppDefaults.standard.string(forKey: cookieSyncIntoProfileKey) ?? "imported"
        self.cookieSyncDomains = AppDefaults.standard.stringArray(forKey: cookieSyncDomainsKey) ?? []
        self.activeComputerPresenceEnabled = Self.resolveActiveComputerPresenceEnabled()
        self.peekabooBridgeEnabled = AppLaunchRuntimePlan.current.resolvePeekabooBridgeEnabled(
            AppDefaults.standard.object(forKey: peekabooBridgeEnabledKey) as? Bool ?? true)
        if !self.isPreview, !AppProfile.current.isActive, let manager = self.launchAtLoginManager {
            manager.loadStatus { [weak self] current in
                self?.hydrateLaunchAtLogin(current)
            }
        } else if !self.isPreview, AppProfile.current.isActive {
            Self.logger.info("login-agent status skipped (unavailable under app profile)")
        }

        if self.swabbleEnabled, !voiceEnvironment.appStatePermissions.granted() {
            self.swabbleEnabled = false
        }
        if self.talkEnabled, !voiceEnvironment.appStatePermissions.granted() {
            self.talkEnabled = false
        }

        if !self.isPreview {
            self.activateVoice()
            self.reconcilePreferredGatewayRouteBinding()
        }
        self.isInitializing = false
        if !self.isPreview {
            self.startConfigWatcher()
        }
    }

    private func hydrateLaunchAtLogin(_ enabled: Bool) {
        // Reading launchd state must not rewrite a valid plist with this process's transient bundle path.
        self.isHydratingLaunchAtLogin = true
        self.launchAtLogin = enabled
        self.isHydratingLaunchAtLogin = false
    }

    func setLaunchAtLogin(_ enabled: Bool) -> Task<Void, Error> {
        // Reserve this choice with the launch-agent owner before handing its reply
        // back to the bridge. Later choices must not wait for launchctl to finish.
        self.launchAtLogin = enabled
        return self.launchAtLoginTask ?? Task {}
    }

    @MainActor
    deinit {
        self.gatewayConfigSyncTask?.cancel()
        self.configWatcher?.stop()
    }

    private static func loadEnabledPreference(key: String, defaultValue: @autoclosure () -> Bool = true) -> Bool {
        if let stored = AppDefaults.standard.object(forKey: key) as? Bool { return stored }
        let enabled = defaultValue()
        AppDefaults.standard.set(enabled, forKey: key)
        return enabled
    }

    private static func loadTalkChimePreference(key: String) -> Bool {
        if let stored = AppDefaults.standard.object(forKey: key) as? Bool { return stored }
        let enabled = TalkChimePlayer.isEnabled(
            key, in: AppDefaults.standard, inheritingOptOutFrom: talkPhaseSoundsEnabledKey)
        // Pin the inherited value once so later Phase sounds edits affect only Tink.
        AppDefaults.standard.set(enabled, forKey: key)
        return enabled
    }

    private static func remoteHost(from urlString: String?) -> String? {
        guard let raw = urlString?.trimmedNonEmpty else { return nil }
        return URL(string: raw)?.host?.trimmedNonEmpty
    }

    private static func sshTunnelGatewayUrl(existingUrl: String?, expectedRemoteHost: String?) -> String {
        let fallback = "ws://127.0.0.1:18789"
        let trimmed = existingUrl?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        guard !trimmed.isEmpty,
              let url = URL(string: trimmed),
              let host = url.host?.trimmingCharacters(in: .whitespacesAndNewlines),
              !host.isEmpty
        else {
            return fallback
        }

        let preservePort: Bool = if LoopbackHost.isLoopbackHost(host) {
            true
        } else if let expectedRemoteHost {
            OpenClawConfigFile.canonicalHostForComparison(host) ==
                OpenClawConfigFile.canonicalHostForComparison(expectedRemoteHost)
        } else {
            false
        }
        guard preservePort else { return fallback }

        return "ws://127.0.0.1:\(url.port ?? 18789)"
    }

    private static func updateGatewayString(
        _ dictionary: inout [String: Any],
        key: String,
        value: String) -> Bool
    {
        let trimmed = value.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.isEmpty {
            guard dictionary[key] != nil else { return false }
            dictionary.removeValue(forKey: key)
            return true
        }
        if (dictionary[key] as? String) != trimmed {
            dictionary[key] = trimmed
            return true
        }
        return false
    }
}

extension AppState {
    private func markGatewayConfigDirty(_ fields: Set<GatewayConfigField>) {
        guard !self.isInitializing, !self.isApplyingGatewayConfig else { return }
        self.dirtyGatewayConfigFields.formUnion(fields)
    }

    private func applyRemoteTokenState(_ tokenValue: GatewayRemoteConfig.TokenValue) {
        let nextToken = tokenValue.textFieldValue
        let unsupported = tokenValue.isUnsupportedNonString
        if self.remoteToken != nextToken {
            self.remoteToken = nextToken
        }
        self.remoteTokenUnsupported = unsupported
    }

    static func updatedRemoteGatewayConfig(
        current: [String: Any],
        draft: RemoteGatewayConfigDraft) -> (remote: [String: Any], changed: Bool)
    {
        var remote = current
        var changed = false

        func update(_ field: GatewayConfigField, key: String, value: String) {
            guard draft.dirtyFields.contains(field) else { return }
            changed = Self.updateGatewayString(&remote, key: key, value: value) || changed
        }

        update(.remoteTransport, key: "transport", value: draft.transport.rawValue)
        switch draft.transport {
        case .direct:
            // Reconciliation needs the incomplete draft too, or it mistakes the
            // unchanged disk URL for a saved edit. gatewayDraftCanPersist gates writes.
            let url = GatewayRemoteConfig.normalizeGatewayUrlString(draft.remoteUrl) ?? draft.remoteUrl
            update(.remoteUrl, key: "url", value: url)
        case .ssh:
            let existingTarget = CommandResolver.normalizeSSHTargetInput(remote["sshTarget"] as? String ?? "")
            let sanitizedTarget = CommandResolver.normalizeSSHTargetInput(draft.remoteTarget)
            let expectedRemoteHost = CommandResolver.parseSSHTarget(sanitizedTarget)?.host ?? draft.remoteHost
            let desiredUrl = Self.sshTunnelGatewayUrl(
                existingUrl: remote["url"] as? String,
                expectedRemoteHost: expectedRemoteHost)
            update(.remoteUrl, key: "url", value: desiredUrl)
            update(.remoteTarget, key: "sshTarget", value: sanitizedTarget)
            update(.remoteIdentity, key: "sshIdentity", value: draft.remoteIdentity)
            if existingTarget != sanitizedTarget {
                update(.remoteHostKeyPolicy, key: "sshHostKeyPolicy", value: "strict")
            }
        }
        update(.remoteToken, key: "token", value: draft.remoteToken)

        return (remote, changed)
    }

    private func startConfigWatcher() {
        self.configWatcher = ConfigFileWatcher(url: OpenClawPaths.configURL) { [weak self] in
            Task { @MainActor in
                self?.applyConfigFromDisk()
            }
        }
        self.configWatcher?.start()
    }

    func applyConfigFromDisk() {
        let root = OpenClawConfigFile.loadDict()
        let fingerprint = Self.configFingerprint(root)
        guard fingerprint != self.lastConfigFingerprint else { return }
        self.lastConfigFingerprint = fingerprint
        self.applyConfigOverrides(root)
        MacNodeModeCoordinator.shared.refresh()
        NotificationCenter.default.post(name: .openclawConfigDidChange, object: nil)
    }

    static func configFingerprint(_ root: [String: Any]) -> Data? {
        var comparableRoot = root
        if var meta = comparableRoot["meta"] as? [String: Any] {
            // Writers refresh these bookkeeping fields without changing runtime configuration.
            // Ignoring them prevents metadata churn from restarting gateway and node routing.
            meta.removeValue(forKey: "lastTouchedAt")
            meta.removeValue(forKey: "lastTouchedVersion")
            if meta.isEmpty {
                comparableRoot.removeValue(forKey: "meta")
            } else {
                comparableRoot["meta"] = meta
            }
        }
        return try? JSONSerialization.data(withJSONObject: comparableRoot, options: [.sortedKeys])
    }

    private static func gatewayConfigSnapshot(_ root: [String: Any]) -> [GatewayConfigField: Data] {
        let gateway = root["gateway"] as? [String: Any]
        let remote = gateway?["remote"] as? [String: Any]
        var values: [GatewayConfigField: Data] = [:]
        for field in GatewayConfigField.allCases {
            let value = if let remoteKey = field.remoteKey {
                remote?[remoteKey]
            } else {
                gateway?["mode"]
            }
            guard let value else { continue }
            values[field] = try? JSONSerialization.data(
                withJSONObject: ["value": value],
                options: [.sortedKeys])
        }
        return values
    }

    private func gatewayConfigDraft() -> GatewayConfigSyncDraft {
        GatewayConfigSyncDraft(
            connectionMode: self.connectionMode,
            remoteTransport: self.remoteTransport,
            remoteTarget: self.remoteTarget,
            remoteIdentity: self.remoteIdentity,
            remoteUrl: self.remoteUrl,
            remoteToken: self.remoteToken,
            dirtyFields: self.dirtyGatewayConfigFields)
    }

    private static func gatewayConfigFieldsPersisted(by draft: GatewayConfigSyncDraft) -> Set<GatewayConfigField> {
        if draft.clearsPrimaryGateway { return draft.dirtyFields }
        var fields = draft.dirtyFields.intersection([.mode, .remoteTransport, .remoteUrl, .remoteToken])
        if draft.remoteTransport == .ssh {
            fields.formUnion(draft.dirtyFields.intersection([
                .remoteTarget,
                .remoteIdentity,
                .remoteHostKeyPolicy,
            ]))
        }
        return fields
    }

    private func reconcileGatewayConfigOwnership(_ root: [String: Any]) -> Set<GatewayConfigField> {
        let diskSnapshot = Self.gatewayConfigSnapshot(root)
        let draft = self.gatewayConfigDraft()
        let desiredRoot = Self.syncedGatewayRoot(
            currentRoot: root,
            draft: draft).root
        let desiredSnapshot = Self.gatewayConfigSnapshot(desiredRoot)
        let priorConflicts = self.conflictedGatewayConfigFields

        // Dirty fields retain the user's pending UI value. A disk value that moved
        // from the last observed baseline is a conflict, never write authorization.
        let persistedFields = Self.gatewayConfigFieldsPersisted(by: draft)
        var externallyPersistedFields: Set<GatewayConfigField> = []
        for field in persistedFields {
            let pendingMode = field == .mode &&
                ConnectionModeResolver.configuredMode(root: root)?.mode != draft.connectionMode
            if !draft.clearsPrimaryGateway, !pendingMode, diskSnapshot[field] == desiredSnapshot[field] {
                externallyPersistedFields.insert(field)
            } else if diskSnapshot[field] != self.lastObservedGatewayConfig[field] {
                self.conflictedGatewayConfigFields.insert(field)
            }
        }
        self.dirtyGatewayConfigFields.subtract(externallyPersistedFields)
        self.conflictedGatewayConfigFields.subtract(externallyPersistedFields)
        self.conflictedGatewayConfigFields.formIntersection(self.dirtyGatewayConfigFields)
        self.lastObservedGatewayConfig = diskSnapshot
        return priorConflicts
    }

    private func applyGatewayConfigView(
        _ root: [String: Any],
        forcing forcedFields: Set<GatewayConfigField> = [])
    {
        let gateway = root["gateway"] as? [String: Any]
        let remote = gateway?["remote"] as? [String: Any]
        let remoteUrl = GatewayRemoteConfig.resolveUrlString(root: root)
        let remoteToken = GatewayRemoteConfig.resolveTokenValue(root: root)
        let hasRemoteUrl = !(remoteUrl?
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .isEmpty ?? true)
        let remoteResolution = GatewayRemoteConfig.resolveTransportResolution(root: root)
        let remoteTransport = remoteResolution.transport

        let desiredMode = ConnectionModeResolver.configuredMode(root: root)?.mode

        self.isApplyingGatewayConfig = true
        self.applyGatewayConfigMode(
            desiredMode,
            hasRemoteUrl: hasRemoteUrl,
            forcing: forcedFields.contains(.mode),
            rootFingerprint: Self.gatewayRoutingFingerprint(root))

        let shouldApplyTransport = forcedFields.contains(.remoteTransport) ||
            !self.dirtyGatewayConfigFields.contains(.remoteTransport)
        if shouldApplyTransport, remoteTransport != self.remoteTransport {
            self.remoteTransport = remoteTransport
        }
        if forcedFields.contains(.remoteUrl) || !self.dirtyGatewayConfigFields.contains(.remoteUrl) {
            let remoteUrlText = remoteResolution.directURL?.absoluteString ?? remoteUrl ?? ""
            if remoteUrlText != self.remoteUrl {
                self.remoteUrl = remoteUrlText
            }
        }
        if forcedFields.contains(.remoteToken) || !self.dirtyGatewayConfigFields.contains(.remoteToken) {
            self.applyRemoteTokenState(remoteToken)
        }

        let targetMode = desiredMode ?? self.connectionMode
        if forcedFields.contains(.remoteTarget) {
            let configuredTarget = CommandResolver.normalizeSSHTargetInput(remote?["sshTarget"] as? String ?? "")
            if configuredTarget != CommandResolver.normalizeSSHTargetInput(self.remoteTarget) {
                self.remoteTarget = configuredTarget
            }
        } else if !self.dirtyGatewayConfigFields.contains(.remoteTarget),
                  targetMode == .remote,
                  remoteTransport != .direct
        {
            let hasConfiguredTarget = remote?.keys.contains("sshTarget") == true
            let configuredTarget = CommandResolver.normalizeSSHTargetInput(remote?["sshTarget"] as? String ?? "")
            if hasConfiguredTarget, configuredTarget != CommandResolver.normalizeSSHTargetInput(self.remoteTarget) {
                self.remoteTarget = configuredTarget
            } else if !hasConfiguredTarget,
                      let host = AppState.remoteHost(from: remoteUrl),
                      !LoopbackHost.isLoopbackHost(host)
            {
                self.updateRemoteTarget(host: host)
            }
        }
        if forcedFields.contains(.remoteIdentity) ||
            (!self.dirtyGatewayConfigFields.contains(.remoteIdentity) && remote?.keys.contains("sshIdentity") == true)
        {
            let configuredIdentity = (remote?["sshIdentity"] as? String)?
                .trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            if configuredIdentity != self.remoteIdentity {
                self.remoteIdentity = configuredIdentity
            }
        }
        self.isApplyingGatewayConfig = false
    }

    private func applyGatewayConfigMode(
        _ desiredMode: ConnectionMode?,
        hasRemoteUrl: Bool,
        forcing: Bool,
        rootFingerprint: Data?)
    {
        guard forcing || !self.dirtyGatewayConfigFields.contains(.mode) else { return }
        if let deferred = self.primaryGatewayDeferredFingerprint {
            if deferred == rootFingerprint {
                // "Set up later" holds while the file's gateway section is unchanged.
                if self.connectionMode != .unconfigured {
                    self.connectionMode = .unconfigured
                }
                return
            }
            self.clearPrimaryGatewayDeferral()
        }
        let nextMode = desiredMode ?? (hasRemoteUrl ? .remote : forcing ? .unconfigured : nil)
        if let nextMode, nextMode != self.connectionMode {
            self.connectionMode = nextMode
        }
    }

    func applyConfigOverrides(_ root: [String: Any]) {
        let gatewayFingerprint = Self.gatewayRoutingFingerprint(root)
        if gatewayFingerprint != self.lastObservedGatewayFingerprint {
            self.gatewayRoutingGeneration &+= 1
            self.lastObservedGatewayFingerprint = gatewayFingerprint
        }
        let previousSelection = self.gatewaySelectionSnapshot()
        let priorConflicts = self.reconcileGatewayConfigOwnership(root)
        self.applyGatewayConfigView(root)

        if self.gatewaySelectionSnapshot() != previousSelection {
            // Discovery ids describe one concrete endpoint. An external config
            // edit has no discovery selection event to update that ownership,
            // so retaining the old id would apply its activation lease to the
            // replacement Gateway.
            GatewayDiscoveryPreferences.setPreferredStableID(nil)
        }

        let newConflicts = self.conflictedGatewayConfigFields.subtracting(priorConflicts)
        if !newConflicts.isEmpty {
            let names = self.conflictedGatewayConfigFields.map(\.rawValue).sorted().joined(separator: ", ")
            Self.logger.warning("gateway config sync conflict fields=\(names)")
        }
        if !self.conflictedGatewayConfigFields.isEmpty {
            self.setGatewayConfigSyncState(.failed)
        } else if !priorConflicts.isEmpty, self.dirtyGatewayConfigFields.isEmpty {
            self.setGatewayConfigSyncState(.current)
        }
    }

    private func gatewaySelectionSnapshot() -> GatewaySelectionSnapshot {
        let remoteUrl = GatewayRemoteConfig.normalizeGatewayUrlString(self.remoteUrl) ??
            self.remoteUrl.trimmingCharacters(in: .whitespacesAndNewlines)
        return GatewaySelectionSnapshot(
            connectionMode: self.connectionMode,
            remoteTransport: self.remoteTransport,
            remoteUrl: remoteUrl,
            remoteTarget: CommandResolver.normalizeSSHTargetInput(self.remoteTarget))
    }

    @discardableResult
    func reconcilePreferredGatewayRouteBinding() -> Bool {
        let binding = GatewayDiscoveryPreferences.routeBinding(
            connectionMode: self.connectionMode,
            remoteTransport: self.remoteTransport,
            remoteURL: self.remoteUrl,
            remoteTarget: self.remoteTarget)
        return GatewayDiscoveryPreferences.clearPreferredStableIDIfRouteBindingMismatch(binding)
    }

    private func updateRemoteTarget(host: String) {
        let trimmed = self.remoteTarget.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let parsed = CommandResolver.parseSSHTarget(trimmed) else { return }
        let trimmedUser = parsed.user?.trimmingCharacters(in: .whitespacesAndNewlines)
        let user = (trimmedUser?.isEmpty ?? true) ? nil : trimmedUser
        let port = parsed.port
        let assembled: String = if let user {
            port == 22 ? "\(user)@\(host)" : "\(user)@\(host):\(port)"
        } else {
            port == 22 ? host : "\(host):\(port)"
        }
        if assembled != self.remoteTarget {
            self.remoteTarget = assembled
        }
    }

    func blinkOnce() {
        self.blinkTick &+= 1
    }

    func celebrateSend() {
        self.sendCelebrationTick &+= 1
    }

    func setVoiceWakeEnabled(_ enabled: Bool, requestIsCurrent: @MainActor () -> Bool = { true }) async {
        guard !Task.isCancelled, requestIsCurrent() else { return }
        self.voiceWakeEnableGeneration &+= 1
        let generation = self.voiceWakeEnableGeneration
        var authorized = enabled &&
            SpeechRecognitionRequestPolicy.supportsPassiveVoiceWake(
                localeID: self.voiceWakeLocaleID)
        if authorized, self.voiceRuntime.isActive, !self.voiceEnvironment.appStatePermissions.granted() {
            authorized = await self.voiceEnvironment.appStatePermissions.ensure(true)
        }
        // OS authorization outlives task cancellation. Only the current intent and
        // requesting document may commit; didSet owns persistence and runtime refresh.
        guard !Task.isCancelled, generation == self.voiceWakeEnableGeneration, requestIsCurrent() else { return }
        self.swabbleEnabled = authorized
    }

    func setLocationMode(
        _ mode: OpenClawLocationMode, requestIsCurrent: @escaping @MainActor () -> Bool) async
    {
        guard !self.isPreview, !Task.isCancelled, requestIsCurrent() else { return }
        self.locationModeGeneration &+= 1
        let generation = self.locationModeGeneration
        if mode != .off {
            guard CLLocationManager.locationServicesEnabled() else {
                SystemSettingsURLSupport.openPrivacySettings(for: .location)
                return
            }
            let requireAlways = mode == .always
            let status = await LocationPermissionRequester.shared.request(always: requireAlways) {
                self.locationModeGeneration == generation && requestIsCurrent()
            }
            guard PermissionManager.isLocationAuthorized(status: status, requireAlways: requireAlways) else { return }
        }
        // All Dashboard windows share location intent; a newer Off must invalidate
        // an older authorization even while its requesting document remains open.
        guard !Task.isCancelled, generation == self.locationModeGeneration, requestIsCurrent() else { return }
        AppDefaults.standard.set(mode.rawValue, forKey: locationModeKey)
    }

    func activateVoice() {
        guard !self.voiceRuntime.isActive else { return }
        // Normal startup calls this at the original voice activation point; preview
        // construction remains inert and does not enable persistence or other services.
        self.voiceRuntime.activate()
        self.refreshVoiceWake()
        self.applyTalkEnabled()
    }

    private func refreshVoiceWake() {
        guard self.voiceRuntime.isActive else { return }
        Task { [wake = self.voiceRuntime.wake] in await wake.refresh(state: self) }
    }

    private func applyTalkEnabled() {
        guard self.voiceRuntime.isActive else { return }
        let enabled = self.talkEnabled
        self.talkTransitionTask = Task { [controller = self.voiceRuntime.talkController] in
            await controller.setEnabled(enabled)
        }
    }

    func setTalkEnabled(_ enabled: Bool) async {
        self.talkEnableGeneration &+= 1
        let generation = self.talkEnableGeneration
        self.talkEnabled = enabled
        guard self.voiceRuntime.isActive else { return }
        var transition = self.talkTransitionTask
        var phase = self.talkEnabled ? "enabled" : "disabled"
        if self.talkEnabled, !self.voiceEnvironment.appStatePermissions.granted() {
            let granted = await self.voiceEnvironment.appStatePermissions.ensure(true)
            if generation == self.talkEnableGeneration {
                self.talkEnabled = granted
                transition = self.talkTransitionTask
                phase = granted ? "enabled" : "denied"
            }
        }
        // Even a replaced wake handoff waits for its Talk pause acknowledgement.
        // Only the latest request may project completion or restore permission-gated intent.
        await transition?.value
        guard generation == self.talkEnableGeneration else { return }
        await self.voiceEnvironment.publishTalk(self.talkEnabled, phase)
    }

    // MARK: - Global wake words sync (Gateway-owned)

    func applyGlobalVoiceWakeTriggers(_ triggers: [String]) {
        self.suppressVoiceWakeGlobalSync = true
        self.swabbleTriggerWords = triggers
        self.suppressVoiceWakeGlobalSync = false
    }

    private func scheduleVoiceWakeGlobalSyncIfNeeded() {
        guard !self.suppressVoiceWakeGlobalSync else { return }
        let sanitized = sanitizeVoiceWakeTriggers(swabbleTriggerWords)
        self.voiceWakeGlobalSyncScheduler.schedule(sanitized)
    }

    // MARK: - Chime persistence

    private static func loadChime(key: String, fallback: VoiceWakeChime) -> VoiceWakeChime {
        guard let data = AppDefaults.standard.data(forKey: key) else { return fallback }
        return (try? JSONDecoder().decode(VoiceWakeChime.self, from: data)) ?? fallback
    }

    private func storeChime(_ chime: VoiceWakeChime, key: String) {
        guard let data = try? JSONEncoder().encode(chime) else { return }
        AppDefaults.standard.set(data, forKey: key)
    }
}

// MARK: - App state helpers

extension AppState {
    private func persistPreference(_ value: Any, key: String) {
        guard !self.isPreview else { return }
        AppDefaults.standard.set(value, forKey: key)
    }

    /// "Set up later" never edits `openclaw.json`: a Gateway started outside the app runs
    /// from that file and refuses to start without `gateway.mode`. The choice lives here instead,
    /// bound to the file's current gateway section so any other writer's edit retires it.
    private func updatePrimaryGatewayDeferral() {
        guard !self.isInitializing, !self.isApplyingGatewayConfig else { return }
        if self.connectionMode == .unconfigured {
            let fingerprint = Self.gatewayRoutingFingerprint(OpenClawConfigFile.loadDict())
            self.primaryGatewayDeferredFingerprint = fingerprint
            self.ifNotPreview {
                AppDefaults.standard.set(fingerprint, forKey: primaryGatewayDeferredFingerprintKey)
            }
        } else {
            self.clearPrimaryGatewayDeferral()
        }
    }

    private func clearPrimaryGatewayDeferral() {
        guard self.primaryGatewayDeferredFingerprint != nil else { return }
        self.primaryGatewayDeferredFingerprint = nil
        self.ifNotPreview {
            AppDefaults.standard.removeObject(forKey: primaryGatewayDeferredFingerprintKey)
        }
    }

    private func ifNotPreview(_ action: () -> Void) {
        guard !self.isPreview else { return }
        action()
    }

    static func shouldPersistLaunchAtLoginChange(
        isInitializing: Bool,
        isHydrating: Bool,
        isEnabling: Bool,
        bundleLocationAllowsPersistentIntegration: Bool) -> Bool
    {
        !isInitializing && !isHydrating && (!isEnabling || bundleLocationAllowsPersistentIntegration)
    }
}

extension AppState {
    private static func preservesLocalMode(_ root: [String: Any]) -> Bool {
        guard ConnectionModeResolver.fileMode(root["gateway"] as? [String: Any]) == "local" else { return false }
        let manager = GatewayProcessManager.shared
        let paused = AppDefaults.standard.bool(forKey: pauseDefaultsKey)
        let retained = paused && (try? manager.retainedServiceIntent()) != nil
        let pausedChild = paused && manager.gatewayHosting == .app && manager.usesSeededGateway
        let managed = retained || pausedChild || (try? manager.shouldDeferLegacyServiceWhilePaused()) == true
        return manager.installation(
            for: GatewayEnvironment.gatewayPort(root: root),
            whenMissing: managed ? .managed : .external) != .managed
    }

    static func syncedGatewayRoot(
        currentRoot: [String: Any],
        draft: GatewayConfigSyncDraft)
        -> (root: [String: Any], changed: Bool)
    {
        // "Set up later" (an unconfigured primary) is kept in the app's defaults, not in the file:
        // `gateway.mode` belongs to whichever Gateway runs from it.
        if draft.clearsPrimaryGateway { return (currentRoot, false) }

        var root = currentRoot
        var gateway = root["gateway"] as? [String: Any] ?? [:]
        var changed = false

        if draft.dirtyFields.contains(.mode), draft.connectionMode != .unconfigured {
            let currentMode = ConnectionModeResolver.fileMode(gateway)
            if currentMode != draft.connectionMode.rawValue, !Self.preservesLocalMode(currentRoot) {
                gateway["mode"] = draft.connectionMode.rawValue
                changed = true
            }
        }

        var remote = gateway["remote"] as? [String: Any] ?? [:]
        var remoteChanged = false
        if draft.dirtyFields.contains(where: { $0.remoteKey != nil }) {
            let remoteHost = CommandResolver.parseSSHTarget(draft.remoteTarget)?.host
            let updated = Self.updatedRemoteGatewayConfig(
                current: remote,
                draft: .init(
                    transport: draft.remoteTransport,
                    remoteUrl: draft.remoteUrl,
                    remoteHost: remoteHost,
                    remoteTarget: draft.remoteTarget,
                    remoteIdentity: draft.remoteIdentity,
                    remoteToken: draft.remoteToken,
                    dirtyFields: draft.dirtyFields))
            remote = updated.remote
            remoteChanged = updated.changed
        }
        if remoteChanged {
            if remote.isEmpty {
                gateway.removeValue(forKey: "remote")
            } else {
                gateway["remote"] = remote
            }
            changed = true
        }

        guard changed else { return (currentRoot, false) }

        if gateway.isEmpty {
            root.removeValue(forKey: "gateway")
        } else {
            root["gateway"] = gateway
        }
        return (root, true)
    }

    private func syncGatewayConfigIfNeeded() {
        guard !self.isApplyingGatewayConfig else { return }
        self.gatewayRoutingGeneration &+= 1
        guard self.gatewayConfigSyncIsEnabled, !self.isInitializing else { return }
        self.setGatewayConfigSyncState(.pending)

        self.gatewayConfigSyncTask?.cancel()
        self.gatewayConfigSyncTask = Task { @MainActor in
            guard !Task.isCancelled else { return }
            self.syncGatewayConfigNow()
        }
    }

    private var gatewayConfigSyncIsEnabled: Bool {
        #if DEBUG
        if self.gatewayConfigSyncEnabledForTesting {
            return true
        }
        #endif
        return !self.isPreview
    }

    var gatewayConfigIsCurrentForRouting: Bool {
        self.gatewayConfigSyncState == .current
    }

    private func setGatewayConfigSyncState(_ state: GatewayConfigSyncState) {
        guard self.gatewayConfigSyncState != state else { return }
        self.gatewayConfigSyncState = state
        self.gatewayRoutingGeneration &+= 1
        guard !self.isPreview, state != .pending else { return }
        // Failed persistence must retire the old endpoint; recovery must publish
        // the newly canonical route. Requests also re-check this state directly.
        Task { await GatewayEndpointStore.shared.refresh() }
    }

    static func gatewayDraftCanPersist(_ draft: GatewayConfigSyncDraft) -> Bool {
        if draft.clearsPrimaryGateway { return true }
        let ownsRemoteRoute = draft.dirtyFields.contains(.remoteTransport) ||
            draft.dirtyFields.contains(.remoteUrl) ||
            draft.dirtyFields.contains(.remoteTarget)
        guard draft.connectionMode == .remote || ownsRemoteRoute else { return true }
        switch draft.remoteTransport {
        case .direct:
            return GatewayRemoteConfig.normalizeGatewayUrl(draft.remoteUrl) != nil
        case .ssh:
            let target = CommandResolver.normalizeSSHTargetInput(draft.remoteTarget)
            return !target.isEmpty &&
                CommandResolver.sshTargetValidationMessage(target) == nil &&
                CommandResolver.parseSSHTarget(target) != nil
        }
    }

    @MainActor
    struct PrimaryGatewaySnapshot {
        let root: [String: Any]
        fileprivate let routingGeneration: UInt64
        fileprivate let gatewayFingerprint: Data?
    }

    func primaryGatewaySnapshot() -> PrimaryGatewaySnapshot {
        let root = OpenClawConfigFile.loadDict()
        return PrimaryGatewaySnapshot(
            root: root,
            routingGeneration: self.gatewayRoutingGeneration,
            gatewayFingerprint: Self.gatewayRoutingFingerprint(root))
    }

    static func gatewayRoutingFingerprint(_ root: [String: Any]) -> Data? {
        ConnectionModeResolver.gatewayRoutingFingerprint(root)
    }

    func isCurrentPrimaryGateway(_ snapshot: PrimaryGatewaySnapshot) -> Bool {
        self.gatewayRoutingGeneration == snapshot.routingGeneration &&
            Self.gatewayRoutingFingerprint(OpenClawConfigFile.loadDict()) == snapshot.gatewayFingerprint
    }

    func setPrimaryGateway(
        _ configuration: PrimaryGatewayControlConfiguration,
        replacing snapshot: PrimaryGatewaySnapshot? = nil,
        preservingReferences: Set<GatewayEndpointStore.Credential> = []) throws
    {
        guard self.gatewayConfigSyncIsEnabled, !self.isInitializing else {
            throw PrimaryGatewayControlError.unavailable
        }
        let previousSyncState = self.gatewayConfigSyncState
        let currentRoot = OpenClawConfigFile.loadDict()
        if let snapshot {
            // File watcher delivery can lag an external edit. Validate the same
            // canonical Gateway bundle that this write will replace, not only UI state.
            guard self.gatewayRoutingGeneration == snapshot.routingGeneration,
                  Self.gatewayRoutingFingerprint(currentRoot) == snapshot.gatewayFingerprint
            else { throw PrimaryGatewayControlError.conflictingEdits }
        }
        self.applyConfigOverrides(currentRoot)
        guard self.conflictedGatewayConfigFields.isEmpty else {
            throw PrimaryGatewayControlError.conflictingEdits
        }
        let replacement = try configuration.replacingRoot(
            currentRoot,
            effectiveLocalPort: RemotePortTunnel.localPort(root: currentRoot),
            preservingReferences: preservingReferences,
            preserveLocalMode: Self.preservesLocalMode(currentRoot),
            hostsLocalGateway: self.hostsLocalGatewayWithRemotePrimary)
        try self.persistGatewayReplacement(replacement, currentRoot: currentRoot, previousSyncState: previousSyncState)
    }

    func setHostsLocalGatewayWithRemotePrimary(_ enabled: Bool) throws {
        guard enabled != self.hostsLocalGatewayWithRemotePrimary else { return }
        self.localGatewayHostingNotice = nil
        if enabled {
            guard self.connectionMode == .remote,
                  self.gatewayConfigSyncIsEnabled, !self.isInitializing
            else { throw PrimaryGatewayControlError.unavailable }
            guard self.syncGatewayConfigNow() else { throw PrimaryGatewayControlError.conflictingEdits }
            let currentRoot = OpenClawConfigFile.loadDict()
            let replacement = try PrimaryGatewayControlConfiguration.separatingLocalGatewayPort(
                currentRoot,
                preferredLocalPort: AppProfile.current.defaultGatewayPort,
                legacyPort: GatewayEnvironment.gatewayPort(root: currentRoot),
                sshHost: CommandResolver.parseSSHTarget(self.remoteTarget)?.host)
            let repairsConfig = Self.configFingerprint(currentRoot) != Self.configFingerprint(replacement.root)
            let repairsLegacyPort = GatewayRemoteConfig.resolveTransport(root: currentRoot) == .ssh &&
                AppDefaults.standard.integer(forKey: "gatewayPort") == RemotePortTunnel.localPort(root: currentRoot)
            let repairedLocalPort = repairsConfig || repairsLegacyPort
            if repairedLocalPort {
                try self.persistGatewayReplacement(
                    replacement, currentRoot: currentRoot, previousSyncState: self.gatewayConfigSyncState)
                if repairsLegacyPort {
                    self.ifNotPreview { AppDefaults.standard.removeObject(forKey: "gatewayPort") }
                }
            }
            guard !GatewayEnvironment.gatewayPortRequiresRestart else {
                throw PrimaryGatewayControlError.localHostingRequiresRestart
            }
            _ = try GatewayEndpointStore.localEndpoint(hostingBesideRemotePrimary: true)
            if repairedLocalPort {
                let port = GatewayEnvironment.gatewayPort()
                Self.logger.info("Separated local port settings for hosting; local port=\(port)")
                self.localGatewayHostingNotice = String(
                    format: String(
                        localized: """
                        Separated the old shared port setting. This Mac now uses port %lld; the SSH tunnel is unchanged.
                        """),
                    port)
            }
        }
        self.hostsLocalGatewayWithRemotePrimary = enabled
        self.ifNotPreview {
            AppDefaults.standard.set(enabled, forKey: hostsLocalGatewayWithRemotePrimaryKey)
            Task { await DashboardManager.shared.refreshGatewaySnapshots() }
        }
    }

    private func persistGatewayReplacement(
        _ replacement: PrimaryGatewayControlConfiguration.Replacement,
        currentRoot: [String: Any],
        previousSyncState: GatewayConfigSyncState) throws
    {
        let changed = Self.configFingerprint(currentRoot) != Self.configFingerprint(replacement.root)
        self.gatewayConfigSyncTask?.cancel()
        self.setGatewayConfigSyncState(.pending)
        guard !changed || self.gatewayConfigSaver(replacement.root, replacement.removesGatewayMode) else {
            self.setGatewayConfigSyncState(previousSyncState)
            throw PrimaryGatewayControlError.persistenceFailed
        }

        // Publish defaults and runtime routing only after the whole auth/route bundle commits.
        self.dirtyGatewayConfigFields.removeAll()
        self.conflictedGatewayConfigFields.removeAll()
        self.lastObservedGatewayConfig = Self.gatewayConfigSnapshot(replacement.root)
        self.lastObservedGatewayFingerprint = Self.gatewayRoutingFingerprint(replacement.root)
        let modeChanged = replacement.mode != self.connectionMode
        ConnectionModeResolver.recordPrimary(replacement.mode, root: replacement.root)
        self.clearPrimaryGatewayDeferral()
        self.applyGatewayConfigView(replacement.root, forcing: Set(GatewayConfigField.allCases))
        if replacement.clearsTargetDefaults {
            self.remoteProjectRoot = ""
            self.remoteCliPath = ""
            self.ifNotPreview {
                AppDefaults.standard.removeObject(forKey: remoteProjectRootKey)
                AppDefaults.standard.removeObject(forKey: remoteCliPathKey)
                if self.remoteIdentity.isEmpty {
                    AppDefaults.standard.removeObject(forKey: remoteIdentityKey)
                }
            }
        }
        if self.connectionMode != .unconfigured {
            self.ifNotPreview { MacOpenClawIDDeviceStore.shared.clearRemoval() }
        }
        self.onboardingSeen = self.connectionMode != .unconfigured
        if self.onboardingSeen {
            self.ifNotPreview {
                AppDefaults.standard.set(currentOnboardingVersion, forKey: onboardingVersionKey)
            }
        }
        self.lastConfigFingerprint = Self.configFingerprint(replacement.root)
        self.setGatewayConfigSyncState(.current)
        if changed || modeChanged {
            GatewayDiscoveryPreferences.setPreferredStableID(nil)
            WebChatManager.shared.resetPrimaryConnections()
            NotificationCenter.default.post(name: .openclawConfigDidChange, object: nil)
        }
    }

    @discardableResult
    func syncGatewayConfigNow() -> Bool {
        guard self.gatewayConfigSyncIsEnabled, !self.isInitializing else { return true }
        self.setGatewayConfigSyncState(.pending)

        let currentRoot = OpenClawConfigFile.loadDict()
        self.applyConfigOverrides(currentRoot)
        guard self.conflictedGatewayConfigFields.isEmpty else { return false }

        let draft = self.gatewayConfigDraft()
        guard Self.gatewayDraftCanPersist(draft) else {
            self.setGatewayConfigSyncState(.failed)
            return false
        }

        // Keep app-only connection settings local to avoid overwriting remote gateway config.
        let synced = Self.syncedGatewayRoot(
            currentRoot: currentRoot,
            draft: draft)
        guard !synced.changed || self.gatewayConfigSaver(synced.root, false) else {
            self.setGatewayConfigSyncState(.failed)
            Self.logger.warning("connection draft sync failed: config saver rejected write; see config log for reason")
            return false
        }
        if draft.connectionMode != .unconfigured, draft.dirtyFields.contains(.mode) || synced.changed {
            ConnectionModeResolver.recordPrimary(draft.connectionMode, root: synced.root)
        }
        self.acknowledgeGatewayConfigPersistence(draft, root: synced.root)
        if draft.connectionMode != .unconfigured {
            self.ifNotPreview { MacOpenClawIDDeviceStore.shared.clearRemoval() }
        }
        if draft.clearsPrimaryGateway {
            // The cleared selection is recorded in the app's defaults; the file is untouched.
            if !self.isPreview {
                WebChatManager.shared.resetPrimaryConnections()
            }
            self.applyGatewayConfigView(synced.root, forcing: Set(GatewayConfigField.allCases))
        }
        self.lastConfigFingerprint = Self.configFingerprint(synced.root)
        self.setGatewayConfigSyncState(.current)
        if synced.changed {
            NotificationCenter.default.post(name: .openclawConfigDidChange, object: nil)
        }
        return true
    }

    private func acknowledgeGatewayConfigPersistence(
        _ draft: GatewayConfigSyncDraft,
        root: [String: Any])
    {
        let persistedFields = Self.gatewayConfigFieldsPersisted(by: draft)
        self.dirtyGatewayConfigFields.subtract(persistedFields)
        self.conflictedGatewayConfigFields.subtract(persistedFields)
        self.lastObservedGatewayConfig = Self.gatewayConfigSnapshot(root)
        self.lastObservedGatewayFingerprint = Self.gatewayRoutingFingerprint(root)
    }

    @discardableResult
    func useFileGatewayConfigConflict() -> Bool {
        let fields = self.conflictedGatewayConfigFields
        guard !fields.isEmpty else { return true }

        let priorDraft = self.gatewayConfigDraft()
        let priorRemoteTokenUnsupported = self.remoteTokenUnsupported
        let root = OpenClawConfigFile.loadDict()
        self.dirtyGatewayConfigFields.subtract(fields)
        self.conflictedGatewayConfigFields.subtract(fields)
        self.applyGatewayConfigView(root, forcing: fields)

        guard self.syncGatewayConfigNow() else {
            self.restoreGatewayConfigDraft(priorDraft, fields: fields)
            self.remoteTokenUnsupported = priorRemoteTokenUnsupported
            self.dirtyGatewayConfigFields.formUnion(fields)
            self.conflictedGatewayConfigFields.formUnion(fields)
            self.setGatewayConfigSyncState(.failed)
            return false
        }
        return true
    }

    @discardableResult
    func keepGatewayConfigEdits() -> Bool {
        let fields = self.conflictedGatewayConfigFields
        guard !fields.isEmpty else { return true }

        self.conflictedGatewayConfigFields.subtract(fields)
        self.dirtyGatewayConfigFields.formUnion(fields)
        guard self.syncGatewayConfigNow(),
              self.dirtyGatewayConfigFields.isDisjoint(with: fields)
        else {
            self.conflictedGatewayConfigFields.formUnion(fields)
            self.setGatewayConfigSyncState(.failed)
            return false
        }
        return true
    }

    private func restoreGatewayConfigDraft(
        _ draft: GatewayConfigSyncDraft,
        fields: Set<GatewayConfigField>)
    {
        self.isApplyingGatewayConfig = true
        if fields.contains(.mode) {
            self.connectionMode = draft.connectionMode
        }
        if fields.contains(.remoteTransport) {
            self.remoteTransport = draft.remoteTransport
        }
        if fields.contains(.remoteUrl) {
            self.remoteUrl = draft.remoteUrl
        }
        if fields.contains(.remoteTarget) {
            self.remoteTarget = draft.remoteTarget
        }
        if fields.contains(.remoteIdentity) {
            self.remoteIdentity = draft.remoteIdentity
        }
        if fields.contains(.remoteToken) {
            self.remoteToken = draft.remoteToken
        }
        self.isApplyingGatewayConfig = false
    }
}

extension AppState {
    static func resolveActiveComputerPresenceEnabled(defaults: UserDefaults = AppDefaults.standard) -> Bool {
        defaults.bool(forKey: activeComputerPresenceEnabledKey)
    }

    static func activeComputerPresenceUpdateIsCurrent(
        capturedGeneration: UInt64,
        currentGeneration: UInt64,
        capturedEnabled: Bool,
        currentEnabled: Bool,
        isCancelled: Bool) -> Bool
    {
        !isCancelled &&
            capturedGeneration == currentGeneration &&
            capturedEnabled == currentEnabled
    }

    private func scheduleActiveComputerPresenceUpdate() {
        self.ifNotPreview {
            let enabled = self.activeComputerPresenceEnabled
            AppDefaults.standard.set(enabled, forKey: activeComputerPresenceEnabledKey)
            PresenceReporter.shared.sendImmediate(reason: "activity-sharing-changed")
            self.activeComputerPresenceUpdateGeneration &+= 1
            let generation = self.activeComputerPresenceUpdateGeneration
            self.activeComputerPresenceTask?.cancel()
            // Apply the newest privacy choice immediately. An older network-bound
            // enable may resume later, but the reporter's generation guard contains it.
            self.activeComputerPresenceTask = Task { @MainActor [weak self] in
                guard let self,
                      Self.activeComputerPresenceUpdateIsCurrent(
                          capturedGeneration: generation,
                          currentGeneration: self.activeComputerPresenceUpdateGeneration,
                          capturedEnabled: enabled,
                          currentEnabled: self.activeComputerPresenceEnabled,
                          isCancelled: Task.isCancelled)
                else { return }
                await MacNodeModeCoordinator.shared.setPresenceActivityReportingEnabled(enabled)
            }
        }
    }

    enum ConnectionMode: String {
        case unconfigured
        case local
        case remote
    }

    enum RemoteTransport: String {
        case ssh
        case direct
    }
}

#if DEBUG
@MainActor
extension AppState {
    func _testEnableGatewayConfigSync() {
        self.gatewayConfigSyncEnabledForTesting = true
    }

    func _testAwaitGatewayConfigSync() async {
        await self.gatewayConfigSyncTask?.value
    }

    var _testDirtyGatewayConfigFields: [String] {
        self.dirtyGatewayConfigFields.map(\.rawValue).sorted()
    }

    var _testConflictedGatewayConfigFields: [String] {
        self.conflictedGatewayConfigFields.map(\.rawValue).sorted()
    }
}
#endif

@MainActor
enum AppStateStore {
    static let shared = AppState(preview: ProcessInfo.processInfo.isPreview)
}
