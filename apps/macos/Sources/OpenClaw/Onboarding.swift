import AppKit
import CryptoKit
import Observation
import OpenClawDiscovery
import OpenClawKit
import SwiftUI

struct RemoteGatewayProbeInput: Equatable {
    let transport: AppState.RemoteTransport
    let target: String
    let token: String
}

enum RemoteOnboardingProbeState: Equatable {
    case idle
    case checking(RemoteGatewayProbeInput)
    case ok(RemoteGatewayProbeInput, RemoteGatewayProbeSuccess)
    case failed(RemoteGatewayProbeInput, String)
}

struct RemoteGatewayAdvanceDecision: Equatable {
    let canAdvance: Bool
    let shouldProbe: Bool
}

@MainActor
@Observable
final class OnboardingFinishState {
    enum ConnectionCompletion {
        case browser(String)
        case node(String)
    }

    var didFinish = false
    /// A completed setup outcome, not authority for an ongoing connection.
    var connectionCompletion: ConnectionCompletion?
}

/// Surface opened when onboarding finishes with working inference.
enum OnboardingDashboardHandoff: Equatable {
    /// Fresh primary activation: the default agent's conversation, ready for input.
    case chat
    case welcome
    /// Utility-only activation cannot run the agent; OpenClaw help adds a primary model.
    case custodianOnboarding
    /// Live-verified pre-existing setup: reopen the normal dashboard.
    case dashboard
}

enum OnboardingSystemAgentResumeStore {
    struct ActivationOwner: Equatable {
        let id: String
        let routeFingerprint: String

        /// Keychain-unavailable attempts carry a random per-attempt lease id
        /// with this sentinel instead of an auth-bound fingerprint: live
        /// matching stays attempt-exact, while relaunch reconciliation refuses
        /// the receipt. Real fingerprints are 64-char HMAC hex, never this.
        static let unboundFingerprint = "unbound"

        static func unbound() -> ActivationOwner {
            ActivationOwner(id: UUID().uuidString, routeFingerprint: self.unboundFingerprint)
        }

        var isUnbound: Bool {
            self.routeFingerprint == Self.unboundFingerprint
        }
    }

    enum PendingState: Equatable {
        case none
        case activating(deadline: Date)
        case verified(deadline: Date)
        case activationExpired
        case completed
    }

    private enum RecordPhase: String {
        case activating
        case verified
        case completed
    }

    private struct Record {
        var phase: RecordPhase
        let startedAt: Date?
        var deadline: Date?
        let activationOwner: ActivationOwner? // nil identifies ownerless records; it is not a wildcard.
        let modelTarget: OnboardingAISetupModel.ModelTarget?
        var utilityModel: String?
    }

    struct ActivationModel: Equatable {
        let modelTarget: OnboardingAISetupModel.ModelTarget?
        let utilityModel: String?
    }

    private static let recordVersion = 4
    /// v2 receipts had no auth binding, so a completed marker could otherwise
    /// attach to replacement credentials on the same endpoint.
    private static let unsafeOwnerlessRecordVersion = 2
    /// v3 persisted a plain SHA-256 credential verifier. Never retain or
    /// migrate it; a fresh activation is safer than carrying sensitive bytes.
    private static let unsafeCredentialFingerprintRecordVersion = 3
    private static let legacyRecordVersion = 1
    private static let activationDeadlineSafetySeconds: TimeInterval = 5
    static let maximumActivationTimeoutMs: Double = 480_000
    /// Legacy string markers do not say whether activation returned. Waiting
    /// one full maximum request window is the only safe migration.
    static let legacyActivationLeaseSeconds: TimeInterval =
        maximumActivationTimeoutMs / 1000 + activationDeadlineSafetySeconds

    @MainActor
    static func selectedRouteIdentity(
        state: AppState = AppStateStore.shared,
        preferredGatewayID: String? = GatewayDiscoveryPreferences.preferredStableID()) -> String?
    {
        let sshRemotePort: Int = if state.connectionMode == .remote,
                                    state.remoteTransport == .ssh
        {
            RemotePortTunnel.ports(
                root: OpenClawConfigFile.loadDict(),
                sshHost: CommandResolver.parseSSHTarget(state.remoteTarget)?.host ?? "").remote
        } else {
            18789
        }
        return self.routeIdentity(
            connectionMode: state.connectionMode,
            preferredGatewayID: preferredGatewayID,
            remoteTransport: state.remoteTransport,
            remoteURL: state.remoteUrl,
            remoteTarget: state.remoteTarget,
            localStateDir: OpenClawPaths.stateDirURL,
            sshRemotePort: sshRemotePort)
    }

    static func routeIdentity(
        connectionMode: AppState.ConnectionMode,
        preferredGatewayID: String?,
        remoteTransport: AppState.RemoteTransport,
        remoteURL: String,
        remoteTarget: String,
        localStateDir: URL = OpenClawPaths.stateDirURL,
        sshRemotePort: Int = 18789) -> String?
    {
        switch connectionMode {
        case .unconfigured:
            return nil
        case .local:
            let stateDir = localStateDir.resolvingSymlinksInPath().standardizedFileURL.path
            let defaultStateDir = FileManager.default.homeDirectoryForCurrentUser
                .appendingPathComponent(".openclaw", isDirectory: true)
                .resolvingSymlinksInPath()
                .standardizedFileURL.path
            if stateDir == defaultStateDir {
                return "local"
            }
            return "local:\(self.nonSecretFingerprint(stateDir))"
        case .remote:
            if let gatewayID = preferredGatewayID?.trimmedNonEmpty {
                return "remote:id:\(gatewayID)"
            }
            let endpoint = switch remoteTransport {
            case .direct:
                self.nonSecretFingerprint(self.directEndpointIdentity(remoteURL))
            case .ssh:
                self.nonSecretFingerprint("\(remoteTarget):gateway-port:\(sshRemotePort)")
            }
            return "remote:\(remoteTransport.rawValue):\(endpoint)"
        }
    }

    static func isPending(
        for routeIdentity: String?,
        defaults: UserDefaults = AppDefaults.standard,
        now: Date = Date()) -> Bool
    {
        self.pendingState(for: routeIdentity, defaults: defaults, now: now) != .none
    }

    @discardableResult
    static func markPending(
        routeIdentity: String?,
        activationOwner: ActivationOwner? = nil,
        modelTarget: OnboardingAISetupModel.ModelTarget? = nil,
        utilityModel: String? = nil,
        activationTimeoutMs: Double = OnboardingSystemAgentResumeStore.maximumActivationTimeoutMs,
        defaults: UserDefaults = AppDefaults.standard,
        now: Date = Date())
        -> Date?
    {
        guard let routeIdentity = routeIdentity?.trimmedNonEmpty else { return nil }
        let duration = max(0, activationTimeoutMs / 1000) + self.activationDeadlineSafetySeconds
        let deadline = now.addingTimeInterval(duration)
        self.restorePending(
            routeIdentity: routeIdentity,
            activationOwner: activationOwner,
            modelTarget: modelTarget,
            utilityModel: utilityModel,
            deadline: deadline,
            defaults: defaults,
            now: now)
        return deadline
    }

    static func restorePending(
        routeIdentity: String,
        activationOwner: ActivationOwner? = nil,
        modelTarget: OnboardingAISetupModel.ModelTarget? = nil,
        utilityModel: String? = nil,
        deadline: Date,
        defaults: UserDefaults = AppDefaults.standard,
        now: Date = Date())
    {
        guard let routeIdentity = routeIdentity.trimmedNonEmpty else { return }
        var records = self.loadRecords(defaults: defaults, now: now)
        records[routeIdentity] = Record(
            phase: .activating,
            startedAt: now,
            deadline: deadline,
            activationOwner: activationOwner,
            modelTarget: modelTarget,
            utilityModel: modelTarget == .utility ? utilityModel?.trimmedNonEmpty : nil)
        self.writeRecords(records, defaults: defaults)
    }

    static func markVerified(
        ifOwnedBy routeIdentity: String?,
        activationOwner: ActivationOwner? = nil,
        defaults: UserDefaults = AppDefaults.standard,
        now: Date = Date())
    {
        guard let routeIdentity = routeIdentity?.trimmedNonEmpty else { return }
        var records = self.loadRecords(defaults: defaults, now: now)
        guard var record = records[routeIdentity],
              record.activationOwner == activationOwner
        else { return }
        record.phase = .verified
        record.deadline = record.deadline ?? now.addingTimeInterval(self.legacyActivationLeaseSeconds)
        records[routeIdentity] = record
        self.writeRecords(records, defaults: defaults)
    }

    @discardableResult
    static func markCompleted(
        ifOwnedBy routeIdentity: String?,
        activationOwner: ActivationOwner? = nil,
        defaults: UserDefaults = AppDefaults.standard,
        now: Date = Date()) -> Bool
    {
        guard let routeIdentity = routeIdentity?.trimmedNonEmpty else { return false }
        var records = self.loadRecords(defaults: defaults, now: now)
        guard var record = records[routeIdentity],
              record.activationOwner == activationOwner
        else { return false }
        record.phase = .completed
        records[routeIdentity] = record
        self.writeRecords(records, defaults: defaults)
        return true
    }

    static func activationOwner(
        for routeIdentity: String?,
        defaults: UserDefaults = AppDefaults.standard,
        now: Date = Date()) -> ActivationOwner?
    {
        guard let routeIdentity = routeIdentity?.trimmedNonEmpty else { return nil }
        return self.loadRecords(defaults: defaults, now: now)[routeIdentity]?.activationOwner
    }

    static func activationModel(
        for routeIdentity: String?,
        activationOwner: ActivationOwner?,
        defaults: UserDefaults = AppDefaults.standard) -> ActivationModel?
    {
        guard let routeIdentity = routeIdentity?.trimmedNonEmpty,
              let record = loadRecords(defaults: defaults)[routeIdentity],
              record.activationOwner == activationOwner
        else { return nil }
        return ActivationModel(modelTarget: record.modelTarget, utilityModel: record.utilityModel)
    }

    static func recordUtilityModel(
        _ modelRef: String,
        ifOwnedBy routeIdentity: String?,
        activationOwner: ActivationOwner,
        defaults: UserDefaults = AppDefaults.standard)
    {
        guard let routeIdentity = routeIdentity?.trimmedNonEmpty,
              let modelRef = modelRef.trimmedNonEmpty else { return }
        var records = self.loadRecords(defaults: defaults)
        guard var record = records[routeIdentity], record.modelTarget == .utility,
              record.activationOwner == activationOwner else { return }
        record.utilityModel = modelRef
        records[routeIdentity] = record
        self.writeRecords(records, defaults: defaults)
    }

    static func isOwned(
        by activationOwner: ActivationOwner,
        for routeIdentity: String?,
        defaults: UserDefaults = AppDefaults.standard,
        now: Date = Date()) -> Bool
    {
        guard let routeIdentity = routeIdentity?.trimmedNonEmpty,
              let record = loadRecords(defaults: defaults, now: now)[routeIdentity]
        else { return false }
        return record.activationOwner == activationOwner
    }

    static func pendingState(
        for routeIdentity: String?,
        defaults: UserDefaults = AppDefaults.standard,
        now: Date = Date()) -> PendingState
    {
        guard let routeIdentity = routeIdentity?.trimmedNonEmpty,
              let record = loadRecords(defaults: defaults, now: now)[routeIdentity]
        else { return .none }

        switch record.phase {
        case .completed:
            return .completed
        case .activating, .verified:
            guard let deadline = record.deadline, now < deadline else { return .activationExpired }
            return record.phase == .activating
                ? .activating(deadline: deadline)
                : .verified(deadline: deadline)
        }
    }

    @discardableResult
    static func clear(
        ifOwnedBy routeIdentity: String,
        activationOwner: ActivationOwner? = nil,
        defaults: UserDefaults = AppDefaults.standard) -> Bool
    {
        guard let routeIdentity = routeIdentity.trimmedNonEmpty else { return false }
        var records = self.loadRecords(defaults: defaults)
        guard let record = records[routeIdentity],
              record.activationOwner == activationOwner
        else { return false }
        records.removeValue(forKey: routeIdentity)
        self.writeRecords(records, defaults: defaults)
        return true
    }

    static func clear(defaults: UserDefaults = AppDefaults.standard) {
        defaults.removeObject(forKey: onboardingSystemAgentPendingKey)
        defaults.removeObject(forKey: onboardingSystemAgentPendingRetiredKey)
    }

    /// Pre-rename releases stored the lease under the Crestodian key; adopt it once
    /// so an app upgrade cannot orphan a live activation record.
    private static func storedPendingPayload(defaults: UserDefaults) -> Any? {
        if let stored = defaults.object(forKey: onboardingSystemAgentPendingKey) { return stored }
        guard let retired = defaults.object(forKey: onboardingSystemAgentPendingRetiredKey) else {
            return nil
        }
        defaults.set(retired, forKey: onboardingSystemAgentPendingKey)
        defaults.removeObject(forKey: onboardingSystemAgentPendingRetiredKey)
        return retired
    }

    private static func loadRecords(
        defaults: UserDefaults,
        now: Date = Date()) -> [String: Record]
    {
        guard let stored = self.storedPendingPayload(defaults: defaults) else { return [:] }
        if let legacyRoute = (stored as? String)?.trimmedNonEmpty {
            let records = [legacyRoute: conservativeLegacyRecord(now: now)]
            self.writeRecords(records, defaults: defaults)
            return records
        }
        guard let container = stored as? [String: Any] else {
            self.clear(defaults: defaults)
            return [:]
        }
        let version = (container["version"] as? NSNumber)?.intValue
        if version == self.legacyRecordVersion,
           let routeIdentity = (container["routeIdentity"] as? String)?.trimmedNonEmpty
        {
            let record = self.decodeLegacyRecord(container, now: now)
            let records = [routeIdentity: record]
            self.writeRecords(records, defaults: defaults)
            return records
        }
        let stripsUnsafeOwner = version == self.unsafeOwnerlessRecordVersion ||
            version == self.unsafeCredentialFingerprintRecordVersion
        guard version == self.recordVersion || stripsUnsafeOwner,
              let storedRecords = container["records"] as? [String: Any]
        else {
            self.clear(defaults: defaults)
            return [:]
        }
        let records: [String: Record] = storedRecords.reduce(into: [:]) { result, entry in
            guard let routeIdentity = entry.key.trimmedNonEmpty,
                  let payload = entry.value as? [String: Any],
                  let record = decodeRecord(payload)
            else { return }
            if stripsUnsafeOwner {
                // Strip the unsafe/absent auth owner immediately, but retain active
                // deadlines so a possibly running activation cannot overlap a new one.
                guard record.phase != .completed else { return }
                result[routeIdentity] = Record(
                    phase: record.phase,
                    startedAt: record.startedAt,
                    deadline: record.deadline,
                    activationOwner: nil,
                    modelTarget: nil,
                    utilityModel: nil)
            } else {
                result[routeIdentity] = record
            }
        }
        if stripsUnsafeOwner {
            self.writeRecords(records, defaults: defaults)
        }
        return records
    }

    private static func decodeLegacyRecord(_ payload: [String: Any], now: Date) -> Record {
        guard let phaseRaw = payload["phase"] as? String,
              let phase = RecordPhase(rawValue: phaseRaw)
        else { return self.conservativeLegacyRecord(now: now) }
        // v1 `verified` could be written by an early read-only probe and
        // carried no deadline, so migration must restore a full lease.
        return Record(
            phase: phase == .activating ? .activating : .verified,
            startedAt: self.date(payload["startedAt"]) ?? now,
            deadline: self.date(payload["deadlineAt"]) ?? now.addingTimeInterval(self.legacyActivationLeaseSeconds),
            activationOwner: nil,
            modelTarget: nil,
            utilityModel: nil)
    }

    private static func conservativeLegacyRecord(now: Date) -> Record {
        Record(
            phase: .activating,
            startedAt: now,
            deadline: now.addingTimeInterval(self.legacyActivationLeaseSeconds),
            activationOwner: nil,
            modelTarget: nil,
            utilityModel: nil)
    }

    private static func decodeRecord(_ payload: [String: Any]) -> Record? {
        guard let phaseRaw = payload["phase"] as? String,
              let phase = RecordPhase(rawValue: phaseRaw)
        else { return nil }
        let activationID = (payload["activationId"] as? String)?.trimmedNonEmpty
        let routeFingerprint = (payload["routeFingerprint"] as? String)?.trimmedNonEmpty
        let activationOwner: ActivationOwner? = if let activationID, let routeFingerprint {
            ActivationOwner(id: activationID, routeFingerprint: routeFingerprint)
        } else {
            nil
        }
        let modelTarget = (payload["modelTarget"] as? String)
            .flatMap(OnboardingAISetupModel.ModelTarget.init(rawValue:))
        return Record(
            phase: phase,
            startedAt: self.date(payload["startedAt"]),
            deadline: self.date(payload["deadlineAt"]),
            activationOwner: activationOwner,
            modelTarget: modelTarget,
            utilityModel: modelTarget == .utility ? (payload["utilityModel"] as? String)?.trimmedNonEmpty : nil)
    }

    private static func writeRecords(_ records: [String: Record], defaults: UserDefaults) {
        guard !records.isEmpty else {
            self.clear(defaults: defaults)
            return
        }
        let payload = records.mapValues { record -> [String: Any] in
            var value: [String: Any] = ["phase": record.phase.rawValue]
            value["startedAt"] = record.startedAt?.timeIntervalSince1970
            value["deadlineAt"] = record.deadline?.timeIntervalSince1970
            if let activationOwner = record.activationOwner {
                value["activationId"] = activationOwner.id
                value["routeFingerprint"] = activationOwner.routeFingerprint
            }
            value["utilityModel"] = record.utilityModel
            value["modelTarget"] = record.modelTarget?.rawValue
            return value
        }
        defaults.set(
            ["version": self.recordVersion, "records": payload],
            forKey: onboardingSystemAgentPendingKey)
    }

    private static func date(_ value: Any?) -> Date? {
        guard let interval = (value as? NSNumber)?.doubleValue else { return nil }
        return Date(timeIntervalSince1970: interval)
    }

    private static func nonSecretFingerprint(_ value: String) -> String {
        let raw = value.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !raw.isEmpty else { return "" }
        let digest = SHA256.hash(data: Data(raw.utf8))
        return digest.map { String(format: "%02x", $0) }.joined()
    }

    private static func directEndpointIdentity(_ value: String) -> String {
        let trimmed = value.trimmingCharacters(in: .whitespacesAndNewlines)
        let normalized = GatewayRemoteConfig.normalizeGatewayUrlString(trimmed) ?? trimmed
        guard var components = URLComponents(string: normalized) else { return normalized }
        // Auth can rotate while an activation is still committing. The durable
        // lease follows the endpoint, while route-bound RPCs separately guard auth.
        components.user = nil
        components.password = nil
        components.queryItems = components.queryItems?.filter { queryItem in
            !GatewayEndpointID.isSensitiveQueryItemName(queryItem.name)
        }
        if components.queryItems?.isEmpty == true {
            components.query = nil
        }
        components.fragment = nil
        return components.string ?? normalized
    }
}

@MainActor
final class OnboardingController: NSObject, NSWindowDelegate {
    static let shared = OnboardingController()
    static let windowStyleMask: NSWindow.StyleMask = [.titled, .closable, .resizable, .fullSizeContentView]
    private var window: NSWindow?
    private var closeConfirmationPending = false
    var sheetPresentationWindow: NSWindow? {
        self.window
    }

    /// Human description of work in flight ("Installing the Gateway…").
    /// While set, closing the window asks for confirmation instead of quitting
    /// setup mid-operation.
    var busyReason: String?

    static func markComplete() {
        AppDefaults.standard.set(true, forKey: onboardingSeenKey)
        AppDefaults.standard.set(currentOnboardingVersion, forKey: onboardingVersionKey)
        AppStateStore.shared.onboardingSeen = true
        DashboardManager.shared.handleOnboardingCompletion()
    }

    func show(page: OnboardingFirstRun.Page = .welcome, error: String? = nil) {
        if ProcessInfo.processInfo.isNixMode {
            // Nix mode is fully declarative; onboarding would suggest interactive setup that doesn't apply.
            Self.markComplete()
            return
        }
        self.present(
            OnboardingView(initialPage: page, initialError: error),
            replaceContent: page != .welcome)
    }

    func present(_ content: some View, replaceContent: Bool = true) {
        if let window {
            if replaceContent {
                let frame = window.frame
                window.contentViewController = NSHostingController(rootView: content)
                window.setFrame(frame, display: false)
            }
            DockIconManager.shared.temporarilyShowDock()
            AppActivation.shared.makeKeyAndOrderFront(window: window)
            AppActivation.shared.activate()
            return
        }
        let hosting = NSHostingController(rootView: content)
        let window = NSWindow(contentViewController: hosting)
        window.isRestorable = false
        window.title = "Welcome to OpenClaw"
        window.styleMask = Self.windowStyleMask
        window.setContentSize(NSSize(width: OnboardingView.windowWidth, height: OnboardingView.windowHeight))
        if let visibleFrame = (NSScreen.main ?? NSScreen.screens.first)?.visibleFrame {
            // Constrain the full window frame, not only its content. Otherwise the
            // navigation bar can land below the Dock on shorter displays.
            window.setFrame(Self.initialWindowFrame(visibleFrame: visibleFrame), display: false)
        } else {
            window.center()
        }
        // Keep the focused dialog width while letting taller displays give setup more breathing room.
        window.contentMinSize = NSSize(
            width: OnboardingView.windowWidth,
            height: OnboardingView.minimumWindowHeight)
        window.contentMaxSize = NSSize(width: OnboardingView.windowWidth, height: .greatestFiniteMagnitude)
        window.titlebarAppearsTransparent = true
        window.titleVisibility = .hidden
        window.isMovableByWindowBackground = true
        window.delegate = self
        DockIconManager.shared.temporarilyShowDock()
        AppActivation.shared.makeKeyAndOrderFront(window: window)
        AppActivation.shared.activate()
        self.window = window
    }

    static func initialWindowFrame(visibleFrame: NSRect) -> NSRect {
        let contentRect = NSRect(
            origin: .zero,
            size: NSSize(width: OnboardingView.windowWidth, height: OnboardingView.windowHeight))
        let preferredFrame = NSWindow.frameRect(forContentRect: contentRect, styleMask: self.windowStyleMask)
        return WindowPlacement.centeredFrame(size: preferredFrame.size, in: visibleFrame)
    }

    func close() {
        self.busyReason = nil
        // AppKit ignores close while its modal sheet is still attached.
        self.dismissAttachedSheet()
        self.window?.close()
        self.window = nil
    }

    func dismissAttachedSheet() {
        guard let window, let sheet = window.attachedSheet else { return }
        window.endSheet(sheet)
    }

    func setWindowCloseEnabled(_ enabled: Bool) {
        self.window?.standardWindowButton(.closeButton)?.isEnabled = enabled
    }

    func restart() {
        self.close()
        self.show()
    }

    func windowShouldClose(_ window: NSWindow) -> Bool {
        guard let busyReason else { return true }
        guard !self.closeConfirmationPending else { return false }
        self.closeConfirmationPending = true
        let alert = NSAlert()
        alert.messageText = "Setup is still working"
        alert.informativeText =
            "\(busyReason)\n\nYou can keep this window open until it finishes, " +
            "or quit setup and pick it up again later from the menu bar."
        alert.alertStyle = .warning
        alert.addButton(withTitle: "Continue Setup")
        alert.addButton(withTitle: "Quit Setup")
        var shouldClose = false
        AppActivation.shared.presentAlert(alert) { [weak self, weak window] response in
            self?.closeConfirmationPending = false
            guard response == .alertSecondButtonReturn else { return }
            if AppLaunchRuntimePlan.current.allowsActivation {
                shouldClose = true
            } else if let window, self?.window === window {
                window.close()
            }
        }
        return shouldClose
    }

    func windowWillClose(_ notification: Notification) {
        guard let closing = notification.object as? NSWindow, closing === window else { return }
        self.busyReason = nil
        self.window = nil
    }
}

struct OnboardingView: View {
    enum CLIInstallPhase {
        case idle
        case choosingTarget
        case installing
        case startingService
    }

    @State private var requestedPage = 0
    @State var installingCLI = false
    @State var cliInstallPhase: CLIInstallPhase = .idle
    @State var cliStatus: String?
    @State var updatingGatewayHosting = false
    @State var gatewayHostingError: String?
    @State var monitoringDiscovery = false
    @State var cliExecutableReady = false
    @State var cliInstalled = false
    @State var cliStatusKnown = false
    @State var onboardingVisible = false
    @State var showRemoteChoices = false
    @State var remoteSetupSelected = false
    var savedBrowserGatewayName: String? {
        get {
            guard case let .browser(name) = self.finishState.connectionCompletion else { return nil }
            return name
        }
        nonmutating set { self.finishState.connectionCompletion = newValue.map { .browser($0) } }
    }

    @State var showOpenClawID = false
    @State var openClawID: OnboardingOpenClawIDModel
    @State var showBrowserGateway = false
    @State var showConnectionEditor = false
    @State var remoteProbeState: RemoteOnboardingProbeState = .idle
    @State var remoteProbeAttemptID: UUID?
    @State var remoteProbeTemporaryRestoreMode: AppState.ConnectionMode?
    @State var remoteAuthIssue: RemoteGatewayAuthIssue?
    @State var suppressRemoteProbeReset = false
    @State var gatewayDiscovery: GatewayDiscoveryModel
    @State var finishState: OnboardingFinishState
    @State var aiSetup = OnboardingAISetupModel()
    @State var configuredGatewayProbe = OnboardingConfiguredGatewayProbe()
    @State var localGatewayProbe: LocalGatewayProbe?
    @State var defaultsToLocalGateway: Bool
    @Bindable var state: AppState
    let initialPage: OnboardingFirstRun.Page
    let initialError: String?
    let systemAgentDefaults: UserDefaults
    let aiSetupRouteIdentityProvider: @MainActor () -> String?
    let gatewaySelectionPersister: @MainActor () -> Bool
    let dashboardHandoffOpener: @MainActor (OnboardingDashboardHandoff) -> Void

    static let windowWidth: CGFloat = 630
    static let windowHeight: CGFloat = 752 // ~+10% to fit full onboarding content
    static let minimumWindowHeight: CGFloat = 520

    let pageWidth: CGFloat = Self.windowWidth
    let welcomePageIndex = 0
    let cliPageIndex = 2
    let aiPageIndex = 3
    let findPageIndex = 4
    let reachabilityPageIndex = 5
    let readyPageIndex = 9

    /// The active page is scrollable on short screens. Taller windows donate all
    /// extra room instead of leaving the content pinned to a fixed canvas.
    static func contentHeight(for windowHeight: CGFloat) -> CGFloat {
        max(0, windowHeight - OnboardingGuideHero.minimumHeight - self.navigationBarHeight - self.pageAreaBottomGap)
    }

    static func contentHeight(forPageArea pageAreaHeight: CGFloat) -> CGFloat {
        max(0, pageAreaHeight - self.pageAreaBottomGap)
    }

    static let navigationBarHeight: CGFloat = 60
    static let pageAreaBottomGap: CGFloat = 12

    static func pageOrder(
        for mode: AppState.ConnectionMode,
        requiresCLIInstall: Bool,
        joinedClaw: Bool = false,
        openClawIDEnabled: Bool = MacOpenClawIDFeature.isEnabled) -> [Int]
    {
        // The welcome page asks where to run. A verified AI connection finishes
        // onboarding, so only flows without that handoff end on the ready page.
        // The OpenClaw ID claw owns its AI setup, which needs operator.admin a member key does
        // not hold; there is no Gateway to find either.
        if mode == .remote, joinedClaw { return [0, 9] }
        return switch mode {
        case .local:
            (requiresCLIInstall ? [0, 2, 3] : [0, 3]) + (openClawIDEnabled ? [5] : [])
        case .remote:
            [0, 4, 3]
        case .unconfigured:
            // "Set up later" has no gateway to hand off to; keep the native
            // ready page so the flow still ends with a visible outcome.
            [0, 9]
        }
    }

    var requiresLocalCLI: Bool {
        self.selectedConnectionMode == .local && GatewayProcessManager.shared.installation != .external
    }

    var selectedConnectionMode: AppState.ConnectionMode {
        self.remoteSetupSelected ? .remote : (self.isConnectionSelectionBlocking ? .local : self.state.connectionMode)
    }

    var isConnectionSelectionBlocking: Bool {
        !self.remoteSetupSelected && self.defaultsToLocalGateway && self.state.connectionMode == .unconfigured
    }

    var pageOrder: [Int] {
        if self.finishState.connectionCompletion != nil { return [0, 4, 9] }
        return Self.pageOrder(
            for: self.selectedConnectionMode,
            requiresCLIInstall: self.requiresLocalCLI && !self.cliInstalled,
            joinedClaw: self.primaryIsJoinedClaw)
    }

    var primaryIsJoinedClaw: Bool {
        MacOpenClawIDJoinCompletion.primaryIsJoinedClaw(
            mode: self.state.connectionMode, remoteUrl: self.state.remoteUrl)
    }

    var pageCount: Int {
        self.pageOrder.count
    }

    /// CLI readiness can remove a page after the initial selection.
    var currentPage: Int {
        get { Self.visiblePageCursor(self.requestedPage, pageCount: self.pageCount) }
        nonmutating set { self.requestedPage = newValue }
    }

    static func visiblePageCursor(_ cursor: Int, pageCount: Int) -> Int {
        min(max(0, cursor), max(0, pageCount - 1))
    }

    static func pageCursor(preserving cursor: Int, from previous: [Int], to next: [Int]) -> Int {
        guard !previous.isEmpty, !next.isEmpty else { return 0 }
        let visible = Self.visiblePageCursor(cursor, pageCount: previous.count)
        for page in previous[visible...] {
            if let index = next.firstIndex(of: page) { return index }
        }
        return next.count - 1
    }

    func preservePageAfterCLIReadiness(wasInstalled: Bool) {
        let previous = Self.pageOrder(
            for: self.selectedConnectionMode,
            requiresCLIInstall: self.requiresLocalCLI && !wasInstalled)
        self.currentPage = Self.pageCursor(preserving: self.requestedPage, from: previous, to: self.pageOrder)
    }

    var activePageIndex: Int {
        self.activePageIndex(for: self.currentPage)
    }

    var buttonTitle: String {
        if self.activePageIndex == self.reachabilityPageIndex { return "Not now" }
        // A passing AI test finishes onboarding itself, so AI setup never offers "Finish".
        let finishes = self.currentPage == self.pageCount - 1 && self.activePageIndex != self.aiPageIndex
        return finishes ? "Finish" : "Next"
    }

    var isCLIBlocking: Bool {
        self.activePageIndex == self.cliPageIndex && !self.cliInstalled
    }

    /// Onboarding must not finish without working inference: the AI page
    /// blocks Next until a candidate passed its live test (config is authored
    /// server-side on that success). "Set up later" on the welcome page
    /// remains the explicit skip path.
    var isAISetupBlocking: Bool {
        Self.shouldBlockAISetup(
            currentPage: self.currentPage,
            pageOrder: self.pageOrder,
            aiPageIndex: self.aiPageIndex,
            connectionMode: self.state.connectionMode,
            connected: self.aiSetup.connected)
    }

    static func shouldBlockAISetup(
        currentPage: Int,
        pageOrder: [Int],
        aiPageIndex: Int,
        connectionMode: AppState.ConnectionMode,
        connected: Bool) -> Bool
    {
        guard connectionMode != .unconfigured,
              !connected,
              let aiPageCursor = pageOrder.firstIndex(of: aiPageIndex)
        else {
            return false
        }
        return currentPage >= aiPageCursor
    }

    var canAdvanceFromFind: Bool {
        self.state.connectionMode == .remote || self.finishState.connectionCompletion != nil
    }

    var canAdvance: Bool {
        !self.isCLIBlocking && !self.isAISetupBlocking && !self.updatingGatewayHosting &&
            (self.activePageIndex != self.findPageIndex || self.canAdvanceFromFind)
    }

    var findPageAdvanceDecision: RemoteGatewayAdvanceDecision {
        if self.finishState.connectionCompletion != nil {
            return RemoteGatewayAdvanceDecision(canAdvance: true, shouldProbe: false)
        }
        return Self.remoteGatewayAdvanceDecision(
            connectionMode: self.state.connectionMode,
            activePageIndex: self.findPageIndex,
            connectionPageIndex: self.findPageIndex,
            authIssue: self.remoteAuthIssue,
            probeState: self.remoteProbeState,
            input: self.remoteGatewayProbeInput)
    }

    static func remoteGatewayAdvanceDecision(
        connectionMode: AppState.ConnectionMode,
        activePageIndex: Int,
        connectionPageIndex: Int,
        authIssue: RemoteGatewayAuthIssue?,
        probeState: RemoteOnboardingProbeState,
        input: RemoteGatewayProbeInput) -> RemoteGatewayAdvanceDecision
    {
        guard connectionMode == .remote, activePageIndex == connectionPageIndex else {
            return RemoteGatewayAdvanceDecision(canAdvance: true, shouldProbe: false)
        }
        guard authIssue == nil else {
            return RemoteGatewayAdvanceDecision(canAdvance: false, shouldProbe: true)
        }
        switch probeState {
        case let .ok(verifiedInput, _) where verifiedInput == input:
            return RemoteGatewayAdvanceDecision(canAdvance: true, shouldProbe: false)
        case let .checking(checkingInput) where checkingInput == input:
            return RemoteGatewayAdvanceDecision(canAdvance: false, shouldProbe: false)
        case .idle, .checking, .ok, .failed:
            return RemoteGatewayAdvanceDecision(canAdvance: false, shouldProbe: true)
        }
    }

    struct LocalGatewayProbe: Equatable {
        let subtitle: String

        init(
            port: Int,
            pid: Int32,
            command: String,
            profile: AppProfile,
            managedServicePID: Int32?)
        {
            let expectedTokens = ["node", "openclaw", "tsx", "pnpm", "bun"]
            let looksLikeGateway = expectedTokens.contains { command.lowercased().contains($0) }
            let process = command.isEmpty ? "" : " (\(command) pid \(pid))"
            guard GatewayProcessManager.profileAllowsExistingGatewayAttachment(
                profile: profile,
                listenerPID: pid,
                managedServicePID: managedServicePID)
            else {
                let profile = profile.name.map { " for profile \($0)" } ?? ""
                self.subtitle = "Port \(port) already in use\(process). Choose a different Gateway port\(profile)."
                return
            }
            // Name the outcome for an OpenClaw listener, not its process name or PID.
            self.subtitle = looksLikeGateway
                ? "OpenClaw is already running here. Setup will use it."
                : "Port \(port) already in use\(process). Will attach."
        }
    }

    init(
        initialPage: OnboardingFirstRun.Page = .welcome,
        initialError: String? = nil,
        state: AppState = AppStateStore.shared,
        openClawIDService: any OnboardingOpenClawIDService = OnboardingOpenClawIDSignInService(),
        // Nearby lists other computers; "On this Mac" already covers this Mac's own Gateway.
        discoveryModel: GatewayDiscoveryModel = GatewayDiscoveryModel(
            localDisplayName: InstanceIdentity.displayName),
        aiSetupGateway: GatewayConnection = .shared,
        systemAgentDefaults: UserDefaults = AppDefaults.standard,
        aiSetupRouteIdentityProvider: (@MainActor () -> String?)? = nil,
        configuredGatewayProbeTimeoutMs: Double = 15000,
        gatewaySelectionPersister: (@MainActor () -> Bool)? = nil,
        dashboardHandoffOpener: @escaping @MainActor (OnboardingDashboardHandoff) -> Void = {
            switch $0 {
            case .welcome: AppNavigationActions.openFirstRunChat()
            case .chat: AppNavigationActions.openChat(focusComposer: true)
            case .custodianOnboarding: AppNavigationActions.openDashboardOnboarding()
            case .dashboard: AppNavigationActions.openDashboard()
            }
        })
    {
        self.initialPage = initialPage
        self.initialError = initialError
        self.state = state
        let finishState = OnboardingFinishState()
        _finishState = State(initialValue: finishState)
        _openClawID = State(initialValue: OnboardingOpenClawIDModel(
            service: openClawIDService,
            onNodeConnected: { finishState.connectionCompletion = .node($0) }))
        self.systemAgentDefaults = systemAgentDefaults
        let routeIdentityProvider = aiSetupRouteIdentityProvider ?? {
            OnboardingSystemAgentResumeStore.selectedRouteIdentity(state: state)
        }
        self.aiSetupRouteIdentityProvider = routeIdentityProvider
        self.gatewaySelectionPersister = gatewaySelectionPersister ?? {
            state.syncGatewayConfigNow()
        }
        self.dashboardHandoffOpener = dashboardHandoffOpener
        _defaultsToLocalGateway = State(
            initialValue: !state.onboardingSeen && state.connectionMode == .unconfigured)
        _gatewayDiscovery = State(initialValue: discoveryModel)
        _aiSetup = State(initialValue: OnboardingAISetupModel(
            gateway: aiSetupGateway,
            defaults: systemAgentDefaults,
            routeIdentityProvider: routeIdentityProvider,
            connectionModeProvider: { state.connectionMode }))
        _configuredGatewayProbe = State(
            initialValue: OnboardingConfiguredGatewayProbe(
                gateway: aiSetupGateway,
                timeoutMs: configuredGatewayProbeTimeoutMs))
    }
}
