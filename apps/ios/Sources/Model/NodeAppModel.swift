import Combine
import CoreLocation
import Observation
import OpenClawChatUI
import OpenClawKit
import OpenClawProtocol
import os
import Security
import SwiftUI
import UIKit
import UserNotifications

private let clientDatabaseLogger = Logger(
    subsystem: "ai.openclawfoundation.app",
    category: "ClientDatabases")

extension OpenClawSelectableAgentRoster {
    fileprivate var isConfirmed: Bool {
        if case .confirmed = self { return true }
        return false
    }

    fileprivate var owner: (profileID: String?, credentialBinding: String?)? {
        switch self {
        case let .confirmed(profileID, binding, _): (profileID, binding)
        case let .connectionLocal(profileID, binding, _): (profileID, binding)
        case .retired: nil
        }
    }
}

private struct WatchChatPreview {
    var items: [OpenClawWatchChatItem]
    var status: OpenClawWatchAppStatus?
    var statusText: String?
}

private struct ChatSessionPreview {
    let gatewayID: String?
    let entry: OpenClawChatSessionEntry
}

private struct ExecApprovalGatewayEventPayload: Decodable {
    var id: String
}

private struct ApprovalInboxDiscovery: Decodable {
    struct Request: Decodable {
        let sessionKey: String?
        let agentId: String?
    }

    let id: String
    let approvalKind: String?
    let request: Request
    let createdAtMs: Double
    let expiresAtMs: Double
}

private protocol ExecApprovalTerminalSnapshot {
    var id: String { get }
    var urlpath: String { get }
    var createdatms: Int { get }
    var expiresatms: Int { get }
    var presentation: ApprovalPresentation { get }
    var resolvedatms: Int { get }
}

extension AllowedApprovalSnapshot: ExecApprovalTerminalSnapshot {}
extension DeniedApprovalSnapshot: ExecApprovalTerminalSnapshot {}
extension ExpiredApprovalSnapshot: ExecApprovalTerminalSnapshot {}
extension CancelledApprovalSnapshot: ExecApprovalTerminalSnapshot {}

private enum IOSDeepLinkAgentPolicy {
    static let maxMessageChars = 20000
    static let maxConfirmChars = 240
}

private enum TalkCapturePreparationOwner {
    case remotePushToTalk(epoch: UInt64)
    case chatDictation(epoch: UInt64)
}

enum GatewaySessionRole {
    case node
    case `operator`
}

/// Node sessions carry the Gateway host and, once resolved, the socket's remote address;
/// operator sessions carry whether they hold `operator.admin`.
struct GatewaySessionInfo: Equatable {
    var serverName: String?
    var remoteAddress: String?
    var supportsAgentFinished = false
    var hasAdminScope = false
    var roleAllowsAdmin: Bool?
    var profileID: String?
}

enum GatewaySessionPhase: Equatable {
    /// Not attempting: no route, background-suspended, or stopped.
    case idle
    /// An attempt is in flight, the socket dropped, or a non-pausing failure is being retried.
    /// `reconnect` is false only for the first attempt after a stop or a new connect.
    case connecting(reconnect: Bool)
    case connected(GatewaySessionInfo)
    case paused(GatewayConnectionProblem)

    var connectedInfo: GatewaySessionInfo? {
        guard case let .connected(info) = self else { return nil }
        return info
    }

    var pausedProblem: GatewayConnectionProblem? {
        guard case let .paused(problem) = self else { return nil }
        return problem
    }

    func applying(_ event: GatewaySessionEvent) -> GatewaySessionPhase {
        if case let .addressResolved(address) = event, var info = self.connectedInfo {
            info.remoteAddress = address
            return .connected(info)
        }
        return switch (self, event) {
        case let (_, .connected(info)):
            .connected(info)
        case (.paused, _):
            self
        case (_, .addressResolved), (.idle, .dropped), (.connecting, .attemptStarted):
            self
        case let (_, .failed(problem?)) where problem.pauseReconnect || problem.needsPairingApproval:
            .paused(problem)
        case (.idle, .attemptStarted):
            .connecting(reconnect: false)
        case (_, .attemptStarted), (_, .dropped), (_, .failed):
            .connecting(reconnect: true)
        case (_, .stopped):
            .idle
        }
    }
}

enum GatewaySessionEvent {
    case attemptStarted
    case connected(GatewaySessionInfo)
    case addressResolved(String)
    case dropped
    case failed(GatewayConnectionProblem?)
    case stopped
}

struct GatewayPairingRetry {
    private var deadline: ContinuousClock.Instant?
    private var lastAttempt: ContinuousClock.Instant?

    mutating func isDue(active: Bool, now: ContinuousClock.Instant) -> Bool {
        guard active else {
            self.deadline = nil
            return false
        }
        let cooldown = self.lastAttempt?.advanced(by: .seconds(6)) ?? now
        let due = self.deadline ?? max(now.advanced(by: .seconds(2)), cooldown)
        guard now >= due else {
            self.deadline = due
            return false
        }
        self.deadline = nil
        self.lastAttempt = now
        return true
    }
}

struct GatewayConnection: Equatable {
    var node = GatewaySessionPhase.idle
    var `operator` = GatewaySessionPhase.idle

    var isPaused: Bool {
        self.pausedProblem != nil
    }

    var pausedProblem: GatewayConnectionProblem? {
        self.node.pausedProblem ?? self.operator.pausedProblem
    }

    var allowsOperatorReconnect: Bool {
        self.operator.pausedProblem == nil && self.node.pausedProblem?.kind == .pairingRoleUpgradeRequired
    }

    var isPausedOnlyForPairing: Bool {
        let problems = [self.node.pausedProblem, self.operator.pausedProblem].compactMap(\.self)
        return !problems.isEmpty && problems.allSatisfy {
            $0.needsPairingApproval && $0.kind != .deviceTokenScopeMismatch
        }
    }
}

@MainActor
final class OperatorDrafts {
    var automations: [AutomationFormDraft.Key: (original: AutomationFormDraft, draft: AutomationFormDraft)] = [:]
}

@MainActor
@Observable
final class NodeAppModel {
    struct AgentDeepLinkPrompt: Identifiable, Equatable {
        let id: String
        let messagePreview: String
        let urlPreview: String
        let request: AgentDeepLink
    }

    struct ExecApprovalPrompt: Identifiable, Equatable, Codable {
        let id: String
        let kind: String?
        let gatewayStableID: String
        fileprivate(set) var commandText: String
        fileprivate(set) var commandPreview: String?
        fileprivate(set) var warningText: String?
        let allowedDecisions: [String]
        fileprivate(set) var host: String?
        fileprivate(set) var nodeId: String?
        fileprivate(set) var agentId: String?
        let expiresAtMs: Int64?
        fileprivate(set) var descriptionText: String?
        fileprivate(set) var detailText: String?
        fileprivate(set) var pluginId: String?
        fileprivate(set) var toolName: String?
        fileprivate(set) var pluginSeverity: String?
        fileprivate(set) var scope: ExecApprovalScope?
        // Discovery provenance is transient: cached approvals must rediscover their
        // source under the current operator before contributing session attention.
        var attentionSource: ApprovalAttentionSource?
        var createdAtMs: Double?

        private enum CodingKeys: String, CodingKey {
            case id, kind, gatewayStableID, commandText, commandPreview, warningText
            case allowedDecisions, host, nodeId, agentId, expiresAtMs
            case descriptionText, pluginId, toolName, pluginSeverity, scope
        }

        var allowsAllowOnce: Bool {
            self.allowedDecisions.contains(ApprovalDecision.allowOnce.rawValue)
        }

        var allowsAllowAlways: Bool {
            self.allowedDecisions.contains(ApprovalDecision.allowAlways.rawValue)
        }

        var allowsDeny: Bool {
            self.allowedDecisions.contains(ApprovalDecision.deny.rawValue)
        }

        /// The chat card answers once; a permanent rule takes the extra step of the review.
        var cardDecisions: [ApprovalDecision] {
            [.deny, .allowOnce].filter { self.allowedDecisions.contains($0.rawValue) }
        }

        var reviewDecisions: [ApprovalDecision] {
            [.deny, .allowAlways, .allowOnce].filter { self.allowedDecisions.contains($0.rawValue) }
        }

        func matches(approvalID: String, gatewayStableID: String) -> Bool {
            ExecApprovalIdentifier.matches(self.id, approvalID) &&
                GatewayStableIdentifier.matches(self.gatewayStableID, gatewayStableID)
        }
    }

    struct ApprovalAttentionSource: Equatable {
        let sessionKey: String?
        let agentID: String?
        let createdAtMs: Double
        let authorityGeneration: UInt64
    }

    struct ExecApprovalInboxKey: Hashable, Sendable {
        let approvalID: ExecApprovalIdentifier.Key
        let gatewayID: GatewayStableIdentifier.Key
    }

    struct ExecApprovalInboxItem: Identifiable, Equatable {
        let id: ExecApprovalInboxKey
        let prompt: ExecApprovalPrompt
    }

    enum ExecApprovalOutcomeTone: Equatable {
        case success
        case danger
        case warning
        case neutral
    }

    struct ExecApprovalOutcome: Equatable {
        let text: String
        let tone: ExecApprovalOutcomeTone
    }

    struct NotificationPermissionGuidancePrompt: Identifiable, Equatable {
        let id = UUID()
        let approvalId: String
    }

    private struct ExecApprovalPushKey: Hashable {
        let approvalID: ExecApprovalIdentifier.Key
        let gatewayDeviceID: GatewayStableIdentifier.Key?
        let kind: ApprovalKind
    }

    private struct PersistedExecApprovalReadback: Codable, Equatable {
        let approvalId: String
        let gatewayStableID: String
    }

    private struct PersistedExecApprovalUncertainty: Codable, Equatable {
        let approvalId: String
        let gatewayStableID: String
        let message: String
    }

    private struct ExecApprovalResolutionAttempt: Equatable {
        let key: ExecApprovalInboxKey
        let token: UUID
    }

    private struct ExecApprovalResolutionAttemptState {
        let token: UUID
        var writeInFlight: Bool
    }

    private struct ExecApprovalUncertaintyState {
        let token: UUID
        let message: String
    }

    private struct ExecApprovalReadbackFence {
        let key: ExecApprovalInboxKey
        let uncertaintyToken: UUID?
    }

    private enum ExecApprovalResolutionOutcome {
        case resolved(ExecApprovalTerminalResult, applied: Bool)
        case pendingRetry(message: String)
        case stale
        case uncertain(message: String)
        case failed(message: String)
    }

    private struct LegacyExecApprovalGetResult: Decodable {
        let id: String
        let commandText: String
        let commandPreview: String?
        let warningText: String?
        let allowedDecisions: [String]
        let host: String?
        let nodeId: String?
        let agentId: String?
        let expiresAtMs: Int64?
    }

    private enum ExecApprovalRPCFamily: Equatable {
        case unified
        case legacy
        case unavailable
    }

    private struct ExecApprovalTerminalResult {
        let id: String
        let kind: ApprovalKind
        let verdict: ExecApprovalTerminalVerdict
        let resolvedAtMs: Int64
    }

    private enum ExecApprovalTerminalEvidence {
        case observed
        case appliedHere(ExecApprovalTerminalResult)
    }

    private enum ExecApprovalTerminalSource: Equatable {
        case iphone
        case anotherReviewer
        case gateway

        var watchSource: String {
            switch self {
            case .iphone: "iphone"
            case .anotherReviewer: "another-reviewer"
            case .gateway: "gateway"
            }
        }
    }

    private enum ExecApprovalTerminalVerdict {
        case decided(ApprovalDecision)
        case expired
        case cancelled
        case resolvedUnknown

        var status: String {
            switch self {
            case .decided(.allowOnce), .decided(.allowAlways):
                "allowed"
            case .decided(.deny):
                "denied"
            case .expired:
                "expired"
            case .cancelled:
                "cancelled"
            case .resolvedUnknown:
                "resolved"
            }
        }

        var decision: String? {
            switch self {
            case let .decided(decision):
                decision.rawValue
            case .expired, .cancelled, .resolvedUnknown:
                nil
            }
        }
    }

    private struct GatewaySessionRouteContext {
        let session: GatewayNodeSession
        let route: GatewayNodeSessionRoute
        let gatewayStableID: String
        let routeGeneration: UInt64
    }

    private enum ExecApprovalPushRouteValidation {
        case validated(GatewaySessionRouteContext)
        case unavailable
        case mismatchedOwner
    }

    private struct PersistedWatchExecApprovalBridgeState: Codable {
        var approvals: [ExecApprovalPrompt]
        var pendingApprovalReadbacks: [PersistedExecApprovalReadback]?
        var approvalUncertainties: [PersistedExecApprovalUncertainty]?
        var pendingApprovalPushes: [ApprovalNotificationPrompt]?
        var pendingResolvedPushes: [ApprovalNotificationPrompt]?
        var pendingResolutions: [WatchExecApprovalResolveEvent]?
    }

    private let deepLinkLogger = Logger(subsystem: "ai.openclawfoundation.app", category: "DeepLink")
    private nonisolated static let agentRequestNodeEventTimeoutSeconds = 8
    private nonisolated static let execApprovalNotificationGuidanceSuppressedKey =
        "notifications.execApprovalGuidance.suppressed"
    private let pushWakeLogger = Logger(subsystem: "ai.openclawfoundation.app", category: "PushWake")
    private let pendingActionLogger = Logger(subsystem: "ai.openclawfoundation.app", category: "PendingAction")
    private let locationWakeLogger = Logger(subsystem: "ai.openclawfoundation.app", category: "LocationWake")
    private let watchExecApprovalLogger = Logger(subsystem: "ai.openclawfoundation.app", category: "WatchExecApproval")
    private let execApprovalNotificationLogger = Logger(
        subsystem: "ai.openclawfoundation.app",
        category: "ExecApprovalNotification")
    private enum AuxiliaryAudioCapture: Equatable {
        case cameraClip
        case screenRecording
    }

    private(set) var isSceneActive = false
    var isBackgrounded: Bool = false
    private let camera: any CameraServicing
    private(set) var preferredCameraFacing: OpenClawCameraFacing
    private let screenRecorder: any ScreenRecordingServicing
    /// Preconnect work before a route commits; session phases own every state after it.
    private(set) var gatewayConnectionProgress: GatewayConnectionProgress?
    /// Free-form result of a one-off action (a failed save, a reset). Nothing parses it, and a new
    /// notice ends any preconnect progress. Session condition text derives from `connection`.
    var gatewayStatusText: String? {
        didSet {
            self.gatewayConnectionProgress = nil
        }
    }

    var nodeStatusText: String {
        GatewayStatusBuilder.statusText(self.connection.node)
    }

    var operatorStatusText: String {
        GatewayStatusBuilder.statusText(self.connection.operator)
    }

    private(set) var isAppleReviewDemoModeEnabled: Bool = false
    private(set) var isScreenshotFixtureModeEnabled: Bool = false
    var isOperatorGatewayConnected: Bool {
        self.operatorConnected
    }

    private(set) var isDesktopObserveAvailable: Bool = false

    /// Privileged requests must notice authority loss even if UI observation coalesces a reconnect.
    private(set) var operatorAuthorityGeneration: UInt64 = 0

    @ObservationIgnored private var savedDrafts: (
        gateway: GatewayStableIdentifier.Key,
        profile: String?,
        drafts: OperatorDrafts)?

    var operatorDrafts: OperatorDrafts? {
        guard let info = self.connection.operator.connectedInfo,
              let owner = GatewayStableIdentifier.key(self.chatTranscriptCacheGatewayID) else { return nil }
        if let saved = self.savedDrafts, saved.gateway == owner, saved.profile == info.profileID {
            return saved.drafts
        }
        let drafts = OperatorDrafts()
        self.savedDrafts = (owner, info.profileID, drafts)
        return drafts
    }

    /// Each session's condition on the focused Gateway. Live transitions go through `apply`; only
    /// resume, connect and disconnect resets, and local fixtures assign it directly.
    private(set) var connection = GatewayConnection() {
        didSet { self.operatorConnectionDidChange(from: oldValue.operator.connectedInfo) }
    }

    var hasOperatorAdminScope: Bool {
        self.connection.operator.connectedInfo?.hasAdminScope == true
    }

    var gatewayConnected: Bool {
        self.connection.node.connectedInfo != nil
    }

    private var operatorConnected: Bool {
        self.connection.operator.connectedInfo != nil
    }

    var gatewayServerName: String? {
        self.connection.node.connectedInfo?.serverName
    }

    var gatewayRemoteAddress: String? {
        self.connection.node.connectedInfo?.remoteAddress
    }

    var connectedGatewayID: String? {
        didSet {
            if GatewayStableIdentifier.key(oldValue ?? self.savedChatGatewayKey?.rawValue) !=
                GatewayStableIdentifier.key(self.connectedGatewayID ?? self.savedChatGatewayKey?.rawValue)
            {
                self.invalidateChatSessionRoutingRestore()
            }
        }
    }

    /// Whether the app may reconnect on its own. Written by user connect/disconnect, fixtures,
    /// and target review or ingress retirement; pauses live in the session phases.
    private enum GatewayReconnectDisposition {
        case allowed
        case suspended
        case explicitlyDisconnected
    }

    private var reconnectDisposition: GatewayReconnectDisposition = .allowed

    private var reconnectAllowed: Bool {
        self.reconnectDisposition == .allowed
    }

    var shouldRescheduleBackgroundWakeRefresh: Bool {
        self.reconnectDisposition != .explicitlyDisconnected
    }

    /// Rate limits and rejected credentials are per device, so either session's pause stops both
    /// reconnect loops and every automatic reconnect.
    var canAutoReconnect: Bool {
        self.routeAllowsReconnect && !self.connection.isPaused
    }

    private var routeAllowsReconnect: Bool {
        self.reconnectAllowed && self.gatewayPreconnectProblem?.problem.pauseReconnect != true
    }

    private(set) var lastGatewayProblem: GatewayConnectionProblem?

    /// A session's pause drives retry. lastGatewayProblem may outlive it so the UI keeps the previous
    /// failure readable while an explicit reconnect starts a fresh attempt.
    private var nodeGatewayProblem: GatewayConnectionProblem? {
        self.connection.node.pausedProblem
    }

    private var operatorGatewayProblem: GatewayConnectionProblem? {
        self.connection.operator.pausedProblem
    }

    private var gatewayPreconnectProblem: (stableID: String, problem: GatewayConnectionProblem)?
    var gatewayDisplayStatusText: String {
        GatewayStatusBuilder.source(for: self.connection.node, appModel: self).statusText
    }

    var gatewayProblemForToast: GatewayConnectionProblem? {
        guard let problem = self.lastGatewayProblem else { return nil }
        // Keep transient network failures in Settings while the operator route is live,
        // including display history retained after reconnect clears the live problems.
        if self.operatorConnected, problem.isUnreachable {
            return nil
        }
        return problem
    }

    /// The last approval answer failed only because the operator connection was down. The chat's
    /// status strip carries that ("Can’t reach …"), so the approval card does not repeat it.
    var pendingExecApprovalFailedUnreachable: Bool {
        self.pendingExecApprovalPromptErrorText == Self.execApprovalUnreachableMessage
    }

    static let execApprovalUnreachableMessage = "OpenClaw couldn't connect to the gateway operator session."

    private var mainSessionBaseKey: String = "main"
    /// The sidebar roster the share sheet's destinations come from, and the pending coalesced write.
    var shareDestinationRows: [OpenClawChatSessionEntry] = []
    var shareDestinationsPublishTask: Task<Void, Never>?
    var lastPublishedShareDestinations: ShareRecentDestinations?
    var shareDestinationStore: ShareDestinationStore? = ShareDestinationStore.shared
    private var gatewaySessionScope: String?
    @ObservationIgnored private var chatSessionRoutingGatewayKey: GatewayStableIdentifier.Key?
    var gatewayAccentColorHex: String?
    // A bare key alone cannot identify its agent when switching back to a gateway.
    // Remember only the tapped row, never a Home preference or an access grant.
    private struct BareRowFocus {
        let sessionKey: String
        let agentID: String
        var profileID: String?
        var binding: String?
    }

    @ObservationIgnored private var bareRowFocus: [GatewayStableIdentifier.Key: BareRowFocus] = [:]
    private var explicitChatFocus: (ownerID: String, rowAgentID: String?, pendingProfileID: String?)?
    private var focusedChatSessionKey: String? {
        didSet { self.explicitChatFocus = nil }
    }

    private var chatSessionPreview: ChatSessionPreview?
    var selectedAgentId: String?
    /// The app's one toast. Views post through the environment; model code posts here.
    let toasts = OpenClawToastPresenter(assistiveTechnologyRunning: {
        UIAccessibility.isVoiceOverRunning || UIAccessibility.isSwitchControlRunning
    })
    var gatewayDefaultAgentId: String?
    private var reconnectRoster: [AgentSummary]?
    @ObservationIgnored private var liveHomeRetryRoster: OpenClawChatLiveHomeRoster? {
        willSet { self.liveHomeRetryRoster?.invalidateRetries() }
    }

    private var gatewayAgentRoster: [AgentSummary]? {
        willSet { self.liveHomeRetryRoster = nil }
    }

    private enum OfflineAgentAccess {
        case legacy
        case existingHome(agentID: String?, binding: String?)
        case needsRoster
    }

    @ObservationIgnored private var pendingRosterRetirements: Set<GatewayStableIdentifier.Key> = []
    private var offlineAgentAccess: OfflineAgentAccess = .legacy

    private struct PausedChatRoute {
        let gateway: GatewayStableIdentifier.Key
        var profileID: String?
        let binding: String?
        let home: String?
        var saveFailed: Bool
    }

    private var pausedChatRoute: PausedChatRoute?
    var failedToSaveAgentRoster: Bool {
        self.pausedChatRoute?.saveFailed == true
    }

    private var gatewayAgentRosterLoadFailed = false
    private var isRefreshingAgentRoster = false
    @ObservationIgnored private var admittedRosterBinding: String?
    @ObservationIgnored private var deferredRosterFocus: (gateway: GatewayStableIdentifier.Key, key: String)?
    @ObservationIgnored private var rosterRequiresReconnection = false
    @ObservationIgnored private var rosterRefreshGeneration: UInt64 = 0
    private(set) var isRetryingGatewayAgentRoster = false

    var showsGatewayAgentRosterRetry: Bool {
        guard self.operatorConnected else { return self.failedToSaveAgentRoster }
        return self.gatewayAgentRosterLoadFailed || self.pausedChatRoute != nil ||
            self.explicitChatFocus?.pendingProfileID != nil
    }

    var gatewayAgents: [AgentSummary] {
        get { self.gatewayAgentRoster ?? [] }
        set { self.gatewayAgentRoster = newValue }
    }

    var selectableGatewayAgents: [AgentSummary]? {
        self.gatewayAgentRoster?.filter(\.isSelectableAgent)
    }

    /// A successful empty list supersedes stale cached portraits, even offline.
    var lastKnownSelectableAgents: [AgentSummary]? {
        self.selectableGatewayAgents ?? self.reconnectRoster
    }

    var openChatRequestID: Int = 0
    @ObservationIgnored private var consumedOpenChatRequestID: Int = 0
    private(set) var pendingLiveVoiceStart = false
    var dashboardNavigationRequestID: Int = 0
    @ObservationIgnored private var consumedDashboardNavigationRequestID: Int = 0
    var gatewaySetupRequestID: Int = 0
    private(set) var pendingAgentDeepLinkPrompt: AgentDeepLinkPrompt?
    private var pendingGatewaySetupLink: GatewayConnectDeepLink?
    private(set) var approvalInboxNavigationRequestID = 0
    private(set) var pendingExecApprovalPrompt: ExecApprovalPrompt?
    private(set) var pendingExecApprovalPromptResolving: Bool = false
    private(set) var pendingExecApprovalPromptErrorText: String?
    // A canonical applied:false winner keeps the prompt visible but freezes its actions.
    private(set) var pendingExecApprovalPromptOutcome: ExecApprovalOutcome?
    var pendingExecApprovalPromptResolvedText: String? {
        self.pendingExecApprovalPromptOutcome?.text
    }

    var pendingExecApprovalInboxItems: [ExecApprovalInboxItem] {
        self.execApprovalInboxPromptsByKey.compactMap { key, prompt in
            guard self.terminalExecApprovals[key] == nil,
                  prompt.expiresAtMs.map({ $0 > Int64(Date().timeIntervalSince1970 * 1000) }) != false
            else { return nil }
            return ExecApprovalInboxItem(id: key, prompt: prompt)
        }.sorted { lhs, rhs in
            let lhsExpires = lhs.prompt.expiresAtMs ?? Int64.max
            let rhsExpires = rhs.prompt.expiresAtMs ?? Int64.max
            if lhsExpires != rhsExpires {
                return lhsExpires < rhsExpires
            }
            if lhs.id.gatewayID != rhs.id.gatewayID {
                return GatewayStableIdentifier.sortsBefore(
                    lhs.prompt.gatewayStableID,
                    rhs.prompt.gatewayStableID)
            }
            return ExecApprovalIdentifier.sortsBefore(lhs.prompt.id, rhs.prompt.id)
        }
    }

    var pendingExecApprovalCount: Int {
        self.pendingExecApprovalInboxItems.count
    }

    var pendingApprovalAttentionRequests: [OpenClawChatAttentionRequest] {
        if self.isLocalChatFixtureEnabled, ScreenshotFixtureMode.sessionStatesEnabled {
            return ScreenshotFixtureMode.sessionStateApprovals()
        }
        return self.pendingExecApprovalInboxItems.compactMap { item in
            let prompt = item.prompt
            guard let source = self.currentApprovalSource(for: prompt),
                  let expiresAtMs = prompt.expiresAtMs
            else { return nil }
            return OpenClawChatAttentionRequest(
                id: prompt.id,
                kind: .approval,
                sessionKey: source.sessionKey,
                agentID: source.agentID ?? prompt.agentId,
                createdAtMs: source.createdAtMs,
                expiresAtMs: Double(expiresAtMs),
                preview: prompt.kind == ApprovalKind.exec.rawValue
                    ? prompt.commandPreview ?? prompt.commandText
                    : [prompt.commandText, prompt.descriptionText].compactMap(\.self).joined(separator: "\n\n"),
                ownerID: Data(prompt.gatewayStableID.utf8).base64EncodedString() + ":\(source.authorityGeneration)")
        }
    }

    func approvalTargetsSession(
        sourceSessionKey: String?,
        sourceAgentID: String?,
        sessionKey: String,
        agentID: String?) -> Bool
    {
        guard let sourceSessionKey else { return false }
        return ChatSessionSidebarModel.attentionSourceMatchesSession(
            source: sourceSessionKey,
            sourceAgentID: sourceAgentID,
            sessionKey: sessionKey,
            mainSessionKey: self.mainSessionKey,
            agentID: agentID,
            sessionRoutingContract: self.chatSessionRoutingContract)
    }

    func pendingApproval(forSession sessionKey: String, agentID: String?) -> ExecApprovalInboxItem? {
        self.pendingExecApprovalInboxItems.first { item in
            guard let source = self.currentApprovalSource(for: item.prompt) else { return false }
            return self.approvalTargetsSession(
                sourceSessionKey: source.sessionKey,
                sourceAgentID: source.agentID ?? item.prompt.agentId,
                sessionKey: sessionKey,
                agentID: agentID)
        }
    }

    func currentApprovalSource(for prompt: ExecApprovalPrompt) -> ApprovalAttentionSource? {
        guard self.isExecApprovalPromptCurrent(prompt),
              let source = prompt.attentionSource,
              source.authorityGeneration == self.operatorAuthorityGeneration
        else { return nil }
        return source
    }

    /// An uncertain resolution keeps approval actions frozen, but the reviewer can
    /// still leave the request while canonical readback is unavailable.
    var pendingExecApprovalPromptCanDismiss: Bool {
        !self.pendingExecApprovalPromptResolving || self.pendingExecApprovalPromptErrorText != nil
    }

    private var pendingExecApprovalPromptRequestGeneration: Int = 0
    private var pendingExecApprovalPromptSurfaceGeneration: UInt64 = 0
    private(set) var pendingNotificationPermissionGuidancePrompt: NotificationPermissionGuidancePrompt?
    private var queuedAgentDeepLinkPrompt: AgentDeepLinkPrompt?
    private var lastAgentDeepLinkPromptAt: Date = .distantPast
    @ObservationIgnored private var queuedAgentDeepLinkPromptTask: Task<Void, Never>?

    /// Primary "node" connection: used for device capabilities and node.invoke requests.
    private let nodeGateway = GatewayNodeSession()
    // Secondary "operator" connection: used for chat/talk/config/voicewake requests.
    private let operatorGateway: GatewayNodeSession
    private var nodeGatewayTask: Task<Void, Never>?
    @ObservationIgnored private var nodeApprovalTask: Task<Void, Never>?
    @ObservationIgnored private var nodeHostStatsTask: Task<Void, Never>?
    private var operatorGatewayTask: Task<Void, Never>?
    @ObservationIgnored private var gatewaySessionResetTask: Task<Void, Never>?
    @ObservationIgnored private var gatewaySessionResetGeneration: UInt64 = 0
    @ObservationIgnored private var gatewayRouteGeneration: UInt64 = 0
    @ObservationIgnored private var operatorTalkConnectionGeneration: UInt64 = 0
    @ObservationIgnored private var operatorTalkHydrationGeneration: UInt64?
    private(set) var gatewayConnectGeneration: UInt64 = 0
    /// Socket, foreground and wake reconnects keep their attempt's generation, so they must not
    /// override an "Auto-connect on launch" choice the user made after the attempt connected.
    @ObservationIgnored private var autoConnectEnabledGeneration: UInt64?
    private var forceOperatorTalkPermissionUpgradeRequest = false
    @ObservationIgnored private var talkPermissionUpgradeTask: Task<Void, Never>?
    @ObservationIgnored private var talkPermissionUpgradeReconnectTask: Task<Void, Never>?
    private var talkPermissionUpgradeReconnectGeneration: UInt64 = 0
    private var lastTalkPermissionReconnectAttemptAt: Date?
    private var operatorEventTask: Task<Void, Never>?
    private let notificationCenter: NotificationCentering
    let voiceWake = VoiceWakeManager()
    let voiceNoteRecorder: OpenClawVoiceNoteRecorder
    let talkMode: TalkModeManager
    private(set) var locationAuthorizationSnapshot = LocationAuthorizationSnapshot.undetermined
    /// Observed by gateway registration; refreshed on activation because these statuses post no changes.
    private(set) var mediaAuthorizationSnapshot: MediaAuthorizationSnapshot
    @ObservationIgnored private let mediaAuthorizationProvider: @MainActor () -> MediaAuthorizationSnapshot
    private let locationService: any LocationServicing
    private let deviceStatusService: any DeviceStatusServicing
    private let photosService: any PhotosServicing
    private let contactsService: any ContactsServicing
    private let calendarService: any CalendarServicing
    private let remindersService: any RemindersServicing
    private let motionService: any MotionServicing
    private let healthSummaryService: any HealthSummaryServicing
    private let watchMessagingService: any WatchMessagingServicing
    #if DEBUG
    @ObservationIgnored var testAgentRequestHandler: ((AgentDeepLink) async throws -> Void)?
    @ObservationIgnored var testTalkCapturePreparationHandler: (() async -> Void)?
    @ObservationIgnored var testTalkCaptureStartedHandler: (() async -> Void)?
    @ObservationIgnored var testChatSessionRoutingRestoreHandler: (() async -> Void)?
    @ObservationIgnored var testChatSessionRoutingRestoreRequestHandler: (() -> Void)?
    @ObservationIgnored private var testExecApprovalPromptFetchHandler:
        ((String, String) async -> ExecApprovalPromptFetchOutcome)?
    @ObservationIgnored private var testApprovalInboxListHandler: ((String) async throws -> Data)?
    @ObservationIgnored private var testExecApprovalResolutionHandler:
        ((String, ApprovalKind, String, String) async -> ExecApprovalResolutionOutcome)?
    @ObservationIgnored private var testExecApprovalResolutionReconcilesUnknownAck = false
    #endif
    private var pttVoiceWakeLeaseCaptureId: String?
    private var chatDictationCaptureId: String?
    var talkPttCommandEpoch: UInt64 = 0
    private var chatDictationCommandEpoch: UInt64 = 0
    private(set) var isChatDictationPending = false
    private var talkPreparationInFlight = false
    private var auxiliaryAudioCapture: AuxiliaryAudioCapture?
    private var foregroundCaptureCancellations: [UUID: @MainActor () -> Void] = [:]
    var talkPreparationWaiters: [(id: UUID, continuation: CheckedContinuation<Bool, Never>)] = []
    private var backgroundTalkKeptActive = false
    private var backgroundedAt: Date?
    @ObservationIgnored private var isEnteringForeground = false

    private struct ForegroundGatewayRecovery {
        let routeGeneration: UInt64
        var connectGeneration: UInt64
        var probedRoute: GatewayNodeSessionRoute?
    }

    @ObservationIgnored private var pendingForegroundRecovery: ForegroundGatewayRecovery?
    private var backgroundGraceTaskID: UIBackgroundTaskIdentifier = .invalid
    @ObservationIgnored private var backgroundGraceTaskTimer: Task<Void, Never>?
    var backgroundReconnectSuppressed = false
    private var backgroundReconnectLeaseUntil: Date?
    @ObservationIgnored private var foregroundGatewayResumeCheckTask: Task<Void, Never>?
    @ObservationIgnored private var foregroundGatewayResumeGeneration: UInt64 = 0
    @ObservationIgnored private var gatewayRetrySleeps: [GatewaySessionRole: Task<Void, Never>] = [:]
    @ObservationIgnored private var isBrandingStale = true
    @ObservationIgnored private var isAgentListStale = true
    /// Set on leaving the app, changing Gateway or starting a refresh.
    /// Cleared once both reads applied in the foreground.
    private(set) var isGatewayOverviewStale: Bool {
        get { self.isBrandingStale || self.isAgentListStale }
        set {
            self.isBrandingStale = newValue
            self.isAgentListStale = newValue
        }
    }

    private var lastSignificantLocationWakeAt: Date?
    private var watchChatStorageWarning: String?
    private var watchChatAdmissionWarning: String?
    var watchChatDeliveryWarning: String? {
        self.watchChatStorageWarning ?? self.watchChatAdmissionWarning
    }

    @ObservationIgnored private var watchReplyCoordinator: WatchReplyCoordinator?
    private(set) var heldWatchMessages: [OpenClawWatchMessageEntry] = []
    @ObservationIgnored private var preparedWatchJournal: OpenClawWatchMessageJournal?
    @ObservationIgnored private let appleReviewDemoChatTransport = LocalFixtureChatTransport(fixture: .appleReviewDemo)
    @ObservationIgnored private var clientDatabases: OpenClawClientDatabases?
    @ObservationIgnored private var clientDatabasePreparation:
        (id: UUID, task: Task<OpenClawClientDatabases?, Never>)?
    private(set) var hasPreparedClientDatabases = false
    @ObservationIgnored private var launchRestoredClientDatabases = false
    private var isResettingClientDatabases = false
    @ObservationIgnored private var chatTranscriptCachesByGatewayID:
        [GatewayStableIdentifier.Key: OpenClawChatSQLiteTranscriptCache] = [:]
    @ObservationIgnored var chatSessionRoutingRestoreTask: Task<Void, Never>?
    @ObservationIgnored private var chatSessionRoutingRestore: ChatSessionRoutingRestore?
    @ObservationIgnored private var chatSessionRoutingRestoreGeneration: UInt64 = 0

    private struct ChatSessionRoutingRestoreOwner: Equatable {
        let gatewayKey: GatewayStableIdentifier.Key
        let generation: UInt64
        let routeGeneration: UInt64
        let storageGeneration: Int
    }

    private struct ChatSessionRoutingRestore {
        let id: UUID
        let owner: ChatSessionRoutingRestoreOwner
        let task: Task<OpenClawChatSessionRoutingIdentity?, Never>
    }

    private var watchExecApprovalPromptsByID: [ExecApprovalIdentifier.Key: ExecApprovalPrompt] = [:]
    private var execApprovalInboxPromptsByKey: [ExecApprovalInboxKey: ExecApprovalPrompt] = [:]
    @ObservationIgnored private var approvalInboxRefreshGeneration: UInt64 = 0
    @ObservationIgnored private var approvalInboxEventRefreshTask: Task<Void, Never>?
    @ObservationIgnored private var approvalInboxExpiryTask: Task<Void, Never>?
    private var dismissedExecApprovalPresentationKeys: Set<ExecApprovalInboxKey> = []
    private var terminalExecApprovals: [ExecApprovalInboxKey: ExecApprovalTerminalEvidence] = [:]
    @ObservationIgnored private var terminalExecApprovalKeyOrder: [ExecApprovalInboxKey] = []
    @ObservationIgnored private var resettableWatchResolutionAttempts:
        [ExecApprovalInboxKey: [ExactOpaqueIdentifierKey: String]] = [:]
    private var pendingPersistedExecApprovalReadbacks: [PersistedExecApprovalReadback] = []
    @ObservationIgnored private var activeExecApprovalResolutionAttempts:
        [ExecApprovalInboxKey: ExecApprovalResolutionAttemptState] = [:]
    @ObservationIgnored private var execApprovalUncertainties:
        [ExecApprovalInboxKey: ExecApprovalUncertaintyState] = [:]
    @ObservationIgnored private var pendingWatchExecApprovalResolutionFlushInFlight = false
    var pendingWatchExecApprovalRecoveryPushes: [ApprovalNotificationPrompt] = []
    var pendingExecApprovalResolvedPushes: [ApprovalNotificationPrompt] = []
    private var pendingWatchExecApprovalResolutions: [WatchExecApprovalResolveEvent] = []
    private var pendingForegroundActionDrainInFlight = false
    private var pendingForegroundActionDrainRequested = false
    private var completedPendingForegroundActionIDsByGateway: [String: Set<String>] = [:]

    private var shareDeliveryChannel: String?
    private var shareDeliveryTo: String?
    private var apnsDeviceTokenHex: String?
    private var apnsLastRegisteredTokenHex: String?
    private var apnsRegistrationReceipt: PushRegistrationReceipt?
    private(set) var completionConfirmationPending = false
    private var pendingCompletion: AgentFinishedNotification?
    private var apnsLastRegisteredGatewayStableID: String?
    private struct RelayPublicationKey: Equatable {
        let route: GatewayNodeSessionRoute
        let generation: UInt64
        let authority: UInt64
        let token: String
        let agentFinished: Bool
    }

    @ObservationIgnored private var relayPublication: (key: RelayPublicationKey, id: UUID)?
    @ObservationIgnored private let pushRegistrationManager = PushRegistrationManager()

    let sessionGroups = SessionGroupModel()
    private(set) var sidebarProfileID: String? {
        willSet {
            guard let profile = self.sidebarProfileID, profile != newValue else { return }
            self.protectPendingImageComment(ownedBy: profile)
        }
    }

    private func protectPendingImageComment(ownedBy profile: String) {
        self.chatPresentation.viewModel?.protectPendingImageComment { [weak self] in
            self?.sidebarProfileID == profile
        }
    }

    @ObservationIgnored weak var confirmedSidebarDrawer: RootSidebarModel?
    var cachedSidebarOwner: IOSSidebarOwner? {
        didSet {
            if self.cachedSidebarOwner != nil, self.cachedSidebarOwner != oldValue {
                self.restoreSelectableAgentRoster()
            }
        }
    }

    @ObservationIgnored var cachedSidebarCredentialBinding: String?
    private(set) var personalPinsOwner: IOSSidebarOwner?
    var personalSidebarPins = IOSSidebarPins() {
        didSet { self.personalPinsOwner = self.sidebarOwner }
    }

    var operatorSession: GatewayNodeSession {
        self.operatorGateway
    }

    var isTalkCaptureActive: Bool {
        // PTT owns its Voice Wake lease before permission and audio setup.
        // Count that pending interval so Chat cannot race another mic owner.
        self.talkPreparationInFlight ||
            self.talkMode.isEnabled ||
            self.talkMode.isPushToTalkActive ||
            self.pttVoiceWakeLeaseCaptureId != nil
    }

    var isChatDictationActive: Bool {
        self.chatDictationCaptureId != nil
    }

    var chatDictationPhase: OpenClawChatDictationControl.Phase {
        guard let captureId = self.chatDictationCaptureId else {
            return self.isChatDictationPending ? .starting : .idle
        }
        guard self.talkMode.isActivePushToTalkCapture(captureId) else { return .processing }
        return self.talkMode.isListening ? .listening : .starting
    }

    var chatDictationPartialTranscript: String {
        guard let captureId = self.chatDictationCaptureId else { return "" }
        return self.talkMode.pushToTalkPartialTranscript(captureId: captureId)
    }

    var chatDictationLevel: Double {
        self.chatDictationPhase == .listening ? self.talkMode.micLevel : 0
    }

    var localChatFixture: LocalChatFixture? {
        if self.isScreenshotFixtureModeEnabled { return .appScreenshots }
        if self.isAppleReviewDemoModeEnabled { return .appleReviewDemo }
        return nil
    }

    var isLocalChatFixtureEnabled: Bool {
        self.localChatFixture != nil
    }

    var isLocalGatewayFixtureEnabled: Bool {
        self.isAppleReviewDemoModeEnabled || self.isScreenshotFixtureModeEnabled
    }

    /// Demo and capture screens must neither read nor expose the installed user's saved gateways.
    func loadDisplayedGatewayRegistry() -> GatewaySettingsStore.GatewayRegistry {
        self.isLocalGatewayFixtureEnabled ? .empty : GatewaySettingsStore.loadGatewayRegistry()
    }

    var chatTransportModeID: String {
        if self.isScreenshotFixtureModeEnabled { return "screenshots" }
        if self.isAppleReviewDemoModeEnabled { return "apple-review-demo" }
        return self.isOperatorGatewayConnected ? "operator" : "offline"
    }

    var chatMediaConnection: IOSMediaArtifactLoader.ConnectionProvider {
        { [weak self] in
            guard let config = self?.activeGatewayConnectConfig else { return nil }
            return IOSMediaArtifactLoader.Connection(
                config: config,
                gatewayID: config.nodeOptions.deviceAuthGatewayID ?? config.effectiveStableID,
                customHeaders: GatewaySettingsStore.loadGatewayCustomHeaders(
                    gatewayStableID: config.effectiveStableID))
        }
    }

    func makeChatTransport(outboxGatewayID: String? = nil, incognito: Bool = false) -> any OpenClawChatTransport {
        if let fixture = self.localChatFixture {
            return LocalFixtureChatTransport(fixture: fixture)
        }
        let connectionProvider = self.chatMediaConnection
        let imageCacheProvider: IOSGatewayChatTransport.ImageCacheProvider = { [weak self] in
            guard let self, let cache = await self.prepareClientDatabases()?.mediaCache,
                  let gatewayID = self.chatTranscriptCacheGatewayID,
                  let binding = self.sidebarCredentialBinding else { return nil }
            return (cache, gatewayID, binding)
        }
        return IOSGatewayChatTransport(
            gateway: self.operatorSession,
            widgetGateway: self.nodeGateway,
            globalAgentId: self.chatDeliveryAgentId,
            outboxGatewayID: outboxGatewayID,
            mediaArtifactLoader: IOSMediaArtifactLoader(connectionProvider: connectionProvider),
            imageCacheProvider: incognito ? nil : imageCacheProvider,
            sourceResourceLoader: IOSSourceResourceLoader(
                gateway: self.operatorSession, connectionProvider: connectionProvider),
            subscriptions: self.chatMessageSubscriptions,
            viewers: self.chatSessionViewers)
    }

    /// Gateway identity the transcript cache is scoped to: the active
    /// connection's stableID, or the saved active gateway on
    /// cold open before the gateway session is up. Nil for fixture transports
    /// and unpaired installs so demo or foreign rows can never leak into a
    /// real gateway's transcript.
    var chatTranscriptCacheGatewayID: String? {
        guard !self.isLocalGatewayFixtureEnabled else { return nil }
        let stableID = self.activeGatewayConnectConfig?.effectiveStableID
            ?? self.connectedGatewayID
            ?? self.savedChatGatewayKey?.rawValue
        guard let stableID, !stableID.isEmpty else { return nil }
        return stableID
    }

    /// Session-list refresh identity. Gateway and agent changes must restart
    /// requests so no roster or cached projection crosses either owner.
    var chatViewModelIdentityID: String {
        let gatewayID = self.chatTranscriptCacheGatewayIdentityComponent
        let agentID = self.chatDeliveryAgentId ?? ""
        return "\(self.chatTransportModeID)|\(gatewayID)|\(agentID)|\(self.chatTranscriptCacheGeneration)"
    }

    struct DesktopCommandPresentation: Identifiable, Equatable {
        let id = UUID()
        let sourceID: String?
        let open: Bool
        let sessionKey: String
        let agentID: String
        let authorityGeneration: UInt64

        @MainActor
        func matches(_ model: OpenClawChatViewModel) -> Bool {
            model.matchesCurrentSessionKey(incoming: self.sessionKey, agentId: self.agentID, current: model.sessionKey)
        }
    }

    var pendingDesktopCommand: DesktopCommandPresentation?
    /// Chat and the persistent sidebar consume the same Gateway-scoped request lifecycle.
    let chatPresentation = IOSChatViewModelOwner()
    private let chatMessageSubscriptions = IOSChatMessageSubscriptions()
    private let chatSessionViewers = IOSChatSessionViewers()
    var liveSettingsAccount: SettingsAccount?
    @ObservationIgnored var settingsAccountDiskMemo: SettingsAccount?
    var agentAvatarImages: [String: UIImage] = [:]
    var loadedAgentAvatarRequest: IOSAgentAvatarRequest?
    var resolvedAgentAvatarIDs: Set<String> = []
    /// `agent.identity.get` results by agent id for `agentIdentitiesOwnerID`'s Gateway.
    var agentIdentities: [String: IOSResolvedAgentIdentity] = [:]
    var agentIdentitiesOwnerID: String?
    /// Last known agents for `chatViewModelOwnerID`, read once per owner from the Gateway cache.
    @ObservationIgnored var cachedAgentIdentitiesMemo: IOSCachedAgentIdentities?
    /// Request admission only; the connection controller owns the later handoff.
    var isGatewayPickerRequestInFlight = false

    /// Stable owner key for the long-lived chat view model. Connectivity still
    /// changes `chatViewModelIdentityID` for session-list refreshes, but must
    /// not rebuild Chat and discard an offline draft on the same gateway.
    var chatViewModelOwnerID: String {
        self.chatViewModelOwnerID(for: self.chatTranscriptCacheGatewayID)
    }

    func chatViewModelOwnerID(for gatewayID: String?) -> String {
        let modeID = self.isLocalGatewayFixtureEnabled ? self.chatTransportModeID : "gateway"
        let component = gatewayID.flatMap(GatewayStableIdentifier.storageComponent) ?? ""
        return "\(modeID)|\(component)|\(self.chatTranscriptCacheGeneration)"
    }

    private var chatTranscriptCacheGatewayIdentityComponent: String {
        self.chatTranscriptCacheGatewayID.flatMap(GatewayStableIdentifier.storageComponent) ?? ""
    }

    private var chatTranscriptCacheGeneration = 0 {
        didSet {
            self.chatSessionRoutingGatewayKey = nil
            self.invalidateChatSessionRoutingRestore()
        }
    }

    var hasSavedActiveGateway: Bool {
        self.savedChatGatewayKey != nil
    }

    private var savedChatGatewayKey: GatewayStableIdentifier.Key? {
        didSet {
            guard oldValue != self.savedChatGatewayKey else { return }
            self.invalidateChatSessionRoutingRestore()
            // Selecting a saved host can fail before prepareForGatewayConnect runs.
            // Never combine the previous host's offline contract with the new cache.
            if self.activeGatewayConnectConfig == nil, self.connectedGatewayID == nil {
                self.clearChatSessionRoutingIdentity()
                self.discardAgentRoster()
                self.restoreSelectableAgentRoster()
            }
        }
    }

    @ObservationIgnored private var gatewayRegistryObservation: AnyCancellable?
    private nonisolated let activeChatOfflineRemovals = OSAllocatedUnfairLock(
        initialState: Set<GatewayStableIdentifier.Key>())
    private var quarantinedChatOfflineGatewayIDs: Set<GatewayStableIdentifier.Key> = []
    #if DEBUG
    @ObservationIgnored var testRemoveAllChatDatabaseFilesHandler: (() throws -> Void)?
    @ObservationIgnored var testStageChatOfflineDataRemovalHandler: ((String) async -> Bool)?
    #endif

    /// Gateway-scoped facade over the installation-wide cache and client-state
    /// databases. Nil for fixture/unpaired transports: no cache and no outbox.
    func makeChatOfflineStore() -> OpenClawChatSQLiteTranscriptCache? {
        guard let gatewayID = self.chatTranscriptCacheGatewayID else { return nil }
        return self.makeChatOfflineStore(for: gatewayID)
    }

    func makeChatOfflineStore(for gatewayID: String) -> OpenClawChatSQLiteTranscriptCache? {
        guard let gatewayKey = GatewayStableIdentifier.key(gatewayID),
              !self.activeChatOfflineRemovals.withLock({ $0.contains(gatewayKey) }),
              !self.quarantinedChatOfflineGatewayIDs.contains(gatewayKey)
        else { return nil }
        guard !self.isResettingClientDatabases, let clientDatabases else { return nil }
        // The durable marker is authoritative across task suspension and app
        // relaunch. Never expose even an existing facade while cleanup can
        // still delete rows written through it.
        guard !clientDatabases.hasPendingGatewayRemoval(gatewayID: gatewayID) else {
            self.quarantinedChatOfflineGatewayIDs.insert(gatewayKey)
            return nil
        }
        if let cache = self.chatTranscriptCachesByGatewayID[gatewayKey] {
            return cache
        }
        let cache = clientDatabases.store(gatewayID: gatewayID)
        self.chatTranscriptCachesByGatewayID[gatewayKey] = cache
        return cache
    }

    private func clearChatSessionRoutingIdentity() {
        self.mainSessionBaseKey = "main"
        self.gatewaySessionScope = nil
        self.gatewayDefaultAgentId = nil
        self.chatSessionRoutingGatewayKey = nil
    }

    var hasVerifiedChatOfflineRoutingIdentity: Bool {
        self.chatTranscriptCacheGatewayID != nil &&
            self.chatDeliveryAgentId != nil &&
            self.chatSessionRoutingContract != nil
    }

    private var chatSessionRoutingRestoreOwner: ChatSessionRoutingRestoreOwner? {
        guard let gatewayKey = GatewayStableIdentifier.key(self.chatTranscriptCacheGatewayID) else { return nil }
        return ChatSessionRoutingRestoreOwner(
            gatewayKey: gatewayKey,
            generation: self.chatSessionRoutingRestoreGeneration,
            routeGeneration: self.gatewayRouteGeneration,
            storageGeneration: self.chatTranscriptCacheGeneration)
    }

    private func invalidateChatSessionRoutingRestore() {
        self.chatSessionRoutingRestoreGeneration &+= 1
        self.chatSessionRoutingRestore?.task.cancel()
        self.chatSessionRoutingRestore = nil
    }

    func restoreChatSessionRoutingIdentityIfNeeded() async {
        #if DEBUG
        self.testChatSessionRoutingRestoreRequestHandler?()
        #endif
        guard !Task.isCancelled, !self.isLocalGatewayFixtureEnabled else { return }
        let owner = self.chatSessionRoutingRestoreOwner
        if self.clientDatabases == nil { await self.prepareClientDatabases() }
        guard !Task.isCancelled,
              self.chatSessionRoutingContract == nil,
              let owner, self.chatSessionRoutingRestoreOwner == owner
        else { return }
        let restore: ChatSessionRoutingRestore
        if let pending = self.chatSessionRoutingRestore, pending.owner == owner {
            restore = pending
        } else {
            self.chatSessionRoutingRestore?.task.cancel()
            self.chatSessionRoutingRestore = nil
            guard let store = self.makeChatOfflineStore() else { return }
            #if DEBUG
            let didLoad = self.testChatSessionRoutingRestoreHandler
            #endif
            let task = Task<OpenClawChatSessionRoutingIdentity?, Never> {
                guard !Task.isCancelled else { return nil }
                let identity = await store.loadSessionRoutingIdentity()
                #if DEBUG
                await didLoad?()
                #endif
                return identity
            }
            restore = ChatSessionRoutingRestore(id: UUID(), owner: owner, task: task)
            self.chatSessionRoutingRestore = restore
        }
        defer {
            if self.chatSessionRoutingRestore?.id == restore.id {
                self.chatSessionRoutingRestore = nil
            }
        }
        let identity = await restore.task.value
        guard !Task.isCancelled,
              !restore.task.isCancelled,
              self.chatSessionRoutingRestoreOwner == owner,
              let identity,
              self.chatSessionRoutingContract == nil
        else { return }
        self.applyChatSessionRoutingIdentity(identity, gatewayKey: owner.gatewayKey)
    }

    private func applyChatSessionRoutingIdentity(
        _ identity: OpenClawChatSessionRoutingIdentity,
        gatewayKey: GatewayStableIdentifier.Key)
    {
        self.selectedAgentId = GatewaySettingsStore.loadGatewaySelectedAgentId(stableID: gatewayKey.rawValue)
        self.gatewaySessionScope = identity.scope
        self.mainSessionBaseKey = identity.mainSessionKey
        self.gatewayDefaultAgentId = identity.defaultAgentID
        self.chatSessionRoutingGatewayKey = gatewayKey
        self.restoreSelectableAgentRoster()
        self.synchronizeTalkSessionKey()
    }

    private func blockUnsavedRoster(gatewayID: String) {
        let key = GatewayStableIdentifier.Key(gatewayID)
        // Stop using the old roster, not the open composer. Its owner may be
        // different from the Gateway default, even with no explicit selection.
        if self.pausedChatRoute?.gateway == key {
            self.pausedChatRoute?.saveFailed = true
        } else {
            let saved = try? self.clientDatabases?.loadSessionRoutingState(gatewayID: gatewayID).roster?.owner
            let binding = self.sidebarCredentialBinding
            self.pausedChatRoute = PausedChatRoute(
                gateway: key,
                profileID: self.sidebarProfileID ?? (saved?.credentialBinding == binding ? saved?.profileID : nil),
                binding: binding,
                home: self.activeAgentID,
                saveFailed: true)
        }
        self.offlineAgentAccess = .needsRoster
        self.clearLiveRoster(keepingRoute: false)
        self.pendingRosterRetirements.insert(key)
        self.persistRosterRetirement(key)
    }

    private func retireSelectableAgentRoster(gatewayID: String) {
        let key = GatewayStableIdentifier.Key(gatewayID)
        GatewaySettingsStore.clearGatewayChatSelection(stableID: gatewayID)
        self.chatPresentation.viewModel?.retireQuestionAuthority()
        self.bareRowFocus[key] = nil
        self.pendingRosterRetirements.insert(key)
        self.deferredRosterFocus = nil
        self.discardAgentRoster()
        if self.clientDatabases == nil {
            Task { [weak self] in await self?.prepareClientDatabases() }
        } else {
            self.persistRosterRetirement(key)
        }
    }

    private func persistRosterRetirement(_ key: GatewayStableIdentifier.Key) {
        let gatewayID = key.rawValue
        GatewaySettingsStore.setNeedsRosterRetirement(true, stableID: gatewayID)
        guard let clientDatabases, self.makeChatOfflineStore(for: gatewayID) != nil else { return }
        do {
            try clientDatabases.saveSessionRoutingState(gatewayID: gatewayID, identity: nil, roster: .retired)
            GatewaySettingsStore.setNeedsRosterRetirement(false, stableID: gatewayID)
            self.pendingRosterRetirements.remove(key)
        } catch {
            clientDatabaseLogger.error("Could not retire the saved chat route")
        }
    }

    private func rebindChatFocusForRenewal(
        _ key: GatewayStableIdentifier.Key,
        profileID: String?,
        from previousBinding: String?,
        to currentBinding: String?) -> Bool
    {
        guard previousBinding != currentBinding, self.operatorConnected,
              let liveProfile = self.sidebarProfileID, liveProfile == profileID,
              self.admittedRosterBinding == currentBinding else { return false }
        if let focus = self.bareRowFocus[key], focus.profileID == liveProfile, focus.binding == previousBinding {
            self.bareRowFocus[key]?.binding = currentBinding
        }
        return true
    }

    private func resumeChatRoute(
        _ key: GatewayStableIdentifier.Key,
        roster: OpenClawSelectableAgentRoster,
        binding: String?) -> Bool
    {
        self.pendingRosterRetirements.remove(key)
        GatewaySettingsStore.setNeedsRosterRetirement(false, stableID: key.rawValue)
        if let paused = self.pausedChatRoute, paused.gateway == key {
            if let profile = paused.profileID, self.sidebarProfileID != profile {
                self.pausedChatRoute?.saveFailed = false
                return false
            }
            _ = self.rebindChatFocusForRenewal(key, profileID: paused.profileID, from: paused.binding, to: binding)
        }
        if case let .confirmed(profileID, binding, _) = roster,
           let focus = self.bareRowFocus[key], focus.binding == binding, focus.profileID == nil
        {
            self.bareRowFocus[key]?.profileID = profileID
        }
        if let profile = self.sidebarProfileID, self.explicitChatFocus?.pendingProfileID == profile {
            self.explicitChatFocus?.pendingProfileID = nil
        }
        self.pausedChatRoute = nil
        return true
    }

    private func canRestoreRoster(_ key: GatewayStableIdentifier.Key) -> Bool {
        if let paused = self.pausedChatRoute, paused.gateway == key {
            let binding = self.sidebarCredentialBinding
            let live = self.operatorConnected && self.admittedRosterBinding == binding ? self.sidebarProfileID : nil
            if let profile = paused.profileID {
                if let live, live != profile { self.retireSelectableAgentRoster(gatewayID: key.rawValue) }
            } else if paused.binding != binding {
                self.retireSelectableAgentRoster(gatewayID: key.rawValue)
            } else if let live {
                self.pausedChatRoute?.profileID = live
            }
            return false
        }
        if self.pendingRosterRetirements.contains(key) ||
            GatewaySettingsStore.needsRosterRetirement(stableID: key.rawValue)
        {
            self.retireSelectableAgentRoster(gatewayID: key.rawValue)
            return false
        }
        return true
    }

    private static func hasPendingChatWork(_ chat: OpenClawChatViewModel) -> Bool {
        chat.ownsNewChatDraft || chat.hasDraftToSend || chat.replyTarget != nil || chat.isSubmittingDraft ||
            chat.isAttachmentOwnerPinned || !chat.preparingAttachments.isEmpty || !chat.outboxStatesByMessageID.isEmpty
    }

    private func pendingChatRoute(
        for gateway: GatewayStableIdentifier.Key,
        profileID: String?,
        binding: String?,
        changedBinding: Bool) -> PausedChatRoute?
    {
        guard let profileID, self.chatPresentation.ownerID == self.chatViewModelOwnerID,
              let chat = self.chatPresentation.viewModel, !chat.isQuestionAuthorityRetired else { return nil }
        if self.operatorConnected, self.sidebarProfileID == nil {
            self.protectPendingImageComment(ownedBy: profileID)
        }
        guard Self.hasPendingChatWork(chat) || (changedBinding && chat.hasPendingImageComment) else { return nil }
        let target = chat.currentSessionTarget
        let agent = OpenClawChatSessionKey.agentID(from: target.sessionKey) ?? target.agentID
        let home = self.focusedChatSessionKey == nil ? agent : self.activeAgentID
        let key = self.focusedChatSessionKey ?? Self.mainSessionKey(
            baseKey: self.mainSessionBaseKey, selectedAgentID: home, defaultAgentID: self.gatewayDefaultAgentId)
        guard chat.sessionKey == key else { return nil }
        return PausedChatRoute(gateway: gateway, profileID: profileID, binding: binding, home: home, saveFailed: false)
    }

    private func restoreSelectableAgentRoster(previousProfile: String? = nil) {
        guard let gatewayID = self.chatTranscriptCacheGatewayID else { return }
        let gatewayKey = GatewayStableIdentifier.Key(gatewayID)
        self.offlineAgentAccess = .needsRoster
        guard self.canRestoreRoster(gatewayKey), let clientDatabases else { return }
        guard self.makeChatOfflineStore(for: gatewayID) != nil,
              let state = try? clientDatabases.loadSessionRoutingState(gatewayID: gatewayID)
        else {
            self.discardAgentRoster()
            return
        }
        guard let roster = state.roster else {
            self.bareRowFocus[gatewayKey] = nil
            self.offlineAgentAccess = .legacy
            return
        }
        guard let owner = roster.owner else {
            self.bareRowFocus[gatewayKey] = nil
            self.deferredRosterFocus = nil
            self.discardAgentRoster()
            return
        }
        let currentBinding = self.sidebarCredentialBinding
        let live = self.operatorConnected && self.admittedRosterBinding == currentBinding ? self.sidebarProfileID : nil
        let changedProfile = owner.profileID != nil && live != nil && owner.profileID != live
        let changedBinding = owner.credentialBinding != currentBinding
        let pending = self.pendingChatRoute(
            for: gatewayKey,
            profileID: owner.profileID,
            binding: live == nil ? owner.credentialBinding : currentBinding,
            changedBinding: changedBinding)
        let sameRoute = self.chatSessionRoutingGatewayKey == gatewayKey &&
            state.identity?.contract == self.chatSessionRoutingContract
        let keepFocus = sameRoute && !self.isHomeChat && self.explicitChatFocus?.ownerID == self.chatViewModelOwnerID
        let coldRoute = self.lastKnownSelectableAgents == nil && !keepFocus
        let knownOwner = roster.isConfirmed || previousProfile == owner.profileID || coldRoute
        if let pending, live == nil, changedBinding || (self.operatorConnected && knownOwner) {
            self.pausedChatRoute = pending
            self.clearLiveRoster(keepingRoute: false)
            return
        }
        if self.rebindChatFocusForRenewal(
            gatewayKey, profileID: owner.profileID, from: owner.credentialBinding, to: currentBinding)
        {
            self.discardAgentRoster(preservingRoute: true)
            self.pausedChatRoute = pending
            do {
                try clientDatabases.saveSessionRoutingState(
                    gatewayID: gatewayID,
                    identity: nil,
                    roster: .connectionLocal(
                        profileID: owner.profileID,
                        credentialBinding: currentBinding,
                        homeAgentID: nil))
            } catch {
                self.blockUnsavedRoster(gatewayID: gatewayID)
            }
            return
        }
        guard owner.credentialBinding == currentBinding, !changedProfile else {
            if currentBinding != nil || self.operatorConnected || self.activeGatewayConnectConfig != nil {
                self.retireSelectableAgentRoster(gatewayID: gatewayID)
            } else {
                self.discardAgentRoster()
            }
            return
        }
        // A tokenless pairing may defer the saved key until the live profile is known.
        defer {
            self.restoreBareRowFocus(
                gatewayKey: gatewayKey, profileID: owner.profileID, binding: currentBinding, identity: state.identity)
        }
        if self.lastKnownSelectableAgents != nil {
            if case let .connectionLocal(_, binding, home) = roster {
                self.offlineAgentAccess = .existingHome(agentID: home, binding: binding)
            }
            return
        }
        if case let .connectionLocal(savedProfile, binding, home) = roster {
            let key = GatewayStableIdentifier.Key(gatewayID)
            if binding == nil, let savedProfile, self.operatorConnected, self.sidebarProfileID == savedProfile {
                self.selectedAgentId = GatewaySettingsStore.loadGatewaySelectedAgentId(stableID: gatewayID)
                if let deferred = self.deferredRosterFocus, deferred.gateway == key,
                   self.focusedChatSessionKey == nil
                {
                    self.focusedChatSessionKey = deferred.key
                }
                self.deferredRosterFocus = nil
            } else {
                if binding == nil, savedProfile != nil, self.explicitChatFocus == nil,
                   let focus = self.focusedChatSessionKey
                {
                    self.deferredRosterFocus = (key, focus)
                }
                if keepFocus, self.operatorConnected, live == nil, let pending {
                    self.explicitChatFocus?.pendingProfileID = pending.profileID
                }
                self.discardAgentRoster(preservingRoute: binding != nil, preservingFocus: keepFocus)
            }
            if sameRoute { self.offlineAgentAccess = .existingHome(agentID: home, binding: binding) }
            return
        }
        guard case let .confirmed(_, _, ids) = roster else { return }
        guard !self.operatorConnected, let identity = state.identity,
              identity.contract == self.chatSessionRoutingContract else { return }
        let displayed = self.displayAgents
        self.reconnectRoster = ids.map { id in
            displayed.first { $0.id == id } ?? AgentSummary(id: id, name: nil)
        }
    }

    private func restoreBareRowFocus(
        gatewayKey: GatewayStableIdentifier.Key,
        profileID: String?,
        binding: String?,
        identity: OpenClawChatSessionRoutingIdentity?)
    {
        guard self.explicitChatFocus == nil, let key = self.focusedChatSessionKey,
              Self.isBareConversation(key, mainKey: identity?.mainSessionKey) else { return }
        if let focus = self.bareRowFocus[gatewayKey], focus.binding == binding, focus.profileID == profileID,
           key.utf8.elementsEqual(focus.sessionKey.utf8)
        {
            self.explicitChatFocus = (self.chatViewModelOwnerID, focus.agentID, nil)
        } else {
            // A saved key outlives the tapped row on relaunch. Neither a selectable
            // roster nor a cached list identifies which agent's copy was tapped.
            self.focusedChatSessionKey = nil
            self.bareRowFocus[gatewayKey] = nil
            GatewaySettingsStore.saveGatewayFocusedChatSessionKey(stableID: gatewayKey.rawValue, sessionKey: nil)
        }
    }

    private func discardAgentRoster(preservingRoute: Bool = false, preservingFocus: Bool = false) {
        self.pausedChatRoute = nil
        self.offlineAgentAccess = .needsRoster
        self.clearLiveRoster(keepingRoute: false)
        if !preservingRoute {
            self.selectedAgentId = nil
            if !preservingFocus { self.focusedChatSessionKey = nil }
        }
        self.cachedAgentIdentitiesMemo = IOSCachedAgentIdentities(ownerID: self.chatViewModelOwnerID, agents: [])
        self.agentIdentities.removeAll()
        self.loadedAgentAvatarRequest = nil
    }

    func loadCachedChatSessions(
        gatewayID: String?,
        agentID: String?) async -> [OpenClawChatSessionEntry]
    {
        guard GatewayStableIdentifier.matches(self.chatTranscriptCacheGatewayID, gatewayID),
              let cache = await self.prepareChatOfflineStore(),
              GatewayStableIdentifier.matches(cache.gatewayID, gatewayID)
        else { return [] }
        let confirmed = await self.loadConfirmedSidebar()
        let sessions: [OpenClawChatSessionEntry] = if let confirmed {
            confirmed.snapshot.sessions
        } else {
            await cache.loadSessions(agentID: agentID)
        }
        guard GatewayStableIdentifier.matches(self.chatTranscriptCacheGatewayID, gatewayID),
              self.chatDeliveryAgentId == agentID
        else { return [] }
        return sessions.filter {
            ChatSessionSidebarModel.isSessionInActiveAgentScope(
                key: $0.key,
                agentID: $0.agentId,
                activeAgentID: agentID)
        }
    }

    func storeCachedChatSessions(
        _ sessions: [OpenClawChatSessionEntry],
        gatewayID: String?,
        agentID: String?) async
    {
        guard GatewayStableIdentifier.matches(self.chatTranscriptCacheGatewayID, gatewayID),
              let cache = await self.prepareChatOfflineStore(),
              self.chatDeliveryAgentId == agentID,
              GatewayStableIdentifier.matches(cache.gatewayID, gatewayID)
        else { return }
        await cache.storeSessions(sessions, agentID: agentID)
    }

    func localMediaCacheBytes() async throws -> Int64 {
        try await self.requireMediaCache().byteCount()
    }

    func clearLocalMediaCache() async throws -> Int64 {
        try await self.requireMediaCache().clear()
    }

    private func requireMediaCache() async throws -> OpenClawChatMediaCache {
        guard let cache = await self.prepareClientDatabases()?.mediaCache else { throw CocoaError(.fileReadUnknown) }
        return cache
    }

    nonisolated static var chatMediaCacheDirectory: URL {
        URL.cachesDirectory.appending(path: "OpenClaw/media", directoryHint: .isDirectory)
    }

    /// Delete one forgotten gateway's cache and durable state, or both
    /// installation-wide databases during a full onboarding reset.
    func stageChatOfflineDataRemoval(gatewayID: String, replacingPairing: Bool = false) async -> Bool {
        #if DEBUG
        if let testStageChatOfflineDataRemovalHandler {
            return await testStageChatOfflineDataRemovalHandler(gatewayID)
        }
        #endif
        guard let gatewayKey = GatewayStableIdentifier.key(gatewayID) else { return false }
        guard let clientDatabases = await self.prepareClientDatabases() else { return false }
        do {
            // Account for any old-app source before Forget makes its deletion irreversible.
            _ = try await self.refreshWatchMessageJournal()
            guard self.clientDatabases === clientDatabases else { throw CancellationError() }
            guard !self.activeChatOfflineRemovals.withLock({ $0.contains(gatewayKey) }),
                  replacingPairing || !self.hasHeldWatchMessages(for: gatewayID) else { return false }
            if !replacingPairing { try clientDatabases.stageGatewayRemoval(gatewayID: gatewayID) }
            self.activeChatOfflineRemovals.withLock { _ = $0.insert(gatewayKey) }
            if GatewayStableIdentifier.key(self.chatTranscriptCacheGatewayID) == gatewayKey {
                self.invalidateChatSessionRoutingRestore()
            }
            await self.chatTranscriptCachesByGatewayID[gatewayKey]?.retire()
            return true
        } catch {
            clientDatabaseLogger.error(
                "gateway removal staging failed: \(error.localizedDescription, privacy: .public)")
            return false
        }
    }

    func commitChatOfflineDataRemoval(gatewayID: String, replacingPairing: Bool = false) -> Bool {
        guard let gatewayKey = GatewayStableIdentifier.key(gatewayID),
              let clientDatabases
        else { return false }
        self.bareRowFocus[gatewayKey] = nil
        if self.savedDrafts?.gateway == gatewayKey { self.savedDrafts = nil }
        defer { self.activeChatOfflineRemovals.withLock { _ = $0.remove(gatewayKey) } }
        do {
            try clientDatabases.commitGatewayRemoval(gatewayID: gatewayID, replacingPairing: replacingPairing) {
                self.watchReplyCoordinator?.retire(gatewayStableID: $0)
            }
            self.quarantinedChatOfflineGatewayIDs.remove(gatewayKey)
            self.pendingRosterRetirements.remove(gatewayKey)
            GatewaySettingsStore.setNeedsRosterRetirement(false, stableID: gatewayID)
            self.chatTranscriptCachesByGatewayID.removeValue(forKey: gatewayKey)
            self.chatTranscriptCacheGeneration &+= 1
            if replacingPairing {
                GatewaySettingsStore.clearGatewayChatSelection(stableID: gatewayID)
                if GatewayStableIdentifier.matches(self.chatTranscriptCacheGatewayID, gatewayID) {
                    self.rosterRefreshGeneration &+= 1
                    self.isRefreshingAgentRoster = false
                    self.discardAgentRoster()
                }
            }
            return true
        } catch {
            clientDatabaseLogger.error(
                "gateway removal commit failed: \(error.localizedDescription, privacy: .public)")
            if replacingPairing, !clientDatabases.hasPendingGatewayRemoval(gatewayID: gatewayID) {
                self.cancelChatOfflineDataRemoval(gatewayID: gatewayID)
                return false
            }
            // The removal may already be irreversible. Keep this gateway
            // quarantined until foreground recovery proves no marker remains.
            self.quarantinedChatOfflineGatewayIDs.insert(gatewayKey)
            self.chatTranscriptCachesByGatewayID.removeValue(forKey: gatewayKey)
            self.chatTranscriptCacheGeneration &+= 1
            return false
        }
    }

    private func resolvePendingChatOfflineRemovals(
        _ clientDatabases: OpenClawClientDatabases, registeredGatewayIDs: [String])
    {
        clientDatabases.resolvePendingGatewayRemovals(
            registeredGatewayIDs: registeredGatewayIDs,
            excludingActiveGatewayIDs: self.activeChatOfflineRemovals.withLock { $0.map(\.rawValue) })
        {
            self.watchReplyCoordinator?.retire(gatewayStableID: $0)
        }
        let recoveredGatewayIDs = self.quarantinedChatOfflineGatewayIDs.filter {
            !clientDatabases.hasPendingGatewayRemoval(gatewayID: $0.rawValue)
        }
        if !recoveredGatewayIDs.isEmpty {
            self.quarantinedChatOfflineGatewayIDs.subtract(recoveredGatewayIDs)
            self.chatTranscriptCacheGeneration &+= 1
        }
    }

    func cancelChatOfflineDataRemoval(gatewayID: String) {
        guard let gatewayKey = GatewayStableIdentifier.key(gatewayID),
              let clientDatabases
        else { return }
        let wasStaged = self.activeChatOfflineRemovals.withLock { $0.remove(gatewayKey) != nil }
        do {
            try clientDatabases.cancelGatewayRemoval(gatewayID: gatewayID)
            if wasStaged, let coordinator = self.watchReplyCoordinator {
                Task { await coordinator.resume(gatewayStableID: gatewayID) }
            }
        } catch {
            clientDatabaseLogger.error(
                "gateway removal cancellation failed: \(error.localizedDescription, privacy: .public)")
        }
        // The registry owner did not commit, so cleanup never crossed into the
        // irreversible phase. Repair the retired live facade even if the
        // cancellation transaction or its checkpoint must be retried later.
        self.quarantinedChatOfflineGatewayIDs.remove(gatewayKey)
        if self.chatTranscriptCachesByGatewayID[gatewayKey] != nil {
            self.chatTranscriptCachesByGatewayID[gatewayKey] = clientDatabases.store(gatewayID: gatewayID)
            self.chatTranscriptCacheGeneration &+= 1
        }
    }

    @discardableResult
    func purgeChatTranscriptCache(gatewayID: String? = nil) async -> Bool {
        if let gatewayID, !gatewayID.isEmpty {
            guard await self.stageChatOfflineDataRemoval(gatewayID: gatewayID, replacingPairing: true)
            else { return false }
            return self.commitChatOfflineDataRemoval(gatewayID: gatewayID, replacingPairing: true)
        }

        guard !self.isResettingClientDatabases else { return false }
        self.invalidateChatSessionRoutingRestore()
        self.isResettingClientDatabases = true
        self.hasPreparedClientDatabases = false
        defer { self.isResettingClientDatabases = false }
        if let preparation = self.clientDatabasePreparation {
            self.clientDatabases = await preparation.task.value
        }
        await self.watchReplyCoordinator?.stopAndWait()
        self.retireWatchMessageJournal()
        for cache in self.chatTranscriptCachesByGatewayID.values {
            await cache.retire()
        }
        do {
            try self.closeClientDatabases()
            try self.removeAllChatDatabaseFiles()
        } catch {
            clientDatabaseLogger.error(
                "full database reset failed: \(error.localizedDescription, privacy: .public)")
            return false
        }
        return true
    }

    /// Debug launch reset runs before Chat can create a cache actor, so direct
    /// file removal preserves the launch flag's synchronous startup contract.
    func purgeChatTranscriptCacheBeforeStartup() {
        self.retireWatchMessageJournal()
        do {
            try self.closeClientDatabases()
            try self.removeAllChatDatabaseFiles()
        } catch {
            clientDatabaseLogger.error(
                "startup database reset failed: \(error.localizedDescription, privacy: .public)")
            return
        }
    }

    private func closeClientDatabases() throws {
        defer {
            self.savedDrafts = nil
            self.bareRowFocus.removeAll()
            self.clientDatabases = nil
            self.clientDatabasePreparation = nil
            self.hasPreparedClientDatabases = false
            self.chatTranscriptCachesByGatewayID.removeAll()
            self.activeChatOfflineRemovals.withLock { $0.removeAll() }
            self.quarantinedChatOfflineGatewayIDs.removeAll()
            self.chatTranscriptCacheGeneration &+= 1
        }
        try self.clientDatabases?.close()
    }

    static func chatDatabaseDirectoryURL() -> URL? {
        try? OpenClawNodeStorage.appSupportDir()
            .appendingPathComponent("databases", isDirectory: true)
    }

    private static func legacyChatDatabaseDirectoryURL() -> URL? {
        try? OpenClawNodeStorage.appSupportDir()
            .appendingPathComponent("chat-cache", isDirectory: true)
    }

    private func removeAllChatDatabaseFiles() throws {
        // Full reset owns both stores. Retire old text before deleting its hash receipts.
        WatchMessageLegacyDefaults.removeAll(.standard)
        #if DEBUG
        if let testRemoveAllChatDatabaseFilesHandler {
            try testRemoveAllChatDatabaseFilesHandler()
            return
        }
        #endif
        if FileManager.default.fileExists(atPath: Self.chatMediaCacheDirectory.path) {
            try FileManager.default.removeItem(at: Self.chatMediaCacheDirectory)
        }
        if let directoryURL = Self.chatDatabaseDirectoryURL() {
            try OpenClawClientDatabases.removeDatabaseFiles(in: directoryURL)
        }
        if let legacyDirectoryURL = Self.legacyChatDatabaseDirectoryURL(),
           FileManager.default.fileExists(atPath: legacyDirectoryURL.path)
        {
            try FileManager.default.removeItem(at: legacyDirectoryURL)
        }
        for entry in GatewaySettingsStore.loadGatewayRegistry().entries {
            GatewaySettingsStore.clearGatewayChatSelection(stableID: entry.stableID)
        }
        self.rosterRefreshGeneration &+= 1
        self.isRefreshingAgentRoster = false
        self.discardAgentRoster()
    }

    func prepareChatOfflineStore() async -> OpenClawChatSQLiteTranscriptCache? {
        guard let gatewayID = self.chatTranscriptCacheGatewayID else { return nil }
        guard await self.prepareClientDatabases() != nil else { return nil }
        guard !Task.isCancelled,
              GatewayStableIdentifier.matches(self.chatTranscriptCacheGatewayID, gatewayID) else { return nil }
        return self.makeChatOfflineStore()
    }

    @discardableResult
    func prepareClientDatabases() async -> OpenClawClientDatabases? {
        guard !self.isResettingClientDatabases else { return nil }
        if let clientDatabases { return clientDatabases }
        let generation = self.chatTranscriptCacheGeneration
        let preparation = self.clientDatabasePreparation ?? self.startClientDatabasePreparation()
        let databases = await preparation.task.value
        guard !self.isResettingClientDatabases, self.chatTranscriptCacheGeneration == generation else { return nil }
        guard self.clientDatabasePreparation?.id == preparation.id else { return self.clientDatabases }
        self.clientDatabasePreparation = nil
        self.clientDatabases = databases
        if self.hasPreparedClientDatabases, databases != nil {
            self.settingsAccountDiskMemo = nil
            self.chatTranscriptCacheGeneration &+= 1
        }
        self.hasPreparedClientDatabases = true
        if databases != nil {
            for key in self.pendingRosterRetirements {
                self.persistRosterRetirement(key)
            }
            if self.operatorConnected || self.focusedChatSessionKey != nil { self.restoreSelectableAgentRoster() }
        }
        return databases
    }

    @discardableResult
    private func startClientDatabasePreparation() -> (id: UUID, task: Task<OpenClawClientDatabases?, Never>) {
        let directoryURL = Self.chatDatabaseDirectoryURL()
        let legacyDirectories = Self.legacyChatDatabaseDirectoryURL().map { [$0] } ?? []
        let registeredGatewayIDs = GatewaySettingsStore.loadGatewayRegistry().entries.map(\.stableID)
        let preparation = (id: UUID(), task: Task.detached(priority: .userInitiated) { [weak self] in
            self?.makeClientDatabases(
                directoryURL: directoryURL,
                legacyDirectories: legacyDirectories,
                registeredGatewayIDs: registeredGatewayIDs)
        })
        self.clientDatabasePreparation = preparation
        return preparation
    }

    func beginChatLaunchRestore(beforeSnapshot: @escaping @Sendable () async -> Void = {}) -> ChatLaunchRestore? {
        guard !self.isLocalGatewayFixtureEnabled, self.clientDatabases == nil,
              self.clientDatabasePreparation == nil,
              let gatewayID = self.chatTranscriptCacheGatewayID else { return nil }
        let restore = ChatLaunchRestore()
        let selectedAgentID = self.selectedAgentId
        let binding = self.sidebarCredentialBinding
        let preparation = self.startClientDatabasePreparation()
        restore.snapshotTask = Task.detached(priority: .userInitiated) {
            guard let databases = await preparation.task.value else { return restore.finish(nil) }
            await beforeSnapshot()
            let state = try? databases.loadSessionRoutingState(gatewayID: gatewayID)
            let snapshot = await databases.chatLaunchSnapshot(gatewayID: gatewayID) { routing in
                let home: String? = switch state?.roster {
                case let .connectionLocal(_, saved, agentID) where saved == binding: agentID
                case let .confirmed(_, saved, ids) where saved == binding:
                    Self.homeAgentID(ids: ids, selected: selectedAgentID, defaultID: routing.defaultAgentID)
                case nil: selectedAgentID
                default: nil
                }
                return Self.launchTarget(routing: routing, selectedAgentID: home)
            }
            let agentID = snapshot?.target.agentID ?? snapshot?.routing.defaultAgentID.lowercased()
            let agent = snapshot?.agents.first { $0.agentID.lowercased() == agentID }
            var portraits: [String: UIImage] = [:]
            if let agent { portraits[agent.agentID] = agent.avatar.flatMap(AgentIdentityPresentation.image(data:)) }
            restore.finish(.init(databases: databases, snapshot: snapshot, portraits: portraits))
        }
        return restore
    }

    func finishChatLaunchRestore(_ restore: ChatLaunchRestore, within limit: DispatchTimeInterval) {
        guard let result = restore.wait(within: limit), self.clientDatabases == nil else { return }
        self.clientDatabasePreparation = nil
        self.clientDatabases = result.databases
        self.hasPreparedClientDatabases = true
        self.launchRestoredClientDatabases = true
        guard let snapshot = result.snapshot, self.makeChatOfflineStore() != nil,
              GatewayStableIdentifier.matches(self.chatTranscriptCacheGatewayID, snapshot.gatewayID),
              let gatewayKey = GatewayStableIdentifier.key(snapshot.gatewayID) else { return }
        self.cachedAgentIdentitiesMemo = IOSCachedAgentIdentities(
            ownerID: self.chatViewModelOwnerID, agents: snapshot.agents, images: result.portraits)
        self.applyChatSessionRoutingIdentity(snapshot.routing, gatewayKey: gatewayKey)
        let target = OpenClawChatLaunchSnapshot.Target(
            sessionKey: self.chatSessionKey, agentID: self.chatDeliveryAgentId)
        guard target == snapshot.target else { return }
        self.chatPresentation.sync(appModel: self, restoring: snapshot.transcript)
    }

    private nonisolated static func launchTarget(
        routing: OpenClawChatSessionRoutingIdentity,
        selectedAgentID: String?) -> OpenClawChatLaunchSnapshot.Target
    {
        let sessionKey = self.mainSessionKey(
            baseKey: routing.mainSessionKey,
            selectedAgentID: selectedAgentID,
            defaultAgentID: routing.defaultAgentID)
        let agentID = OpenClawChatSessionKey.agentID(from: sessionKey) ??
            self.trimmedOrNil(selectedAgentID) ?? self.trimmedOrNil(routing.defaultAgentID)
        return .init(sessionKey: sessionKey, agentID: agentID?.lowercased())
    }

    private nonisolated func makeClientDatabases(
        directoryURL: URL?,
        legacyDirectories: [URL],
        registeredGatewayIDs: [String]) -> OpenClawClientDatabases?
    {
        guard let directoryURL else { return nil }
        do {
            return try OpenClawClientDatabases(
                directoryURL: directoryURL,
                mediaCacheDirectoryURL: Self.chatMediaCacheDirectory,
                legacyDirectoryURLs: legacyDirectories,
                registeredGatewayIDs: registeredGatewayIDs,
                isWatchAdmissionPaused: { [activeChatOfflineRemovals] id in
                    activeChatOfflineRemovals.withLock { $0.contains(GatewayStableIdentifier.Key(id)) }
                },
                requestWatchImportIfNeeded: { [weak self] in
                    guard WatchMessageLegacyDefaults.hasQueuedMessages else { return false }
                    Task { @MainActor [weak self] in
                        guard WatchMessageLegacyDefaults.hasQueuedMessages else { return }
                        _ = try? await self?.refreshWatchMessageJournal()
                    }
                    return true
                })
        } catch {
            clientDatabaseLogger.error(
                "client databases unavailable: \(error.localizedDescription, privacy: .public)")
            return nil
        }
    }

    var activeGatewayConnectConfig: GatewayConnectConfig? {
        didSet {
            let sameConnection = switch (oldValue, self.activeGatewayConnectConfig) {
            case (nil, nil): true
            case let (previous?, current?): previous.hasSameConnectionInputs(as: current)
            default: false
            }
            if !sameConnection {
                self.pendingForegroundRecovery = nil
                self.invalidateChatSessionRoutingRestore()
            }
            let config = self.activeGatewayConnectConfig
            let changedCredentials = oldValue?.operatorCredentials != config?.operatorCredentials ||
                oldValue?.ingressAuthorization?.principal != config?.ingressAuthorization?.principal ||
                oldValue?.personalTailscaleAuthentication != config?.personalTailscaleAuthentication
            if oldValue?.controlUIInputs != config?.controlUIInputs || changedCredentials {
                self.chatPresentation.viewModel?.resetSessionPullRequests()
                self.sidebarProfileID = nil
                // The restored route can arrive after the disk read on cold launch.
                if self.cachedSidebarOwner != nil,
                   self.cachedSidebarCredentialBinding != self.sidebarCredentialBinding
                {
                    self.cachedSidebarOwner = nil
                }
                if self.cachedSidebarOwner == nil { self.personalSidebarPins = IOSSidebarPins() }
                self.operatorAuthorityGeneration &+= 1
                if GatewayStableIdentifier.matches(
                    self.activeGatewayConnectConfig?.effectiveStableID, self.connectedGatewayID)
                {
                    if changedCredentials, let oldValue, let config,
                       GatewayStableIdentifier.matches(oldValue.effectiveStableID, config.effectiveStableID)
                    {
                        self.retireSelectableAgentRoster(gatewayID: config.effectiveStableID)
                    }
                    self.restoreSelectableAgentRoster()
                }
            }
        }
    }

    private static let watchExecApprovalBridgeStateKey = "watch.execApproval.bridge.state.v1"
    private static let backgroundAliveLastSuccessAtMsKey = "gateway.backgroundAlive.lastSuccessAtMs"
    private static let backgroundAliveLastTriggerKey = "gateway.backgroundAlive.lastTrigger"
    /// Apple allows a background wake about 30 s; silent pushes have no expiration handler.
    private static let backgroundWakeBudgetMs = 25000
    /// Upper bound for holding a wake open for queued chat sends; a slow reconnect leaves less.
    private static let backgroundWakeChatOutboxDrainTimeoutMs = 8000
    private static let preferredCameraFacingKey = "camera.preferredFacing"
    private static let foregroundResumeHealthTimeoutSeconds = 1

    var cameraFlashNonce: Int = 0
    var screenRecordActive: Bool = false
    private(set) var watchMessagingStatus = WatchMessagingStatus(
        supported: false,
        paired: false,
        appInstalled: false,
        reachable: false,
        activationState: "notActivated")

    init(
        camera: any CameraServicing = CameraController(),
        screenRecorder: any ScreenRecordingServicing = ScreenRecordService(),
        locationService: any LocationServicing = LocationService(),
        notificationCenter: NotificationCentering = LiveNotificationCenter(),
        deviceStatusService: any DeviceStatusServicing = DeviceStatusService(),
        photosService: any PhotosServicing = PhotoLibraryService(),
        contactsService: any ContactsServicing = ContactsService(),
        calendarService: any CalendarServicing = CalendarService(),
        remindersService: any RemindersServicing = RemindersService(),
        motionService: any MotionServicing = MotionService(),
        healthSummaryService: any HealthSummaryServicing = HealthSummaryService(),
        watchMessagingService: any WatchMessagingServicing = WatchMessagingService(),
        talkMode: TalkModeManager = TalkModeManager(),
        voiceNoteRecorder: OpenClawVoiceNoteRecorder = OpenClawVoiceNoteRecorder(),
        audioAdmissionInitiallyAllowed: Bool = true,
        operatorGateway: GatewayNodeSession = GatewayNodeSession(),
        restoringSavedGatewayRoute: Bool = false,
        mediaAuthorizationProvider: @escaping @MainActor () -> MediaAuthorizationSnapshot = { .current() })
    {
        let savedGatewayID = GatewaySettingsStore.activeGatewayEntry()?.stableID
        self.savedChatGatewayKey = GatewayStableIdentifier.key(savedGatewayID)
        if restoringSavedGatewayRoute, let stableID = savedGatewayID {
            // A cold launch opens this agent’s main chat. Only an in-app Gateway switch restores its focused chat.
            self.connectedGatewayID = stableID
            self.selectedAgentId = GatewaySettingsStore.loadGatewaySelectedAgentId(stableID: stableID)
        }
        self.camera = camera
        self.preferredCameraFacing = Self.cameraFacingPreference(
            rawValue: UserDefaults.standard.string(forKey: Self.preferredCameraFacingKey))
        self.screenRecorder = screenRecorder
        self.locationService = locationService
        self.locationAuthorizationSnapshot = locationService.authorizationSnapshot()
        self.mediaAuthorizationProvider = mediaAuthorizationProvider
        self.mediaAuthorizationSnapshot = mediaAuthorizationProvider()
        self.notificationCenter = notificationCenter
        self.deviceStatusService = deviceStatusService
        self.photosService = photosService
        self.contactsService = contactsService
        self.calendarService = calendarService
        self.remindersService = remindersService
        self.motionService = motionService
        self.healthSummaryService = healthSummaryService
        self.watchMessagingService = watchMessagingService
        self.talkMode = talkMode
        self.voiceNoteRecorder = voiceNoteRecorder
        self.operatorGateway = operatorGateway
        if restoringSavedGatewayRoute { self.restoreSelectableAgentRoster() }
        // Apply committed registry changes before another UI action can resolve chat ownership.
        let center = NotificationCenter.default
        let registryChanged = GatewaySettingsStore.gatewayRegistryDidChange
        let observer = center
            .addObserver(forName: registryChanged, object: nil, queue: .main) { [weak self] notification in
                let key = GatewayStableIdentifier.key(notification.object as? String)
                MainActor.assumeIsolated {
                    guard let self, self.savedChatGatewayKey != key else { return }
                    self.savedChatGatewayKey = key
                }
            }
        self.gatewayRegistryObservation = AnyCancellable {
            center.removeObserver(observer)
        }
        if !audioAdmissionInitiallyAllowed {
            // The production scene has not reported its initial phase yet. Keep
            // every microphone owner closed until SwiftUI explicitly admits it.
            self.isBackgrounded = true
            self.voiceWake.setSuppressed(true, reason: .background)
            self.talkMode.suspendForBackground()
        }
        // Every TalkMode terminal path reports the exact capture after audio
        // teardown; this callback is the single owner of Voice Wake lease release.
        self.talkMode.setPushToTalkAudioOwnershipEndHandler { [weak self] captureId in
            self?.releasePttVoiceWakeLease(for: captureId)
        }
        self.voiceNoteRecorder.setCaptureAdmissionHandler { [weak self] in
            self?.isBackgrounded == false &&
                self?.isTalkCaptureActive == false &&
                self?.auxiliaryAudioCapture == nil
        }
        self.apnsDeviceTokenHex = UserDefaults.standard.string(forKey: Self.apnsDeviceTokenUserDefaultsKey)
        restorePersistedWatchExecApprovalBridgeState()
        GatewayDiagnostics.bootstrap()
        self.watchMessagingService.setStatusHandler { [weak self] status in
            Task { @MainActor in
                await self?.handleWatchMessagingStatusChanged(status)
            }
        }
        self.watchMessagingService.setChatDeliveryHandler { [weak self] command in
            guard let self else { throw WatchMessagingError.admissionUnavailable }
            try await self.admitWatchChatDelivery(command)
        }
        self.watchMessagingService.setChatDeliveryReceiptAckHandler { [weak self] acknowledgment in
            guard let self else { throw WatchMessagingError.admissionUnavailable }
            let coordinator = try await self.watchChatCoordinator()
            try await coordinator.acknowledge(acknowledgment)
        }
        self.watchMessagingService.setLegacyChatRejectedHandler { [weak self] in
            Task { @MainActor in self?.rejectLegacyWatchChat() }
        }
        self.watchMessagingService.setExecApprovalResolveHandler { [weak self] event in
            Task { @MainActor in
                _ = await self?.handleWatchExecApprovalResolve(event)
            }
        }
        self.watchMessagingService.setExecApprovalSnapshotRequestHandler { [weak self] event in
            Task { @MainActor in
                guard let self else { return }
                // A correlated reply is an acknowledgment of canonical readback, not
                // merely receipt. Always reconcile before echoing the Watch request.
                await self.refreshWatchExecApprovalSnapshotOnDemand(
                    reason: "watch_request",
                    requestId: event.requestId,
                    requestGatewayStableID: event.gatewayStableID,
                    heldApprovals: event.heldApprovals)
            }
        }
        self.watchMessagingService.setAppSnapshotRequestHandler { [weak self] _ in
            Task { @MainActor in
                guard let self else { return }
                await self.flushQueuedWatchMessagesIfAvailable()
                await self.syncWatchAppSnapshot(reason: "watch_app_request", includeChat: true)
            }
        }
        self.watchMessagingService.setAppCommandHandler { [weak self] event in
            Task { @MainActor in
                await self?.handleWatchAppCommand(event)
            }
        }

        self.voiceWake.configure { [weak self] cmd in
            guard let self else { return }
            try await self.sendVoiceTranscript(text: cmd, sessionKey: self.mainSessionKey)
        }
        self.voiceNoteRecorder.onRecordingActiveChanged = { [weak self] isActive in
            self?.voiceWake.setSuppressed(isActive, reason: .voiceNote)
        }

        let enabled = UserDefaults.standard.bool(forKey: "voiceWake.enabled")
        self.voiceWake.setEnabled(enabled)
        self.talkMode.attachGateway(self.operatorGateway)
        // Talk is a state of this run, never restored: a fresh launch starts with it off and does
        // not ask for the microphone. Explicit requests still start it (Start Live Voice, the
        // Watch). Earlier builds kept the last state under this key; drop it so nothing reads
        // a stale value.
        UserDefaults.standard.removeObject(forKey: "talk.enabled")
        self.locationService.setAuthorizationChangeHandler { [weak self] snapshot in
            guard let self else { return }
            self.locationAuthorizationSnapshot = snapshot
            self.reconcileSignificantLocationMonitoring(
                mode: self.locationMode(),
                authorizationStatus: snapshot.authorizationStatus)
        }
    }

    func refreshMediaAuthorizationSnapshot() {
        let snapshot = self.mediaAuthorizationProvider()
        // Publish only real changes; each publication can refresh the gateway registration.
        guard snapshot != self.mediaAuthorizationSnapshot else { return }
        self.mediaAuthorizationSnapshot = snapshot
    }

    func setScenePhase(_ phase: ScenePhase) {
        self.isSceneActive = phase == .active
        self.isEnteringForeground = false
        let keepTalkActive = UserDefaults.standard.bool(forKey: "talk.background.enabled")
        if phase != .active {
            // Foreground probes belong to the active admission that started them;
            // retire that ownership before inactive/background work can be superseded.
            self.foregroundGatewayResumeGeneration &+= 1
            self.foregroundGatewayResumeCheckTask?.cancel()
            self.foregroundGatewayResumeCheckTask = nil
        }
        switch phase {
        case .background:
            self.isBackgrounded = true
            self.isGatewayOverviewStale = true
            // iOS may terminate a suspended app; do not leave typing behind the save pause.
            self.chatPresentation.viewModel?.flushComposerDraftText()
            // This durable reason outlives asynchronous PTT/Talk teardown. A
            // late lease release cannot reopen Voice Wake while backgrounded.
            self.voiceWake.setSuppressed(true, reason: .background)
            // Captures remain owners until cancellation unwinds. Their defers
            // then clear tracking and any auxiliary-audio suppression they own.
            for cancel in self.foregroundCaptureCancellations.values {
                cancel()
            }
            self.backgroundedAt = Date()
            self.beginBackgroundConnectionGracePeriod()
            self.voiceNoteRecorder.interrupt()
            // Backgrounding invalidates both remote PTT and local dictation preparation.
            // Route and PTT events only advance the remote epoch so they cannot cancel
            // transcription-only permission prompts.
            self.talkPttCommandEpoch &+= 1
            self.chatDictationCommandEpoch &+= 1
            let shouldKeepTalkActive = keepTalkActive && self.talkMode.canKeepContinuousTalkActiveInBackground
            self.backgroundTalkKeptActive = shouldKeepTalkActive
            self.talkMode.suspendForBackground(keepActive: shouldKeepTalkActive)
        case .inactive:
            // Background -> inactive is not foreground admission. iOS passes
            // through this phase before active; keep microphone gates closed.
            guard self.isBackgrounded else { break }
            self.isEnteringForeground = true
            self.endBackgroundConnectionGracePeriod(reason: "scene_entering_foreground")
            self.grantBackgroundReconnectLease(seconds: 10, reason: "scene_entering_foreground")
            self.resumeForegroundGatewayIfNeeded()
        case .active:
            self.isBackgrounded = false
            // Permission prompts and Settings changes return through activation.
            self.refreshMediaAuthorizationSnapshot()
            if let clientDatabases, !self.isResettingClientDatabases {
                let registeredGatewayIDs = GatewaySettingsStore.loadGatewayRegistry().entries.map(\.stableID)
                self.resolvePendingChatOfflineRemovals(clientDatabases, registeredGatewayIDs: registeredGatewayIDs)
                let justImported = self.launchRestoredClientDatabases
                self.launchRestoredClientDatabases = false
                if !justImported || clientDatabases.hasUnreadLegacyDatabase {
                    clientDatabases.retryLegacyImport(registeredGatewayIDs: registeredGatewayIDs)
                }
            } else {
                Task { [weak self] in
                    await self?.prepareClientDatabases()
                }
            }
            self.endBackgroundConnectionGracePeriod(reason: "scene_foreground")
            self.clearBackgroundReconnectSuppression(reason: "scene_foreground")
            self.voiceWake.setSuppressed(false, reason: .background)
            let keptActive = self.backgroundTalkKeptActive
            self.backgroundTalkKeptActive = false
            self.talkMode.resumeAfterBackground(wasKeptActive: keptActive)
            Task { [weak self] in
                await self?.resumePendingForegroundNodeActionsIfNeeded(trigger: "scene_active")
            }
            self.resumeForegroundGatewayIfNeeded()
        @unknown default:
            self.isBackgrounded = false
            self.endBackgroundConnectionGracePeriod(reason: "scene_unknown")
            self.clearBackgroundReconnectSuppression(reason: "scene_unknown")
        }
    }

    private var currentForegroundRecovery: ForegroundGatewayRecovery? {
        guard let recovery = self.pendingForegroundRecovery,
              recovery.routeGeneration == self.gatewayRouteGeneration,
              recovery.connectGeneration == self.gatewayConnectGeneration
        else { return nil }
        return recovery
    }

    private func resumeForegroundGatewayIfNeeded() {
        guard self.foregroundGatewayResumeCheckTask == nil else { return }
        if let backgroundedAt {
            self.backgroundedAt = nil
            if self.currentForegroundRecovery == nil, Date().timeIntervalSince(backgroundedAt) >= 3.0 {
                self.pendingForegroundRecovery = ForegroundGatewayRecovery(
                    routeGeneration: self.gatewayRouteGeneration,
                    connectGeneration: self.gatewayConnectGeneration)
            }
        }
        guard let recovery = self.currentForegroundRecovery else {
            self.pendingForegroundRecovery = nil
            return
        }
        self.foregroundGatewayResumeGeneration &+= 1
        let generation = self.foregroundGatewayResumeGeneration
        self.foregroundGatewayResumeCheckTask = Task { @MainActor [weak self] in
            guard let self else { return }
            @MainActor func isCurrent() -> Bool {
                self.foregroundGatewayResumeGeneration == generation &&
                    (!self.isBackgrounded || self.isEnteringForeground) &&
                    !Task.isCancelled && self.currentForegroundRecovery != nil
            }
            defer {
                if self.foregroundGatewayResumeGeneration == generation {
                    self.pendingForegroundRecovery = nil
                    self.foregroundGatewayResumeCheckTask = nil
                }
            }
            guard isCurrent() else { return }
            var unresponsiveRoute: GatewayNodeSessionRoute?
            if self.operatorConnected {
                let probeRoute = await self.operatorGateway.currentRoute() ?? recovery.probedRoute
                guard isCurrent() else { return }
                if let previousRoute = recovery.probedRoute, previousRoute != probeRoute { return }
                self.pendingForegroundRecovery?.probedRoute = probeRoute
                let response = try? await self.operatorGateway.request(
                    method: "health",
                    paramsJSON: nil,
                    timeoutSeconds: Self.foregroundResumeHealthTimeoutSeconds,
                    ifCurrentRoute: probeRoute)
                guard response == nil else { return }
                unresponsiveRoute = probeRoute
            }
            let currentRoute = await self.operatorGateway.currentRoute()
            guard isCurrent(), self.canAutoReconnect,
                  currentRoute == nil || currentRoute == unresponsiveRoute else { return }
            for sleep in self.gatewayRetrySleeps.values {
                sleep.cancel()
            }
            let nodeRoute = await self.nodeGateway.currentRoute()
            guard isCurrent(),
                  await self.operatorGateway.recoverAfterSuspension(replacing: currentRoute),
                  self.isSceneActive || self.isEnteringForeground
            else { return }
            await self.nodeGateway.recoverAfterSuspension(replacing: nodeRoute)
        }
    }

    private func beginBackgroundConnectionGracePeriod() {
        let seconds: TimeInterval = 25
        self.grantBackgroundReconnectLease(seconds: seconds, reason: "scene_background_grace")
        self.endBackgroundConnectionGracePeriod(reason: "restart")
        let taskID = UIApplication.shared.beginBackgroundTask(withName: "gateway-background-grace") { [weak self] in
            Task { @MainActor in
                self?.suppressBackgroundReconnect(reason: "background_grace_expired")
                self?.endBackgroundConnectionGracePeriod(reason: "expired")
            }
        }
        guard taskID != .invalid else {
            self.pushWakeLogger.info("Background grace unavailable: beginBackgroundTask returned invalid")
            return
        }
        self.backgroundGraceTaskID = taskID
        self.pushWakeLogger.info("Background grace started seconds=\(seconds, privacy: .public)")
        self.backgroundGraceTaskTimer = Task { [weak self] in
            guard let self else { return }
            do {
                try await Task.sleep(nanoseconds: UInt64(max(1, seconds) * 1_000_000_000))
            } catch {
                return
            }
            await MainActor.run {
                guard !Task.isCancelled, self.backgroundGraceTaskID == taskID else { return }
                self.suppressBackgroundReconnect(reason: "background_grace_timer")
                self.endBackgroundConnectionGracePeriod(reason: "timer")
            }
        }
    }

    private func endBackgroundConnectionGracePeriod(reason: String) {
        self.backgroundGraceTaskTimer?.cancel()
        self.backgroundGraceTaskTimer = nil
        guard self.backgroundGraceTaskID != .invalid else { return }
        UIApplication.shared.endBackgroundTask(self.backgroundGraceTaskID)
        self.backgroundGraceTaskID = .invalid
        self.pushWakeLogger.info("Background grace ended reason=\(reason, privacy: .public)")
    }

    private func grantBackgroundReconnectLease(seconds: TimeInterval, reason: String) {
        guard self.isBackgrounded else { return }
        let leaseSeconds = max(5, seconds)
        let leaseUntil = Date().addingTimeInterval(leaseSeconds)
        self.backgroundReconnectLeaseUntil = max(self.backgroundReconnectLeaseUntil ?? leaseUntil, leaseUntil)
        let wasSuppressed = self.backgroundReconnectSuppressed
        self.backgroundReconnectSuppressed = false
        let leaseLogMessage =
            "Background reconnect lease reason=\(reason) "
                + "seconds=\(leaseSeconds) wasSuppressed=\(wasSuppressed)"
        self.pushWakeLogger.info("\(leaseLogMessage, privacy: .public)")
    }

    func suppressBackgroundReconnect(reason: String) {
        guard self.isBackgrounded else { return }
        // Established background Talk owns its connections until that turn stops.
        // The ordinary grace deadline must not tear down its active audio.
        guard !self.backgroundTalkKeptActive || !self.talkMode.canKeepContinuousTalkActiveInBackground else { return }
        let hadLease = self.backgroundReconnectLeaseUntil != nil
        let changed = hadLease || !self.backgroundReconnectSuppressed
        self.backgroundReconnectLeaseUntil = nil
        self.backgroundReconnectSuppressed = true
        guard changed else { return }
        let suppressLogMessage =
            "Background reconnect suppressed reason=\(reason) "
                + "disconnect=true"
        self.pushWakeLogger.info("\(suppressLogMessage, privacy: .public)")
        Task { [weak self] in
            guard let self, self.backgroundReconnectSuppressed else { return }
            await self.disconnectGatewaySessionsForRetry()
        }
    }

    private func disconnectGatewaySessionsForRetry() async {
        let generation = self.gatewayRouteGeneration
        await self.operatorGateway.pause()
        guard self.gatewayRouteGeneration == generation else { return }
        await self.nodeGateway.pause()
        guard self.gatewayRouteGeneration == generation, !self.isLocalGatewayFixtureEnabled else { return }
        if self.backgroundReconnectSuppressed {
            self.apply(.stopped, to: .operator, route: nil)
            self.apply(.stopped, to: .node, route: nil)
            self.talkMode.updateGatewayConnected(false)
            if self.isBackgrounded {
                LiveActivityManager.shared.endActivity(reason: "background_idle")
            }
        } else {
            self.apply(.dropped, to: .node, route: nil)
        }
    }

    private func clearBackgroundReconnectSuppression(reason: String) {
        let changed = self.backgroundReconnectSuppressed || self.backgroundReconnectLeaseUntil != nil
        self.backgroundReconnectSuppressed = false
        self.backgroundReconnectLeaseUntil = nil
        guard changed else { return }
        self.pushWakeLogger.info("Background reconnect cleared reason=\(reason, privacy: .public)")
    }

    func setVoiceWakeEnabled(_ enabled: Bool) {
        UserDefaults.standard.set(enabled, forKey: VoiceWakePreferences.enabledKey)
        self.voiceWake.setEnabled(enabled)
        if enabled {
            // If talk is enabled, voice wake should not grab the mic.
            if self.talkMode.isEnabled {
                self.voiceWake.setSuppressed(true, reason: .talk)
            }
        } else {
            self.voiceWake.setSuppressed(false, reason: .talk)
        }
    }

    func setTalkEnabled(_ enabled: Bool) {
        if self.isAppleReviewDemoModeEnabled {
            self.talkMode.setEnabled(false)
            self.talkMode.statusText = "Demo mode only"
            return
        }
        if enabled, self.auxiliaryAudioCapture != nil {
            self.talkMode.setEnabled(false)
            self.talkMode.statusText = "Finish the active audio capture first"
            return
        }
        if enabled {
            self.voiceNoteRecorder.interrupt()
            // Voice wake holds the microphone continuously; talk mode needs exclusive access for STT.
            // When talk is enabled from the UI, prioritize talk and pause voice wake.
            self.voiceWake.setSuppressed(true, reason: .talk)
        } else {
            self.voiceWake.setSuppressed(false, reason: .talk)
            self.cancelTalkPermissionUpgrade(
                resumeOperatorGateway: self.forceOperatorTalkPermissionUpgradeRequest)
        }
        self.talkMode.setEnabled(enabled)
        if enabled {
            // Preserve a known missing scope before an offline config reload can
            // overwrite it; the operator reconnect owns the approval handshake.
            self.requestTalkPermissionUpgradeIfNeeded()
            Task { [weak self] in
                guard let self else { return }
                guard !self.forceOperatorTalkPermissionUpgradeRequest else { return }
                // Runs beside the start's own refresh; a failure must not drop the config that start keeps.
                await self.talkMode.reloadConfig(
                    keepLastGoodOnFailure: self.talkMode.gatewayTalkConfigLoaded,
                    shouldApply: { [weak self] in
                        guard let self else { return false }
                        return self.talkMode.isEnabled && !self.forceOperatorTalkPermissionUpgradeRequest
                    })
                self.requestTalkPermissionUpgradeIfNeeded()
            }
        }
        Task { [weak self] in
            await self?.pushTalkModeToGateway(
                enabled: enabled,
                phase: enabled ? "enabled" : "disabled")
        }
    }

    private func requestTalkPermissionUpgrade() {
        if self.forceOperatorTalkPermissionUpgradeRequest {
            guard case .requestFailed = self.talkMode.gatewayTalkPermissionState else { return }
            self.cancelTalkPermissionUpgrade()
        }
        guard let config = activeGatewayConnectConfig else {
            self.talkMode.gatewayTalkPermissionState = .requestFailed("Gateway is not connected")
            self.talkMode.statusText = "Gateway not connected"
            return
        }
        GatewayDiagnostics.log("talk permission upgrade requested")
        self.talkMode.gatewayTalkPermissionState = .requestingUpgrade
        self.talkMode.statusText = "Requesting Talk approval"
        self.forceOperatorTalkPermissionUpgradeRequest = true
        self.resumeAfterUserAction()
        self.lastGatewayProblem = nil
        self.lastTalkPermissionReconnectAttemptAt = Date()
        self.restartOperatorGatewayForTalkPermissionUpgrade(config)
        self.startTalkPermissionUpgradePolling()
    }

    private func restartOperatorGatewayForTalkPermissionUpgrade(
        _ config: GatewayConnectConfig,
        requiresUpgrade: Bool = true)
    {
        self.operatorGatewayTask?.cancel()
        self.operatorGatewayTask = nil
        let sessionBox = config.webSocketSessionBox()
        let routeGeneration = self.gatewayRouteGeneration
        self.talkPermissionUpgradeReconnectGeneration &+= 1
        let reconnectGeneration = self.talkPermissionUpgradeReconnectGeneration
        self.talkPermissionUpgradeReconnectTask?.cancel()
        self.talkPermissionUpgradeReconnectTask = Task { @MainActor [weak self] in
            guard let self else { return }
            defer { self.finishTalkPermissionUpgradeReconnect(generation: reconnectGeneration) }
            await self.operatorGateway.disconnect()
            guard !Task.isCancelled,
                  !requiresUpgrade || (self.talkMode.isEnabled && self.forceOperatorTalkPermissionUpgradeRequest),
                  self.isCurrentGatewayRoute(
                      generation: routeGeneration,
                      stableID: config.effectiveStableID)
            else { return }
            self.startOperatorGatewayLoop(
                config: config,
                sessionBox: sessionBox)
        }
    }

    private func requestTalkPermissionUpgradeIfNeeded() {
        guard Self.shouldRequestTalkPermissionUpgrade(
            isTalkEnabled: self.talkMode.isEnabled,
            state: self.talkMode.gatewayTalkPermissionState)
        else { return }
        self.requestTalkPermissionUpgrade()
    }

    nonisolated static func shouldRequestTalkPermissionUpgrade(
        isTalkEnabled: Bool,
        state: TalkGatewayPermissionState) -> Bool
    {
        guard isTalkEnabled else { return false }
        return switch state {
        case .missingScope, .requestFailed:
            true
        default:
            false
        }
    }

    private func startTalkPermissionUpgradePolling() {
        self.talkPermissionUpgradeTask?.cancel()
        self.talkPermissionUpgradeTask = Task { @MainActor [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(nanoseconds: 3_000_000_000)
                guard !Task.isCancelled, let self else { return }
                await self.pollTalkPermissionUpgrade()
                guard self.talkMode.gatewayTalkPermissionState.isApprovalRequestInProgress else { return }
            }
        }
    }

    private func cancelTalkPermissionUpgrade(resumeOperatorGateway: Bool = false) {
        self.forceOperatorTalkPermissionUpgradeRequest = false
        self.talkPermissionUpgradeTask?.cancel()
        self.talkPermissionUpgradeTask = nil
        self.talkPermissionUpgradeReconnectGeneration &+= 1
        self.talkPermissionUpgradeReconnectTask?.cancel()
        self.talkPermissionUpgradeReconnectTask = nil
        self.lastTalkPermissionReconnectAttemptAt = nil
        guard resumeOperatorGateway, let config = self.activeGatewayConnectConfig else { return }

        // A scope-upgrade attempt can pause the shared operator reconnect loop for approval.
        // Cancelling Talk must replace that attempt with the normal stored-auth connection.
        if let operatorProblem = self.operatorGatewayProblem, self.lastGatewayProblem == operatorProblem {
            self.lastGatewayProblem = nil
        }
        self.resumeAfterUserAction(only: .operator)
        self.restartOperatorGatewayForTalkPermissionUpgrade(config, requiresUpgrade: false)
    }

    private func pollTalkPermissionUpgrade() async {
        guard self.talkMode.gatewayTalkPermissionState.isApprovalRequestInProgress,
              self.operatorTalkHydrationGeneration == nil
        else { return }
        guard let config = activeGatewayConnectConfig else {
            self.forceOperatorTalkPermissionUpgradeRequest = false
            self.talkMode.gatewayTalkPermissionState = .requestFailed("Gateway is not connected")
            self.talkMode.statusText = "Gateway not connected"
            return
        }

        let now = Date()
        if let lastTalkPermissionReconnectAttemptAt,
           now.timeIntervalSince(lastTalkPermissionReconnectAttemptAt) < 6
        {
            return
        }
        // The operator loop owns handshake retries. Polling only resumes an operator paused for
        // approval; a rate limit or rejected credential waits for the user's Retry, and an active
        // attempt never gets a timeout imposed.
        guard self.operatorGatewayProblem?.needsPairingApproval == true,
              self.talkPermissionUpgradeReconnectTask == nil
        else { return }
        GatewayDiagnostics.log("talk permission approval poll reconnect")
        self.lastTalkPermissionReconnectAttemptAt = now
        // The problem stays readable until the retried attempt succeeds or pauses again.
        self.resumeAfterUserAction(only: .operator)
        self.restartOperatorGatewayForTalkPermissionUpgrade(config)
    }

    private func finishTalkPermissionUpgradeReconnect(generation: UInt64) {
        guard self.talkPermissionUpgradeReconnectGeneration == generation else { return }
        self.talkPermissionUpgradeReconnectTask = nil
    }

    func setTalkSpeakerphoneEnabled(_ enabled: Bool) {
        UserDefaults.standard.set(enabled, forKey: TalkDefaults.speakerphoneEnabledKey)
        self.talkMode.applyAudioRoutePreferenceChanged()
    }

    func requestLocationPermissions(
        mode: OpenClawLocationMode,
        isCurrent: @MainActor () -> Bool = { true }) async -> Bool
    {
        guard !Task.isCancelled, isCurrent() else { return false }
        guard mode != .off else {
            self.reconcileSignificantLocationMonitoring(
                mode: mode,
                authorizationStatus: self.locationService.authorizationStatus())
            return true
        }
        let status = await locationService.ensureAuthorization(mode: mode, isCurrent: isCurrent)
        guard !Task.isCancelled, isCurrent() else { return false }
        self.reconcileSignificantLocationMonitoring(mode: mode, authorizationStatus: status)
        return status == .authorizedAlways || status == .authorizedWhenInUse
    }

    private func reconcileSignificantLocationMonitoring(
        mode: OpenClawLocationMode,
        authorizationStatus: CLAuthorizationStatus)
    {
        guard mode == .always, authorizationStatus == .authorizedAlways else {
            self.locationService.setBackgroundLocationUpdatesEnabled(false)
            self.locationService.stopMonitoringSignificantLocationChanges()
            return
        }
        SignificantLocationMonitor.startIfNeeded(
            locationService: self.locationService,
            locationMode: mode,
            gateway: self.nodeGateway,
            beforeSend: { [weak self] in
                await self?.handleSignificantLocationWakeIfNeeded()
            })
    }

    private static let apnsDeviceTokenUserDefaultsKey = "push.apns.deviceTokenHex"

    private func refreshBrandingFromGateway(shouldApply: () -> Bool = { true }) async {
        self.isBrandingStale = true
        do {
            guard let sourceGatewayID = self.chatTranscriptCacheGatewayID,
                  let sourceRoute = await operatorGateway.currentRoute(ifGatewayID: sourceGatewayID)
            else { return }
            let res = try await operatorGateway.request(
                method: "config.get",
                paramsJSON: "{}",
                timeoutSeconds: 8,
                ifCurrentRoute: sourceRoute)
            guard let json = try JSONSerialization.jsonObject(with: res) as? [String: Any] else { return }
            guard let config = json["config"] as? [String: Any] else { return }
            let session = config["session"] as? [String: Any]
            let mainKey = SessionKey.normalizeMainKey(session?["mainKey"] as? String)
            let scope = (session?["scope"] as? String) ?? "per-sender"
            let accentHex = ColorHexSupport.gatewayUserAccentHex(configUI: config["ui"] as? [String: Any])
            let profileAccentHex = await self.fetchProfileAccentHex(ifCurrentRoute: sourceRoute)
            guard shouldApply(),
                  GatewayStableIdentifier.matches(self.chatTranscriptCacheGatewayID, sourceGatewayID)
            else { return }
            self.mainSessionBaseKey = mainKey
            self.gatewaySessionScope = scope
            self.gatewayAccentColorHex = profileAccentHex ?? accentHex
            if !self.isBackgrounded { self.isBrandingStale = false }
            self.synchronizeTalkSessionKey()
        } catch {
            // Best-effort only.
        }
    }

    /// Caller's per-profile accent (users.prefs.get). nil covers every
    /// non-authoritative outcome — profile-less connections
    /// (no_durable_identity), older gateways without the method, and malformed
    /// stored values — so the gateway accent stays the fallback.
    private func fetchProfileAccentHex(ifCurrentRoute sourceRoute: GatewayNodeSessionRoute) async -> String? {
        do {
            let res = try await operatorGateway.request(
                method: "users.prefs.get",
                paramsJSON: #"{"keys":["ui.accent"]}"#,
                timeoutSeconds: 8,
                ifCurrentRoute: sourceRoute)
            return try GatewayUserPreferences.decodeProfileAccentHex(res)
        } catch {
            return nil
        }
    }

    private func refreshAgentsFromGateway(shouldApply: () -> Bool = { true }) async {
        guard !self.rosterRequiresReconnection else { return }
        self.rosterRefreshGeneration &+= 1
        let refresh = self.rosterRefreshGeneration
        self.liveHomeRetryRoster?.invalidateRetries()
        self.isRefreshingAgentRoster = true
        defer {
            if self.rosterRefreshGeneration == refresh { self.isRefreshingAgentRoster = false }
        }
        let generation = self.operatorAuthorityGeneration
        guard let sourceGatewayID = self.chatTranscriptCacheGatewayID else { return }
        // Reading the keychain only at request time would let an old socket
        // authorize an entirely new pairing between two sidebar visits.
        let binding = self.admittedRosterBinding
        func isCurrent() -> Bool {
            guard shouldApply(), !Task.isCancelled, self.operatorConnected,
                  self.operatorAuthorityGeneration == generation, self.rosterRefreshGeneration == refresh,
                  GatewayStableIdentifier.matches(self.chatTranscriptCacheGatewayID, sourceGatewayID)
            else { return false }
            guard self.sidebarCredentialBinding == binding else {
                // Do not associate a response on the old socket with a new pairing.
                self.retireSelectableAgentRoster(gatewayID: sourceGatewayID)
                self.rosterRequiresReconnection = true
                self.gatewayAgentRosterLoadFailed = true
                return false
            }
            return true
        }
        guard isCurrent() else { return }
        guard await self.prepareChatOfflineStore() != nil, let databases = self.clientDatabases else {
            if isCurrent() { self.blockUnsavedRoster(gatewayID: sourceGatewayID) }
            return
        }
        let storageGeneration = self.chatTranscriptCacheGeneration
        guard let sourceRoute = await self.operatorGateway.currentRoute(ifGatewayID: sourceGatewayID),
              isCurrent() else { return }
        do {
            let request = OpenClawChatGatewayRequests.agentsList(timeoutMs: 8000)
            let res = try await operatorGateway.request(
                request,
                ifCurrentRoute: sourceRoute)
            let decoded = try JSONDecoder().decode(AgentsListResult.self, from: res)
            let routingIdentity = OpenClawChatSessionRoutingIdentity(
                scope: decoded.scope.value as? String,
                mainSessionKey: decoded.mainkey,
                defaultAgentID: decoded.defaultid)
            // A later users.self can succeed after the initial profile read failed.
            let recoveredProfile = self.sidebarProfileID == nil
                ? await self.operatorGateway.currentReactionAccess(ifCurrentRoute: sourceRoute)?.userID
                : nil
            guard await self.operatorGateway.currentRoute(ifGatewayID: sourceGatewayID) == sourceRoute,
                  isCurrent(), self.chatTranscriptCacheGeneration == storageGeneration,
                  self.clientDatabases === databases, self.makeChatOfflineStore() != nil else { return }
            if let recoveredProfile {
                self.sidebarProfileID = recoveredProfile
                self.restoreSelectableAgentRoster()
            }
            guard let routingIdentity else {
                self.retireSelectableAgentRoster(gatewayID: sourceGatewayID)
                self.gatewayAgentRosterLoadFailed = true
                return
            }
            let roster: OpenClawSelectableAgentRoster
            var selection = self.selectedAgentId
            do {
                let gatewayKey = GatewayStableIdentifier.Key(sourceGatewayID)
                let paused = self.pausedChatRoute.flatMap { $0.gateway == gatewayKey ? $0 : nil }
                let ids = decoded.agents.filter(\.isSelectableAgent).map(\.id)
                if let paused, let profile = paused.profileID, self.sidebarProfileID == nil {
                    roster = .connectionLocal(profileID: profile, credentialBinding: paused.binding, homeAgentID: nil)
                } else if let binding, let profileID = self.sidebarProfileID {
                    roster = .confirmed(profileID: profileID, credentialBinding: binding, ids: ids)
                } else {
                    let previous = try databases.loadSessionRoutingState(gatewayID: sourceGatewayID)
                    if selection == nil, binding == nil, previous.identity?.contract == routingIdentity.contract,
                       case let .connectionLocal(savedProfile, nil, home?) = previous.roster,
                       savedProfile == nil || self.sidebarProfileID == nil || savedProfile == self.sidebarProfileID,
                       ids.contains(home),
                       GatewaySettingsStore.loadGatewaySelectedAgentId(stableID: sourceGatewayID) == home
                    {
                        selection = home
                    }
                    let home = Self.homeAgentID(
                        ids: ids, selected: selection, defaultID: routingIdentity.defaultAgentID)
                    roster = .connectionLocal(
                        profileID: self.sidebarProfileID ?? previous.roster?.owner?.profileID,
                        credentialBinding: binding,
                        homeAgentID: home)
                }
                try databases.saveSessionRoutingState(
                    gatewayID: sourceGatewayID, identity: routingIdentity, roster: roster)
                guard self.resumeChatRoute(gatewayKey, roster: roster, binding: binding) else { return }
            } catch {
                self.blockUnsavedRoster(gatewayID: sourceGatewayID)
                return
            }
            self.selectedAgentId = selection
            self.gatewayDefaultAgentId = routingIdentity.defaultAgentID
            self.gatewaySessionScope = routingIdentity.scope
            self.chatSessionRoutingGatewayKey = GatewayStableIdentifier.key(sourceGatewayID)
            self.applyMainSessionKey(routingIdentity.mainSessionKey)
            if !self.isBackgrounded { self.isAgentListStale = false }
            self.applyGatewayAgentRoster(decoded.agents)
            if case let .connectionLocal(_, binding, home) = roster {
                self.liveHomeRetryRoster = OpenClawChatLiveHomeRoster(
                    gatewayID: sourceGatewayID, route: routingIdentity, roster: roster)
                self.offlineAgentAccess = .existingHome(agentID: home, binding: binding)
            }
        } catch {
            guard await self.operatorGateway.currentRoute(ifGatewayID: sourceGatewayID) == sourceRoute,
                  isCurrent() else { return }
            self.gatewayAgentRosterLoadFailed = true
        }
    }

    func refreshSidebarAgentRoster() async {
        // Session-only operators don't receive config.changed. Revalidate on drawer
        // open, leaving the initial load and an explicit retry to their own callers.
        guard self.operatorConnected,
              self.newChatAgents != nil || self.pausedChatRoute?.saveFailed == false else { return }
        await self.refreshAgentsFromGateway()
    }

    func retryGatewayAgentRoster(reconnect: (String) async -> Void = { _ in }) async {
        guard self.showsGatewayAgentRosterRetry, !self.isRetryingGatewayAgentRoster else { return }
        let generation = self.operatorAuthorityGeneration
        self.isRetryingGatewayAgentRoster = true
        if self.rosterRequiresReconnection || !self.operatorConnected {
            if let gatewayID = self.chatTranscriptCacheGatewayID { await reconnect(gatewayID) }
        } else {
            await self.refreshAgentsFromGateway()
        }
        if self.operatorAuthorityGeneration == generation {
            self.isRetryingGatewayAgentRoster = false
        }
    }

    func refreshGatewayOverviewIfConnected() async {
        guard self.operatorConnected else { return }
        self.isGatewayOverviewStale = true
        let generation = self.foregroundGatewayResumeGeneration
        func isCurrent() -> Bool {
            self.foregroundGatewayResumeGeneration == generation && self.operatorConnected && !Task.isCancelled
        }
        if let check = self.foregroundGatewayResumeCheckTask {
            GatewayDiagnostics.log("gateway overview refresh deferred reason=foreground_resume_check")
            let ready = try? await AsyncTimeout.withTimeout(
                seconds: Double(Self.foregroundResumeHealthTimeoutSeconds),
                onTimeout: { CancellationError() },
                operation: {
                    await check.value
                    return !check.isCancelled
                })
            guard ready == true, self.foregroundGatewayResumeCheckTask == nil, isCurrent() else { return }
        }
        await self.refreshBrandingFromGateway(shouldApply: isCurrent)
        guard isCurrent() else { return }
        await self.refreshAgentsFromGateway(shouldApply: isCurrent)
    }

    func applyGatewayAgentRoster(_ agents: [AgentSummary]) {
        self.offlineAgentAccess = .needsRoster
        self.gatewayAgents = agents
        self.gatewayAgentRosterLoadFailed = false
        // A local draft has no session row to reopen. Keep its owner and contents
        // until access returns or the user explicitly moves it to another agent.
        let focusedDraft = self.chatPresentation.viewModel.flatMap { draft in
            draft.ownsNewChatDraft && draft.sessionKey == self.focusedChatSessionKey ? draft : nil
        }
        let keepDraft = focusedDraft.map {
            !$0.isNewChatDraft || $0.isSubmittingDraft || $0.hasDraftToSend ||
                $0.replyTarget != nil || $0.isAttachmentOwnerPinned
        } ?? false
        if let selected = Self.trimmedOrNil(self.selectedAgentId),
           !agents.contains(where: { $0.id == selected && $0.isSelectableAgent })
        {
            let focusedAgent = self.focusedChatSessionKey.flatMap { OpenClawChatSessionKey.agentID(from: $0) }
                ?? self.focusedRowAgentID
            let stillAllowed = agents.contains { $0.isSelectableAgent && $0.id == focusedAgent }
            self.setSelectedAgentId(nil, preservingFocusedChatSession: keepDraft || stillAllowed)
        }
        // While a refresh is in progress the picker is gated; judge the draft
        // against the incoming list, not the temporarily disabled picker.
        if let focusedDraft, !keepDraft,
           let id = OpenClawChatSessionKey.agentID(from: focusedDraft.sessionKey),
           !agents.contains(where: { $0.isSelectableAgent && $0.id == id })
        {
            self.focusChatSession(nil)
        }
        self.synchronizeTalkSessionKey()
    }

    private func updateConnectionLocalHome(gatewayID: String, selected: String?) -> Bool {
        guard GatewayStableIdentifier.matches(self.chatTranscriptCacheGatewayID, gatewayID),
              self.makeChatOfflineStore() != nil, let clientDatabases else { return false }
        do {
            let state = try clientDatabases.loadSessionRoutingState(gatewayID: gatewayID)
            guard case let .connectionLocal(profile, binding, _) = state.roster,
                  !self.operatorConnected || binding == self.admittedRosterBinding,
                  binding == self.sidebarCredentialBinding,
                  let identity = state.identity, identity.contract == self.chatSessionRoutingContract
            else {
                self.discardAgentRoster()
                self.gatewayAgentRosterLoadFailed = true
                return false
            }
            guard let agents = self.newChatAgents else {
                return self.pendingReconnectChoices != nil
            }
            let home = Self.homeAgentID(ids: agents.map(\.id), selected: selected, defaultID: identity.defaultAgentID)
            let roster = OpenClawSelectableAgentRoster.connectionLocal(
                profileID: profile, credentialBinding: binding, homeAgentID: home)
            try clientDatabases.saveSessionRoutingState(gatewayID: gatewayID, identity: nil, roster: roster)
            self.liveHomeRetryRoster = OpenClawChatLiveHomeRoster(gatewayID: gatewayID, route: identity, roster: roster)
            self.offlineAgentAccess = .existingHome(agentID: home, binding: binding)
            return true
        } catch {
            self.blockUnsavedRoster(gatewayID: gatewayID)
            return false
        }
    }

    func setSelectedAgentId(_ agentId: String?, preservingFocusedChatSession: Bool = false) {
        let trimmed = (agentId ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let nextSelectedAgentId = trimmed.isEmpty ? nil : trimmed
        guard self.pausedChatRoute == nil else { return }
        if let nextSelectedAgentId, let agents = self.sidebarAgentChoices,
           !agents.contains(where: { $0.id == nextSelectedAgentId }) { return }
        let currentSelectedAgentId = self.selectedAgentId?.trimmingCharacters(in: .whitespacesAndNewlines)
        let selectedAgentChanged = currentSelectedAgentId != nextSelectedAgentId
        let stableID = GatewayStableIdentifier.exact(self.connectedGatewayID)
        if selectedAgentChanged, let stableID, case .existingHome = self.offlineAgentAccess {
            guard self.updateConnectionLocalHome(gatewayID: stableID, selected: nextSelectedAgentId) else { return }
        }
        if selectedAgentChanged {
            // Watch-started Talk may already target the next agent, so its key
            // comparison cannot retire recognition captured for the old agent.
            self.voiceWake.discardCaptureForRouteChange()
        }
        self.selectedAgentId = nextSelectedAgentId
        if let stableID {
            GatewaySettingsStore.saveGatewaySelectedAgentId(
                stableID: stableID,
                agentId: self.selectedAgentId)
        }
        if selectedAgentChanged {
            if !preservingFocusedChatSession {
                self.focusedChatSessionKey = nil
                if let stableID {
                    self.bareRowFocus[GatewayStableIdentifier.Key(stableID)] = nil
                    GatewaySettingsStore.saveGatewayFocusedChatSessionKey(stableID: stableID, sessionKey: nil)
                }
            }
            self.shareDeliveryChannel = nil
            self.shareDeliveryTo = nil
        }
        self.synchronizeTalkSessionKey()
        self.updateShareRelayRouteIfConfigured()
        if selectedAgentChanged {
            // Delivery metadata belongs to the selected agent. Rehydrate it
            // after the selection commit; request-time identity fences stale replies.
            Task { [weak self] in
                await self?.refreshShareRouteFromGateway()
            }
        }
    }

    private func startOperatorEventSync(
        subscription: GatewayServerEventSubscription,
        operatorRoute: GatewayNodeSessionRoute,
        shouldContinue: @escaping @MainActor @Sendable () -> Bool)
    {
        self.operatorEventTask?.cancel()
        self.operatorEventTask = Task { [weak self] in
            defer { subscription.cancel() }
            guard let self, shouldContinue() else { return }
            self.schedulePendingApprovalInboxRefresh(
                expectedOperatorRoute: operatorRoute,
                shouldContinue: shouldContinue)
            for await evt in subscription.events {
                if Task.isCancelled || !shouldContinue() { return }
                guard evt.payload != nil else { continue }
                await self.handleOperatorGatewayServerEvent(
                    evt,
                    expectedOperatorRoute: operatorRoute,
                    shouldContinue: shouldContinue)
            }
        }
    }

    static func makeOperatorEventSubscription(gateway: GatewayNodeSession) async -> GatewayServerEventSubscription {
        // This owner handles settings and approvals, not transcript traffic.
        // Keep chat/agent bursts off its MainActor loop and out of its buffer.
        await gateway.makeServerEventSubscription(bufferingNewest: 200, matching: { frame in
            switch frame.event {
            case "ui.command", "config.changed", "users.prefs.changed", "voicewake.changed",
                 "exec.approval.requested", "plugin.approval.requested", "openclaw.approval.requested",
                 "exec.approval.resolved", "plugin.approval.resolved", "openclaw.approval.resolved": true
            default: false
            }
        })
    }

    private func handleDesktopCommand(
        _ payload: AnyCodable,
        expectedOperatorRoute: GatewayNodeSessionRoute?,
        shouldContinue: @escaping @MainActor @Sendable () -> Bool) async
    {
        struct Command: Decodable {
            let kind: String
            let panel: String?
            let open: Bool
            let environmentId: String?
        }
        struct Payload: Decodable {
            let command: Command
            let sessionKey: String
            let agentId: String
        }
        guard UIApplication.shared.applicationState == .active,
              self.chatPresentation.isCurrent(appModel: self),
              let model = self.chatPresentation.viewModel,
              let decoded = try? GatewayPayloadDecoding.decode(payload, as: Payload.self),
              decoded.command.kind == "panel", decoded.command.panel == "desktop",
              !decoded.command.open ||
              decoded.command.environmentId?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty == false,
              !decoded.agentId.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        else { return }
        let intent = DesktopCommandPresentation(
            sourceID: decoded.command.environmentId,
            open: decoded.command.open,
            sessionKey: decoded.sessionKey,
            agentID: decoded.agentId,
            authorityGeneration: self.operatorAuthorityGeneration)
        guard intent.matches(model) else { return }
        let presentationID = self.chatPresentation.presentationID
        if let expectedOperatorRoute {
            guard await self.operatorGateway.currentRoute() == expectedOperatorRoute,
                  shouldContinue() else { return }
        }
        guard self.chatPresentation.presentationID == presentationID,
              intent.authorityGeneration == self.operatorAuthorityGeneration,
              intent.matches(model), UIApplication.shared.applicationState == .active
        else { return }
        self.pendingDesktopCommand = intent
    }

    func handleOperatorGatewayServerEvent(
        _ evt: EventFrame,
        expectedOperatorRoute: GatewayNodeSessionRoute? = nil,
        shouldContinue: @escaping @MainActor @Sendable () -> Bool = { true }) async
    {
        guard shouldContinue(), let payload = evt.payload else { return }
        switch evt.event {
        case "ui.command":
            await self.handleDesktopCommand(
                payload,
                expectedOperatorRoute: expectedOperatorRoute,
                shouldContinue: shouldContinue)
        case "config.changed":
            struct Changed: Decodable { let changedPaths: [String] }
            // Logging verbosity cannot change the accent or the session route. For other
            // paths (including indirect changes and older gateways), read the snapshot.
            let paths = (try? GatewayPayloadDecoding.decode(payload, as: Changed.self))?.changedPaths ?? []
            if !paths.isEmpty, paths.allSatisfy({ $0 == "logging.level" || $0 == "logging.consoleLevel" }) {
                return
            }
            if paths.contains(where: {
                $0 == "agents" || $0.hasPrefix("agents.") || $0 == "gateway.roles" || $0.hasPrefix("gateway.roles.")
            }) {
                self.clearLiveRoster(keepingRoute: true)
                await self.refreshAgentsFromGateway(shouldApply: shouldContinue)
                guard shouldContinue() else { return }
            }
            self.isAgentListStale = true
            await self.refreshBrandingFromGateway(shouldApply: shouldContinue)
        case "users.prefs.changed":
            struct Changed: Decodable { let keys: [String] }
            let keys = (try? GatewayPayloadDecoding.decode(payload, as: Changed.self))?.keys
            if keys?.contains(IOSSidebarPins.preferenceKey) == true {
                await self.refreshPersonalSidebarPins()
            }
            // An event without readable keys does not tell us which preference changed.
            if keys?.contains("ui.accent") != false {
                await self.refreshBrandingFromGateway(shouldApply: shouldContinue)
            }
        case "voicewake.changed":
            struct Payload: Decodable { var triggers: [String] }
            guard let decoded = try? GatewayPayloadDecoding.decode(payload, as: Payload.self) else { return }
            let triggers = VoiceWakePreferences.sanitizeTriggerWords(decoded.triggers)
            VoiceWakePreferences.saveTriggerWords(triggers)
        case "exec.approval.requested", "plugin.approval.requested", "openclaw.approval.requested":
            await self.handleRequestedApprovalGatewayEvent(
                payload,
                expectedOperatorRoute: expectedOperatorRoute,
                shouldContinue: shouldContinue)
        case "exec.approval.resolved", "plugin.approval.resolved", "openclaw.approval.resolved":
            await self.handleResolvedApprovalGatewayEvent(
                payload,
                event: evt.event,
                expectedOperatorRoute: expectedOperatorRoute,
                shouldContinue: shouldContinue)
        default:
            return
        }
    }

    private func handleResolvedApprovalGatewayEvent(
        _ payload: AnyCodable,
        event: String,
        expectedOperatorRoute: GatewayNodeSessionRoute?,
        shouldContinue: @escaping @MainActor @Sendable () -> Bool) async
    {
        guard let approvalId = Self.execApprovalEventID(from: payload) else { return }
        let approvalKind: ApprovalKind = switch event {
        case "plugin.approval.resolved": .plugin
        case "openclaw.approval.resolved": .systemAgent
        default: .exec
        }
        guard let context = await self.operatorRouteForExecApproval(
            sourceReason: "resolved_event",
            expectedOperatorRoute: expectedOperatorRoute,
            shouldContinue: shouldContinue)
        else {
            self.appendPendingExecApprovalResolvedPush(ApprovalNotificationPrompt(
                approvalId: approvalId,
                gatewayDeviceId: nil,
                kind: approvalKind))
            return
        }
        self.approvalInboxRefreshGeneration &+= 1
        let reconciled = await handleExecApprovalResolvedForCurrentGateway(
            approvalId: approvalId,
            approvalKind: approvalKind,
            routeContext: context,
            shouldContinue: shouldContinue)
        if !reconciled, shouldContinue() {
            self.appendPendingExecApprovalResolvedPush(ApprovalNotificationPrompt(
                approvalId: approvalId,
                gatewayDeviceId: nil,
                kind: approvalKind))
        }
        self.schedulePendingApprovalInboxRefresh(
            expectedOperatorRoute: expectedOperatorRoute,
            shouldContinue: shouldContinue)
    }

    private func handleRequestedApprovalGatewayEvent(
        _ payload: AnyCodable,
        expectedOperatorRoute: GatewayNodeSessionRoute?,
        shouldContinue: @escaping @MainActor @Sendable () -> Bool) async
    {
        guard let approvalId = Self.execApprovalEventID(from: payload) else { return }
        if let expectedOperatorRoute {
            guard await self.operatorGateway.currentRoute() == expectedOperatorRoute,
                  shouldContinue()
            else { return }
        }
        self.approvalInboxRefreshGeneration &+= 1
        let discovery = try? GatewayPayloadDecoding.decode(payload, as: ApprovalInboxDiscovery.self)
        let attentionSource = discovery.flatMap { discovery -> ApprovalAttentionSource? in
            guard discovery.createdAtMs.isFinite, discovery.createdAtMs >= 0,
                  discovery.expiresAtMs.isFinite,
                  discovery.expiresAtMs > Date().timeIntervalSince1970 * 1000
            else { return nil }
            return Self.approvalAttentionSource(
                discovery, authorityGeneration: self.operatorAuthorityGeneration)
        }
        if let gatewayStableID = self.currentExecApprovalGatewayStableID() {
            self.appendPendingPersistedExecApprovalReadback(
                approvalId: approvalId,
                gatewayStableID: gatewayStableID)
        }
        if attentionSource?.sessionKey == nil {
            await self.presentNotificationPermissionGuidanceForExecApprovalIfNeeded(
                approvalId: approvalId,
                shouldApply: shouldContinue)
        }
        guard shouldContinue() else { return }
        await self.presentExecApprovalPrompt(
            approvalId: approvalId,
            notificationPush: nil,
            expectedOperatorRoute: expectedOperatorRoute,
            attentionSource: attentionSource,
            shouldContinue: shouldContinue)
        self.schedulePendingApprovalInboxRefresh(
            expectedOperatorRoute: expectedOperatorRoute,
            shouldContinue: shouldContinue)
    }

    nonisolated static func execApprovalEventID(from payload: AnyCodable) -> String? {
        guard let decoded = try? GatewayPayloadDecoding.decode(
            payload,
            as: ExecApprovalGatewayEventPayload.self)
        else {
            return nil
        }
        return ExecApprovalIdentifier.exact(decoded.id)
    }

    nonisolated static func execApprovalInboxKey(
        approvalID: String,
        gatewayStableID: String?) -> ExecApprovalInboxKey?
    {
        guard let approvalID = ExecApprovalIdentifier.key(approvalID),
              let gatewayID = GatewayStableIdentifier.key(gatewayStableID)
        else { return nil }
        return ExecApprovalInboxKey(
            approvalID: approvalID,
            gatewayID: gatewayID)
    }

    static func execApprovalInboxKey(_ prompt: ExecApprovalPrompt?) -> ExecApprovalInboxKey? {
        guard let prompt else { return nil }
        return self.execApprovalInboxKey(
            approvalID: prompt.id,
            gatewayStableID: prompt.gatewayStableID)
    }

    private func beginExecApprovalResolutionAttempt(
        approvalID: String,
        gatewayStableID: String) -> ExecApprovalResolutionAttempt?
    {
        guard let key = Self.execApprovalInboxKey(
            approvalID: approvalID,
            gatewayStableID: gatewayStableID),
            self.activeExecApprovalResolutionAttempts[key] == nil,
            self.execApprovalUncertainties[key] == nil,
            self.terminalExecApprovals[key] == nil
        else { return nil }
        let attempt = ExecApprovalResolutionAttempt(key: key, token: UUID())
        self.activeExecApprovalResolutionAttempts[key] = ExecApprovalResolutionAttemptState(
            token: attempt.token,
            writeInFlight: true)
        return attempt
    }

    private func isActiveExecApprovalResolutionAttempt(
        _ attempt: ExecApprovalResolutionAttempt) -> Bool
    {
        self.activeExecApprovalResolutionAttempts[attempt.key]?.token == attempt.token
    }

    private func markExecApprovalResolutionWriteSettled(
        _ attempt: ExecApprovalResolutionAttempt)
    {
        guard var state = self.activeExecApprovalResolutionAttempts[attempt.key],
              state.token == attempt.token
        else { return }
        state.writeInFlight = false
        self.activeExecApprovalResolutionAttempts[attempt.key] = state
    }

    private func finishExecApprovalResolutionAttempt(
        _ attempt: ExecApprovalResolutionAttempt)
    {
        guard self.isActiveExecApprovalResolutionAttempt(attempt) else { return }
        self.activeExecApprovalResolutionAttempts.removeValue(forKey: attempt.key)
        self.schedulePendingWatchExecApprovalResolutionFlush()
    }

    private func markExecApprovalResolutionUncertain(
        approvalID: String,
        gatewayStableID: String,
        message: String)
    {
        guard let key = Self.execApprovalInboxKey(
            approvalID: approvalID,
            gatewayStableID: gatewayStableID),
            self.terminalExecApprovals[key] == nil
        else { return }
        // A lost write response is neither pending nor terminal truth. Keep this exact
        // owner frozen across dismissal until approval.get classifies it canonically.
        self.execApprovalUncertainties[key] = ExecApprovalUncertaintyState(
            token: UUID(),
            message: message)
        _ = Self.appendPendingApproval(
            PersistedExecApprovalReadback(approvalId: approvalID, gatewayStableID: gatewayStableID),
            to: &self.pendingPersistedExecApprovalReadbacks,
            key: Self.persistedExecApprovalReadbackKey,
            sortedBy: Self.persistedExecApprovalReadbackSortsBefore)
        self.persistWatchExecApprovalBridgeState()
        guard Self.execApprovalInboxKey(self.pendingExecApprovalPrompt) == key else { return }
        self.pendingExecApprovalPromptResolving = true
        self.pendingExecApprovalPromptErrorText = message
        self.pendingExecApprovalPromptOutcome = nil
    }

    private func recordCanonicalExecApprovalFetchOutcome(
        _ outcome: ExecApprovalPromptFetchOutcome,
        fence: ExecApprovalReadbackFence?) -> ExecApprovalPromptFetchOutcome
    {
        guard case let .loaded(prompt) = outcome,
              let promptKey = Self.execApprovalInboxKey(prompt),
              let fence,
              promptKey == fence.key,
              let uncertaintyToken = fence.uncertaintyToken,
              self.execApprovalUncertainties[promptKey]?.token == uncertaintyToken
        else { return outcome }
        self.execApprovalUncertainties.removeValue(forKey: promptKey)
        self.pendingPersistedExecApprovalReadbacks.removeAll {
            Self.persistedExecApprovalReadbackKey($0) == promptKey
        }
        self.persistWatchExecApprovalBridgeState()
        self.schedulePendingWatchExecApprovalResolutionFlush()
        return outcome
    }

    private func execApprovalReadbackFence(approvalID: String) -> ExecApprovalReadbackFence? {
        guard let gatewayStableID = self.currentExecApprovalGatewayStableID(),
              let key = Self.execApprovalInboxKey(
                  approvalID: approvalID,
                  gatewayStableID: gatewayStableID)
        else { return nil }
        return ExecApprovalReadbackFence(
            key: key,
            uncertaintyToken: self.execApprovalUncertainties[key]?.token)
    }

    private func schedulePendingWatchExecApprovalResolutionFlush() {
        guard !self.pendingWatchExecApprovalResolutions.isEmpty else { return }
        Task { @MainActor [weak self] in
            await Task.yield()
            await self?.flushPendingWatchExecApprovalResolutions()
        }
    }

    private func isExecApprovalResolutionWriteInFlight(
        approvalID: String,
        gatewayStableID: String) -> Bool
    {
        guard let key = Self.execApprovalInboxKey(
            approvalID: approvalID,
            gatewayStableID: gatewayStableID)
        else { return false }
        return self.activeExecApprovalResolutionAttempts[key]?.writeInFlight == true
    }

    /// True while the owner-scoped attempt lease is held, including the readback window
    /// after the write settled but before the outer defer releases the lease. New
    /// resolution attempts are rejected for that whole span, not just while writing.
    private func hasActiveExecApprovalResolutionAttempt(
        approvalID: String,
        gatewayStableID: String) -> Bool
    {
        guard let key = Self.execApprovalInboxKey(
            approvalID: approvalID,
            gatewayStableID: gatewayStableID)
        else { return false }
        return self.activeExecApprovalResolutionAttempts[key] != nil
    }

    private func markWatchResolutionAttemptResettable(
        _ event: WatchExecApprovalResolveEvent)
    {
        guard let key = Self.execApprovalInboxKey(
            approvalID: event.approvalId,
            gatewayStableID: event.gatewayStableID),
            let attemptKey = ExactOpaqueIdentifier.key(event.replyId)
        else { return }
        var attempts = self.resettableWatchResolutionAttempts[key] ?? [:]
        attempts[attemptKey] = event.replyId
        if attempts.count > 8,
           let evictedKey = attempts.keys.min(by: { lhs, rhs in
               lhs.rawValue.utf8.lexicographicallyPrecedes(rhs.rawValue.utf8)
           })
        {
            attempts.removeValue(forKey: evictedKey)
        }
        self.resettableWatchResolutionAttempts[key] = attempts
    }

    private func resettableWatchResolutionAttemptID(
        for prompt: ExecApprovalPrompt,
        heldAttemptID: String?) -> String?
    {
        guard let key = Self.execApprovalInboxKey(prompt),
              self.activeExecApprovalResolutionAttempts[key] == nil,
              let heldAttemptKey = ExactOpaqueIdentifier.key(heldAttemptID),
              let recordedAttemptID = self.resettableWatchResolutionAttempts[key]?[heldAttemptKey]
        else { return nil }
        return recordedAttemptID
    }

    private nonisolated static func execApprovalPushSortsBefore(
        _ lhs: ApprovalNotificationPrompt,
        _ rhs: ApprovalNotificationPrompt) -> Bool
    {
        if lhs.kind != rhs.kind {
            return lhs.kind.rawValue < rhs.kind.rawValue
        }
        let lhsGatewayID = lhs.gatewayDeviceId ?? ""
        let rhsGatewayID = rhs.gatewayDeviceId ?? ""
        let lhsGatewayBytes = Array(lhsGatewayID.utf8)
        let rhsGatewayBytes = Array(rhsGatewayID.utf8)
        if lhsGatewayBytes != rhsGatewayBytes {
            return lhsGatewayBytes.lexicographicallyPrecedes(rhsGatewayBytes)
        }
        return ExecApprovalIdentifier.sortsBefore(lhs.approvalId, rhs.approvalId)
    }

    private nonisolated static func execApprovalPushKey(
        _ push: ApprovalNotificationPrompt) -> ExecApprovalPushKey?
    {
        guard let approvalID = ExecApprovalIdentifier.key(push.approvalId) else { return nil }
        let gatewayDeviceID: GatewayStableIdentifier.Key?
        if let rawGatewayDeviceID = push.gatewayDeviceId {
            guard let exactGatewayDeviceID = GatewayStableIdentifier.key(rawGatewayDeviceID) else { return nil }
            gatewayDeviceID = exactGatewayDeviceID
        } else {
            gatewayDeviceID = nil
        }
        return ExecApprovalPushKey(
            approvalID: approvalID,
            gatewayDeviceID: gatewayDeviceID,
            kind: push.kind)
    }

    private nonisolated static func persistedExecApprovalReadbackKey(
        _ readback: PersistedExecApprovalReadback) -> ExecApprovalInboxKey?
    {
        self.execApprovalInboxKey(
            approvalID: readback.approvalId,
            gatewayStableID: readback.gatewayStableID)
    }

    private nonisolated static func persistedExecApprovalReadbackSortsBefore(
        _ lhs: PersistedExecApprovalReadback,
        _ rhs: PersistedExecApprovalReadback) -> Bool
    {
        if !GatewayStableIdentifier.matches(lhs.gatewayStableID, rhs.gatewayStableID) {
            return GatewayStableIdentifier.sortsBefore(lhs.gatewayStableID, rhs.gatewayStableID)
        }
        return ExecApprovalIdentifier.sortsBefore(lhs.approvalId, rhs.approvalId)
    }

    private nonisolated static func persistedExecApprovalUncertaintyKey(
        _ uncertainty: PersistedExecApprovalUncertainty) -> ExecApprovalInboxKey?
    {
        self.execApprovalInboxKey(
            approvalID: uncertainty.approvalId,
            gatewayStableID: uncertainty.gatewayStableID)
    }

    private nonisolated static func persistedExecApprovalUncertaintySortsBefore(
        _ lhs: PersistedExecApprovalUncertainty,
        _ rhs: PersistedExecApprovalUncertainty) -> Bool
    {
        if !GatewayStableIdentifier.matches(lhs.gatewayStableID, rhs.gatewayStableID) {
            return GatewayStableIdentifier.sortsBefore(lhs.gatewayStableID, rhs.gatewayStableID)
        }
        return ExecApprovalIdentifier.sortsBefore(lhs.approvalId, rhs.approvalId)
    }

    private func pushTalkModeToGateway(enabled: Bool, phase: String?) async {
        guard self.operatorConnected else { return }
        let payload = TalkModeParams(enabled: enabled, phase: phase)
        guard let json = try? Self.encodePayload(payload) else { return }
        _ = try? await self.operatorGateway.request(
            method: "talk.mode",
            paramsJSON: json,
            timeoutSeconds: 8)
    }

    func handleInvoke(
        _ req: BridgeInvokeRequest,
        gatewayStableID: String? = nil) async -> BridgeInvokeResponse
    {
        let command = req.command

        if self.isBackgrounded, self.isBackgroundRestricted(command) {
            return Self.failedInvokeResponse(
                req,
                code: .backgroundUnavailable,
                message: "NODE_BACKGROUND_UNAVAILABLE: camera/screen/talk commands require foreground")
        }

        if command.hasPrefix("camera."), !isCameraEnabled() {
            return Self.failedInvokeResponse(
                req,
                code: .unavailable,
                message: "CAMERA_DISABLED: enable Camera in iOS Settings → Camera → Allow Camera")
        }

        do {
            return try await self.performServiceInvoke(req, gatewayStableID: gatewayStableID)
        } catch is CancellationError {
            return Self.failedInvokeResponse(req, code: .unavailable, message: "node invoke cancelled")
        } catch {
            if command.hasPrefix("camera.") {
                // The agent asked for the camera, so the person may not be looking at the chat.
                self.toasts.post(OpenClawToast(
                    String(localized: "Couldn’t use the camera."),
                    systemImage: "camera",
                    kind: .error))
            }
            return Self.failedInvokeResponse(req, code: .unavailable, message: error.localizedDescription)
        }
    }

    private func performServiceInvoke(
        _ req: BridgeInvokeRequest,
        gatewayStableID: String?) async throws -> BridgeInvokeResponse
    {
        switch req.command {
        case OpenClawLocationCommand.get.rawValue:
            try await self.handleLocationInvoke(req)
        case OpenClawCameraCommand.list.rawValue,
             OpenClawCameraCommand.snap.rawValue,
             OpenClawCameraCommand.clip.rawValue:
            try await self.handleCameraInvoke(req)
        case OpenClawScreenCommand.record.rawValue:
            try await self.handleScreenRecordInvoke(req)
        case OpenClawSystemCommand.notify.rawValue:
            try await self.handleSystemNotify(req)
        case OpenClawChatCommand.push.rawValue:
            try await self.handleChatPushInvoke(req)
        case OpenClawDeviceCommand.status.rawValue:
            try await Self.successfulInvokeResponse(req, payload: self.deviceStatusService.status())
        case OpenClawDeviceCommand.info.rawValue:
            try Self.successfulInvokeResponse(req, payload: self.deviceStatusService.info())
        case OpenClawWatchCommand.status.rawValue, OpenClawWatchCommand.notify.rawValue:
            try await self.handleWatchInvoke(req, gatewayStableID: gatewayStableID)
        case OpenClawPhotosCommand.latest.rawValue:
            try await Self.invoke(req, defaults: OpenClawPhotosLatestParams(), perform: self.photosService.latest)
        case OpenClawContactsCommand.search.rawValue:
            try await Self.invoke(
                req, defaults: OpenClawContactsSearchParams(), perform: self.contactsService.search)
        case OpenClawContactsCommand.add.rawValue:
            try await Self.invoke(req, perform: self.contactsService.add)
        case OpenClawCalendarCommand.events.rawValue:
            try await Self.invoke(
                req, defaults: OpenClawCalendarEventsParams(), perform: self.calendarService.events)
        case OpenClawCalendarCommand.add.rawValue:
            try await Self.invoke(req, perform: self.calendarService.add)
        case OpenClawRemindersCommand.list.rawValue:
            try await Self.invoke(
                req, defaults: OpenClawRemindersListParams(), perform: self.remindersService.list)
        case OpenClawRemindersCommand.add.rawValue:
            try await Self.invoke(req, perform: self.remindersService.add)
        case OpenClawMotionCommand.activity.rawValue:
            try await Self.invoke(
                req, defaults: OpenClawMotionActivityParams(), perform: self.motionService.activities)
        case OpenClawMotionCommand.pedometer.rawValue:
            try await Self.invoke(
                req, defaults: OpenClawPedometerParams(), perform: self.motionService.pedometer)
        case OpenClawHealthCommand.summary.rawValue:
            try await self.handleHealthInvoke(req)
        case OpenClawTalkCommand.pttStart.rawValue,
             OpenClawTalkCommand.pttStop.rawValue,
             OpenClawTalkCommand.pttCancel.rawValue,
             OpenClawTalkCommand.pttOnce.rawValue:
            try await self.handleTalkInvoke(req)
        default:
            Self.unknownInvokeResponse(req)
        }
    }

    private static func invoke<Params: Decodable & Sendable>(
        _ request: BridgeInvokeRequest,
        defaults: Params? = nil,
        perform: (Params) async throws -> some Encodable & Sendable) async throws -> BridgeInvokeResponse
    {
        let params: Params = if let defaults {
            (try? self.decodeParams(Params.self, from: request.paramsJSON)) ?? defaults
        } else {
            try self.decodeParams(Params.self, from: request.paramsJSON)
        }
        return try await self.successfulInvokeResponse(request, payload: perform(params))
    }

    private static func successfulInvokeResponse(
        _ request: BridgeInvokeRequest,
        payload: some Encodable) throws -> BridgeInvokeResponse
    {
        try BridgeInvokeResponse(
            id: request.id,
            ok: true,
            payloadJSON: self.encodePayload(payload))
    }

    private static func unknownInvokeResponse(_ request: BridgeInvokeRequest) -> BridgeInvokeResponse {
        self.failedInvokeResponse(request, code: .invalidRequest, message: "INVALID_REQUEST: unknown command")
    }

    private nonisolated static func failedInvokeResponse(
        _ request: BridgeInvokeRequest,
        code: OpenClawNodeErrorCode,
        message: String) -> BridgeInvokeResponse
    {
        BridgeInvokeResponse(
            id: request.id,
            ok: false,
            error: OpenClawNodeError(code: code, message: message))
    }

    private func isBackgroundRestricted(_ command: String) -> Bool {
        command.hasPrefix("camera.") || command.hasPrefix("screen.") ||
            command.hasPrefix("talk.")
    }

    private func handleLocationInvoke(_ req: BridgeInvokeRequest) async throws -> BridgeInvokeResponse {
        let mode = locationMode()
        guard mode != .off else {
            return Self.failedInvokeResponse(
                req,
                code: .unavailable,
                message: "LOCATION_DISABLED: enable Location in Settings")
        }
        if self.isBackgrounded, mode != .always {
            return Self.failedInvokeResponse(
                req,
                code: .backgroundUnavailable,
                message: "LOCATION_BACKGROUND_UNAVAILABLE: background location requires Always")
        }
        let params = (try? Self.decodeParams(OpenClawLocationGetParams.self, from: req.paramsJSON)) ??
            OpenClawLocationGetParams()
        let desired = params.desiredAccuracy ?? .precise
        let status = self.locationService.authorizationStatus()
        if status != .authorizedAlways, status != .authorizedWhenInUse {
            return Self.failedInvokeResponse(
                req,
                code: .unavailable,
                message: "LOCATION_PERMISSION_REQUIRED: grant Location permission")
        }
        if self.isBackgrounded, status != .authorizedAlways {
            return Self.failedInvokeResponse(
                req,
                code: .unavailable,
                message: "LOCATION_PERMISSION_REQUIRED: enable Always for background access")
        }
        let location = try await locationService.currentLocation(
            params: params,
            desiredAccuracy: desired,
            maxAgeMs: params.maxAgeMs,
            timeoutMs: params.timeoutMs)
        let isPrecise = self.locationService.accuracyAuthorization() == .fullAccuracy
        let payload = OpenClawLocationPayload(
            lat: location.coordinate.latitude,
            lon: location.coordinate.longitude,
            accuracyMeters: location.horizontalAccuracy,
            altitudeMeters: location.verticalAccuracy >= 0 ? location.altitude : nil,
            speedMps: location.speed >= 0 ? location.speed : nil,
            headingDeg: location.course >= 0 ? location.course : nil,
            timestamp: ISO8601DateFormatter().string(from: location.timestamp),
            isPrecise: isPrecise,
            source: nil)
        return try Self.successfulInvokeResponse(req, payload: payload)
    }

    private func handleCameraInvoke(_ req: BridgeInvokeRequest) async throws -> BridgeInvokeResponse {
        switch req.command {
        case OpenClawCameraCommand.list.rawValue:
            let devices = await camera.listDevices()
            struct Payload: Codable {
                var devices: [OpenClawCameraDeviceInfo]
            }
            return try Self.successfulInvokeResponse(req, payload: Payload(devices: devices))
        case OpenClawCameraCommand.snap.rawValue:
            self.cameraFlashNonce &+= 1
            let params = (try? Self.decodeParams(OpenClawCameraSnapParams.self, from: req.paramsJSON)) ??
                OpenClawCameraSnapParams()
            let defaultFacing = self.preferredCameraFacing
            let res = try await self.withForegroundCapture {
                try await self.camera.snap(
                    params: params,
                    defaultFacing: defaultFacing)
            }

            try Task.checkCancellation()
            let payload = try Self.encodePayload(res)
            try Task.checkCancellation()
            self.toasts.post(OpenClawToast(String(localized: "Photo taken"), systemImage: "camera"))
            return BridgeInvokeResponse(id: req.id, ok: true, payloadJSON: payload)
        case OpenClawCameraCommand.clip.rawValue:
            let params = (try? Self.decodeParams(OpenClawCameraClipParams.self, from: req.paramsJSON)) ??
                OpenClawCameraClipParams()

            let includeAudio = params.includeAudio ?? true
            let defaultFacing = self.preferredCameraFacing
            let res = try await self.withForegroundCapture(
                audioOwner: includeAudio ? .cameraClip : nil)
            {
                try await self.camera.clip(
                    params: params,
                    defaultFacing: defaultFacing)
            }

            try Task.checkCancellation()
            let payload = try Self.encodePayload(res)
            try Task.checkCancellation()
            self.toasts.post(OpenClawToast(String(localized: "Video recorded"), systemImage: "video"))
            return BridgeInvokeResponse(id: req.id, ok: true, payloadJSON: payload)
        default:
            return Self.unknownInvokeResponse(req)
        }
    }

    private func handleScreenRecordInvoke(_ req: BridgeInvokeRequest) async throws -> BridgeInvokeResponse {
        let params = (try? Self.decodeParams(OpenClawScreenRecordParams.self, from: req.paramsJSON)) ??
            OpenClawScreenRecordParams()
        if let format = params.format, format.lowercased() != "mp4" {
            throw NSError(domain: "Screen", code: 30, userInfo: [
                NSLocalizedDescriptionKey: "INVALID_REQUEST: screen format must be mp4",
            ])
        }
        let includeAudio = params.includeAudio ?? true
        guard !self.screenRecordActive else {
            throw NSError(domain: "Screen", code: 31, userInfo: [
                NSLocalizedDescriptionKey: "SCREEN_CAPTURE_BUSY: screen recording already active",
            ])
        }
        // Status pill mirrors screen recording state so it stays visible without overlay stacking.
        self.screenRecordActive = true
        defer { self.screenRecordActive = false }
        let data = try await self.withForegroundCapture(
            audioOwner: includeAudio ? .screenRecording : nil)
        {
            let path = try await self.screenRecorder.record(
                screenIndex: params.screenIndex,
                durationMs: params.durationMs,
                fps: params.fps,
                includeAudio: params.includeAudio,
                outPath: nil)
            defer { try? FileManager().removeItem(atPath: path) }
            return try Data(contentsOf: URL(fileURLWithPath: path))
        }
        struct Payload: Codable {
            var format: String
            var base64: String
            var durationMs: Int?
            var fps: Double?
            var screenIndex: Int?
            var hasAudio: Bool
        }
        let payload = try Self.encodePayload(Payload(
            format: "mp4",
            base64: data.base64EncodedString(),
            durationMs: params.durationMs,
            fps: params.fps,
            screenIndex: params.screenIndex,
            hasAudio: includeAudio))
        return BridgeInvokeResponse(id: req.id, ok: true, payloadJSON: payload)
    }

    private func handleSystemNotify(_ req: BridgeInvokeRequest) async throws -> BridgeInvokeResponse {
        let params = try Self.decodeParams(OpenClawSystemNotifyParams.self, from: req.paramsJSON)
        let title = params.title.trimmingCharacters(in: .whitespacesAndNewlines)
        let body = params.body.trimmingCharacters(in: .whitespacesAndNewlines)
        if title.isEmpty, body.isEmpty {
            return Self.failedInvokeResponse(req, code: .invalidRequest, message: "INVALID_REQUEST: empty notification")
        }

        guard await self.isNotificationServingEnabled() else {
            return Self.failedInvokeResponse(req, code: .unavailable, message: "NOT_AUTHORIZED: notifications")
        }

        let addResult = await NotificationOperationRunner.run(timeoutSeconds: 2.0) { [notificationCenter] in
            let content = UNMutableNotificationContent()
            content.title = title
            content.body = body
            content.interruptionLevel = (params.priority ?? .active).interruptionLevel
            let soundValue = params.sound?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            if let soundValue, ["none", "silent", "off", "false", "0"].contains(soundValue) {
                content.sound = nil
            } else {
                content.sound = .default
            }
            let request = UNNotificationRequest(
                identifier: UUID().uuidString,
                content: content,
                trigger: nil)
            try await notificationCenter.add(request)
        }
        if case let .failure(error) = addResult {
            return Self.failedInvokeResponse(req, code: .unavailable, message: "NOTIFICATION_FAILED: \(error.message)")
        }
        return BridgeInvokeResponse(id: req.id, ok: true)
    }

    private func handleChatPushInvoke(_ req: BridgeInvokeRequest) async throws -> BridgeInvokeResponse {
        let params = try Self.decodeParams(OpenClawChatPushParams.self, from: req.paramsJSON)
        let text = params.text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty else {
            return Self.failedInvokeResponse(
                req,
                code: .invalidRequest,
                message: "INVALID_REQUEST: empty chat.push text")
        }

        let shouldSpeak = params.speak ?? true
        let notificationsAllowed = await self.isNotificationServingEnabled()
        try Task.checkCancellation()
        if !notificationsAllowed, !shouldSpeak {
            return Self.failedInvokeResponse(req, code: .unavailable, message: "NOT_AUTHORIZED: notifications")
        }

        let messageId = UUID().uuidString
        if notificationsAllowed {
            let addResult = await NotificationOperationRunner.run(timeoutSeconds: 2.0) { [notificationCenter] in
                let content = UNMutableNotificationContent()
                content.title = "OpenClaw"
                content.body = text
                content.sound = .default
                content.userInfo = ["messageId": messageId]
                let request = UNNotificationRequest(
                    identifier: messageId,
                    content: content,
                    trigger: nil)
                try await notificationCenter.add(request)
            }
            if case let .failure(error) = addResult {
                return Self.failedInvokeResponse(
                    req,
                    code: .unavailable,
                    message: "NOTIFICATION_FAILED: \(error.message)")
            }
        }

        if shouldSpeak {
            try Task.checkCancellation()
            // This synchronous handoff commits speech, like enqueueing a notification;
            // playback intentionally outlives the command's immediate receipt.
            let toSpeak = text
            Task { @MainActor in
                try? await TalkSystemSpeechSynthesizer.shared.speak(text: toSpeak)
            }
        }

        let payload = OpenClawChatPushPayload(messageId: messageId)
        return try Self.successfulInvokeResponse(req, payload: payload)
    }

    private func notificationAuthorizationStatus() async -> NotificationAuthorizationStatus {
        let result = await NotificationOperationRunner.run(timeoutSeconds: 1.5) { [notificationCenter] in
            await notificationCenter.authorizationStatus()
        }
        switch result {
        case let .success(status):
            return status
        case .failure:
            return .denied
        }
    }

    private func isNotificationServingEnabled() async -> Bool {
        guard NotificationServingPreference.isEnabled() else { return false }
        let status = await self.notificationAuthorizationStatus()
        return NotificationServingPreference.isEnabled() && status.allowsNotifications
    }

    private func presentNotificationPermissionGuidanceForExecApprovalIfNeeded(
        approvalId: String,
        shouldApply: @MainActor @Sendable () -> Bool = { true }) async
    {
        guard shouldApply(), !self.execApprovalNotificationGuidanceSuppressed else { return }
        let status = await notificationAuthorizationStatus()
        guard shouldApply(), !status.allowsNotifications else { return }
        self.pendingNotificationPermissionGuidancePrompt =
            NotificationPermissionGuidancePrompt(approvalId: approvalId)
    }

    var execApprovalNotificationGuidanceSuppressed: Bool {
        UserDefaults.standard.bool(forKey: Self.execApprovalNotificationGuidanceSuppressedKey)
    }

    func dismissNotificationPermissionGuidancePrompt(suppressFuture: Bool) {
        if suppressFuture {
            UserDefaults.standard.set(true, forKey: Self.execApprovalNotificationGuidanceSuppressedKey)
        }
        self.pendingNotificationPermissionGuidancePrompt = nil
    }

    func resetExecApprovalNotificationGuidanceSuppression() {
        UserDefaults.standard.removeObject(forKey: Self.execApprovalNotificationGuidanceSuppressedKey)
    }

    private func handleHealthInvoke(_ req: BridgeInvokeRequest) async throws -> BridgeInvokeResponse {
        guard let params = try? Self.decodeParams(OpenClawHealthSummaryParams.self, from: req.paramsJSON) else {
            return Self.failedInvokeResponse(
                req,
                code: .invalidRequest,
                message: "INVALID_REQUEST: period must be today")
        }
        let payload = try await self.healthSummaryService.summary(params: params)
        return try Self.successfulInvokeResponse(req, payload: payload)
    }

    private func handleTalkInvoke(_ req: BridgeInvokeRequest) async throws -> BridgeInvokeResponse {
        try Task.checkCancellation()
        switch req.command {
        case OpenClawTalkCommand.pttStart.rawValue:
            let commandEpoch = self.talkPttCommandEpoch
            var reservedCaptureId: String?
            do {
                let payload = try await self.withTalkCapturePreparation(
                    owner: .remotePushToTalk(epoch: commandEpoch),
                    onCaptureReserved: { reservedCaptureId = $0 },
                    operation: { canStartCapture, onCaptureReserved in
                        try await self.talkMode.beginPushToTalk(
                            canStartCapture: canStartCapture,
                            onCaptureReserved: onCaptureReserved)
                    })
                #if DEBUG
                if let testTalkCaptureStartedHandler {
                    await testTalkCaptureStartedHandler()
                }
                #endif
                try self.ensureTalkPttStartCurrent(commandEpoch, captureId: payload.captureId)
                let json = try Self.encodePayload(payload)
                try self.ensureTalkPttStartCurrent(commandEpoch, captureId: payload.captureId)
                return BridgeInvokeResponse(id: req.id, ok: true, payloadJSON: json)
            } catch {
                if let reservedCaptureId {
                    _ = self.talkMode.cancelPushToTalk(captureId: reservedCaptureId)
                }
                throw error
            }
        case OpenClawTalkCommand.pttOnce.rawValue:
            let commandEpoch = self.talkPttCommandEpoch
            var reservedCaptureId: String?
            let start: TalkPushToTalkOnceStart
            do {
                start = try await self.withTalkCapturePreparation(
                    owner: .remotePushToTalk(epoch: commandEpoch),
                    onCaptureReserved: { reservedCaptureId = $0 },
                    operation: { canStartCapture, onCaptureReserved in
                        try await self.talkMode.beginPushToTalkOnce(
                            canStartCapture: canStartCapture,
                            onCaptureReserved: onCaptureReserved)
                    })
            } catch {
                if let reservedCaptureId {
                    _ = self.talkMode.cancelPushToTalk(captureId: reservedCaptureId)
                }
                throw error
            }
            let payload = await self.talkMode.awaitPushToTalkOnce(start)
            return try Self.successfulInvokeResponse(req, payload: payload)
        case OpenClawTalkCommand.pttStop.rawValue:
            // Interrupt commands invalidate suspended preparation before touching
            // capture state, then bypass the preparation queue entirely.
            self.talkPttCommandEpoch &+= 1
            let payload = self.talkMode.endPushToTalk(expectedTranscriptionOnly: false)
            return try Self.successfulInvokeResponse(req, payload: payload)
        case OpenClawTalkCommand.pttCancel.rawValue:
            let payload = self.cancelGatewayPushToTalk()
            return try Self.successfulInvokeResponse(req, payload: payload)
        default:
            return Self.unknownInvokeResponse(req)
        }
    }

    @discardableResult
    func cancelGatewayPushToTalk() -> OpenClawTalkPTTStopPayload {
        self.talkPttCommandEpoch &+= 1
        return self.talkMode.cancelPushToTalk(expectedTranscriptionOnly: false)
    }

    /// Captures one locally recognized utterance for the chat draft. Unlike
    /// remote PTT, this returns text without starting an agent turn or TTS.
    func transcribeChatDraft() async throws -> String? {
        guard !self.isChatDictationPending, self.chatDictationCaptureId == nil else { return nil }
        self.isChatDictationPending = true
        defer { self.isChatDictationPending = false }

        let commandEpoch = self.chatDictationCommandEpoch
        var reservedCaptureId: String?
        let start: TalkPushToTalkOnceStart
        do {
            start = try await self.withTalkCapturePreparation(
                owner: .chatDictation(epoch: commandEpoch),
                onCaptureReserved: { captureId in
                    self.isChatDictationPending = false
                    reservedCaptureId = captureId
                    self.chatDictationCaptureId = captureId
                },
                operation: { canStartCapture, onCaptureReserved in
                    try await self.talkMode.beginPushToTalkOnce(
                        maxDurationSeconds: 30,
                        transcriptionOnly: true,
                        canStartCapture: canStartCapture,
                        onCaptureReserved: onCaptureReserved)
                })
        } catch {
            self.cancelChatDictationReservation(reservedCaptureId)
            throw error
        }

        guard case let .started(captureId) = start else {
            self.cancelChatDictationReservation(reservedCaptureId)
            return nil
        }
        guard reservedCaptureId == captureId else {
            self.cancelChatDictationReservation(reservedCaptureId)
            _ = self.talkMode.cancelPushToTalk(captureId: captureId)
            return nil
        }

        let payload = await self.talkMode.awaitPushToTalkOnce(start)
        // Dictation may be cancelled while recognition is suspended. Only the
        // invocation that still owns this capture may publish its transcript.
        guard payload.captureId == captureId,
              self.chatDictationCaptureId == captureId
        else {
            if self.chatDictationCaptureId == captureId {
                self.chatDictationCaptureId = nil
            }
            return nil
        }
        self.chatDictationCaptureId = nil
        if payload.status == "empty" {
            throw NSError(domain: "ChatDictation", code: 1, userInfo: [
                NSLocalizedDescriptionKey: String(
                    localized: "No speech heard. Try again and speak near the microphone."),
            ])
        }
        return payload.transcript?.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    private func cancelChatDictationReservation(_ captureId: String?) {
        guard let captureId else { return }
        _ = self.talkMode.cancelPushToTalk(captureId: captureId)
        if self.chatDictationCaptureId == captureId {
            self.chatDictationCaptureId = nil
        }
    }

    func finishChatDictation() {
        guard let captureId = self.chatDictationCaptureId else { return }
        _ = self.talkMode.endPushToTalk(captureId: captureId)
    }

    func cancelChatDictation() {
        // Cancellation must also invalidate permission/preparation work before a
        // capture ID exists, or a dismissed dictation can start recording later.
        self.chatDictationCommandEpoch &+= 1
        // The suspended starter owns the pending flag. Keep it set until that task
        // unwinds so another start cannot overlap the cancelled preparation.
        guard let captureId = self.chatDictationCaptureId else { return }
        _ = self.talkMode.cancelPushToTalk(captureId: captureId)
        self.chatDictationCaptureId = nil
    }

    private func rejectTalkCaptureWhileOtherAudioActive() throws {
        // Remote PTT bypasses the Chat Talk toggle. Preserve the user's draft;
        // Talk must not reconfigure AVAudioSession while its recorder owns it.
        if self.voiceNoteRecorder.isRecording || self.voiceNoteRecorder.isRequestingPermission {
            throw NSError(domain: "TalkMode", code: 8, userInfo: [
                NSLocalizedDescriptionKey: "Finish or cancel the active voice note before starting push-to-talk.",
            ])
        }
        if self.auxiliaryAudioCapture != nil {
            throw NSError(domain: "TalkMode", code: 8, userInfo: [
                NSLocalizedDescriptionKey: "Finish the active audio capture before starting push-to-talk.",
            ])
        }
    }

    private func acquireAuxiliaryAudioCapture(_ owner: AuxiliaryAudioCapture) throws {
        guard self.auxiliaryAudioCapture == nil,
              !self.isBackgrounded,
              !self.isTalkCaptureActive,
              !self.voiceNoteRecorder.isRecording,
              !self.voiceNoteRecorder.isRequestingPermission
        else {
            throw NSError(domain: "AudioCapture", code: 1, userInfo: [
                NSLocalizedDescriptionKey: "Finish the active audio capture before starting another one.",
            ])
        }
        self.auxiliaryAudioCapture = owner
        self.voiceWake.setSuppressed(true, reason: .auxiliaryAudio)
    }

    private func releaseAuxiliaryAudioCapture(_ owner: AuxiliaryAudioCapture) {
        guard self.auxiliaryAudioCapture == owner else { return }
        self.auxiliaryAudioCapture = nil
        self.voiceWake.setSuppressed(false, reason: .auxiliaryAudio)
    }

    private func withForegroundCapture<T: Sendable>(
        audioOwner: AuxiliaryAudioCapture? = nil,
        operation: @escaping @MainActor () async throws -> T) async throws -> T
    {
        guard !self.isBackgrounded else {
            throw NSError(domain: "AudioCapture", code: 2, userInfo: [
                NSLocalizedDescriptionKey: "NODE_BACKGROUND_UNAVAILABLE: camera and screen capture require foreground",
            ])
        }
        if let audioOwner {
            try self.acquireAuxiliaryAudioCapture(audioOwner)
        }
        let captureTask = Task {
            try Task.checkCancellation()
            let result = try await operation()
            try Task.checkCancellation()
            return result
        }
        let captureId = UUID()
        self.foregroundCaptureCancellations[captureId] = { captureTask.cancel() }
        defer {
            self.foregroundCaptureCancellations.removeValue(forKey: captureId)
            if let audioOwner {
                self.releaseAuxiliaryAudioCapture(audioOwner)
            }
        }

        return try await withTaskCancellationHandler {
            try await captureTask.value
        } onCancel: {
            captureTask.cancel()
        }
    }

    func acquirePttVoiceWakeLease(for captureId: String) {
        guard self.pttVoiceWakeLeaseCaptureId != captureId else { return }
        self.pttVoiceWakeLeaseCaptureId = captureId
        // The suppression reason outlives Voice Wake enable/disable toggles,
        // so enabling it mid-capture cannot open a competing audio pipeline.
        self.voiceWake.setSuppressed(true, reason: .pushToTalk)
    }

    func releasePttVoiceWakeLease(for captureId: String) {
        guard self.pttVoiceWakeLeaseCaptureId == captureId else { return }
        self.pttVoiceWakeLeaseCaptureId = nil
        // Capture identity makes stale stop/cancel cleanup harmless. Resume Voice
        // Wake only after the live capture owner releases its lease.
        self.voiceWake.setSuppressed(false, reason: .pushToTalk)
    }

    private func withTalkCapturePreparation<T>(
        owner: TalkCapturePreparationOwner,
        onCaptureReserved: @escaping @MainActor (String) -> Void,
        operation: (@MainActor () -> Bool, @MainActor (String) -> Void) async throws -> T) async throws -> T
    {
        try await self.acquireTalkPreparation()
        defer { self.releaseTalkPreparation() }
        try self.ensureTalkCapturePreparationCurrent(owner)
        #if DEBUG
        if let testTalkCapturePreparationHandler {
            await testTalkCapturePreparationHandler()
        }
        #endif
        try self.ensureTalkCapturePreparationCurrent(owner)
        try self.rejectTalkCaptureWhileOtherAudioActive()
        return try await operation(
            { self.isTalkCapturePreparationCurrent(owner) },
            { captureId in
                onCaptureReserved(captureId)
                self.acquirePttVoiceWakeLease(for: captureId)
            })
    }

    private func isTalkCapturePreparationCurrent(_ owner: TalkCapturePreparationOwner) -> Bool {
        let epochMatches = switch owner {
        case let .remotePushToTalk(epoch): self.talkPttCommandEpoch == epoch
        case let .chatDictation(epoch): self.chatDictationCommandEpoch == epoch
        }
        return epochMatches && !self.isBackgrounded
    }

    private func ensureTalkCapturePreparationCurrent(_ owner: TalkCapturePreparationOwner) throws {
        try Task.checkCancellation()
        guard self.isTalkCapturePreparationCurrent(owner) else {
            let message = switch owner {
            case .remotePushToTalk: "PTT_CANCELLED: push-to-talk start was cancelled"
            case .chatDictation: "DICTATION_CANCELLED: chat dictation start was cancelled"
            }
            throw NSError(domain: "TalkMode", code: 9, userInfo: [
                NSLocalizedDescriptionKey: message,
            ])
        }
    }

    private func ensureTalkPttStartCurrent(_ commandEpoch: UInt64, captureId: String) throws {
        try self.ensureTalkCapturePreparationCurrent(.remotePushToTalk(epoch: commandEpoch))
        guard self.talkMode.isActivePushToTalkCapture(captureId) else {
            throw NSError(domain: "TalkMode", code: 9, userInfo: [
                NSLocalizedDescriptionKey: "PTT_CANCELLED: push-to-talk start was cancelled",
            ])
        }
    }

    private func acquireTalkPreparation() async throws {
        if !self.talkPreparationInFlight {
            try Task.checkCancellation()
            self.talkPreparationInFlight = true
            return
        }
        let waiterID = UUID()
        let acquired = await withTaskCancellationHandler {
            await withCheckedContinuation { continuation in
                if Task.isCancelled {
                    continuation.resume(returning: false)
                    return
                }
                self.talkPreparationWaiters.append((id: waiterID, continuation: continuation))
            }
        } onCancel: {
            Task { @MainActor in
                self.cancelTalkPreparationWaiter(id: waiterID)
            }
        }
        guard acquired else {
            try Task.checkCancellation()
            return
        }
        do {
            try Task.checkCancellation()
        } catch {
            self.releaseTalkPreparation()
            throw error
        }
    }

    private func cancelTalkPreparationWaiter(id: UUID) {
        guard let index = self.talkPreparationWaiters.firstIndex(where: { $0.id == id }) else { return }
        self.talkPreparationWaiters.remove(at: index).continuation.resume(returning: false)
    }

    private func releaseTalkPreparation() {
        guard !self.talkPreparationWaiters.isEmpty else {
            self.talkPreparationInFlight = false
            return
        }
        self.talkPreparationWaiters.removeFirst().continuation.resume(returning: true)
    }
}

extension NodeAppModel {
    private func handleWatchInvoke(
        _ req: BridgeInvokeRequest,
        gatewayStableID: String?) async throws -> BridgeInvokeResponse
    {
        switch req.command {
        case OpenClawWatchCommand.status.rawValue:
            return try await Self.successfulInvokeResponse(req, payload: self.watchMessagingService.status())
        case OpenClawWatchCommand.notify.rawValue:
            let params = try Self.decodeParams(OpenClawWatchNotifyParams.self, from: req.paramsJSON)
            // Gateway identity comes from the installed node route, never the request payload.
            let gatewayStableID = GatewayStableIdentifier.exact(gatewayStableID)
            var normalizedParams = Self.normalizeWatchNotifyParams(params)
            normalizedParams.gatewayStableID = gatewayStableID
            let title = normalizedParams.title
            let body = normalizedParams.body
            if title.isEmpty, body.isEmpty {
                return Self.failedInvokeResponse(
                    req,
                    code: .invalidRequest,
                    message: "INVALID_REQUEST: empty watch notification")
            }
            let generation = self.gatewayConnectGeneration
            let context: OpenClawWatchChatDeliveryContext?
            // Informational alerts may outlive their route, but they cannot borrow
            // the currently selected Gateway's authority to issue a reply target.
            if GatewayStableIdentifier.matches(gatewayStableID, self.currentWatchChatGatewayStableID()) {
                let logicalSession = normalizedParams.sessionKey ?? self.chatSessionKey
                let agentID = OpenClawChatSessionKey.agentID(from: logicalSession)
                    ?? (normalizedParams.sessionKey == nil ? self.chatDeliveryAgentId : self.gatewayDefaultAgentId)
                context = await self.makeWatchChatDeliveryContext(
                    sessionKey: logicalSession, agentID: agentID, gatewayStableID: gatewayStableID)
            } else {
                context = nil
            }
            try Task.checkCancellation()
            guard generation == self.gatewayConnectGeneration else { throw CancellationError() }
            // The prompt and its immutable delivery context name the same issued target.
            normalizedParams.sessionKey = context?.sessionKey ?? normalizedParams.sessionKey
            let result = try await watchMessagingService.sendNotification(
                id: req.id,
                params: normalizedParams,
                gatewayStableID: gatewayStableID,
                chatDeliveryContext: context)
            try Task.checkCancellation()
            if result.queuedForDelivery || !result.deliveredImmediately {
                let invokeID = req.id
                let notificationCenter = self.notificationCenter
                // Watch delivery is committed. The accepted best-effort phone mirror
                // intentionally outlives this invoke's receipt and cancellation owner.
                Task { @MainActor in
                    await WatchPromptNotificationBridge.scheduleMirroredWatchPromptNotificationIfNeeded(
                        invokeID: invokeID,
                        params: normalizedParams,
                        gatewayStableID: gatewayStableID,
                        chatDeliveryContext: context,
                        sendResult: result,
                        notificationCenter: notificationCenter)
                }
            }
            return try Self.successfulInvokeResponse(req, payload: result)
        default:
            return Self.unknownInvokeResponse(req)
        }
    }

    func sendDirectWatchSetup() async throws -> WatchNotificationSendResult {
        struct SetupCodeResponse: Decodable {
            var setupCode: String
        }

        guard self.isOperatorGatewayConnected else {
            throw NSError(domain: "WatchDirectSetup", code: 1, userInfo: [
                NSLocalizedDescriptionKey: "Connect the iPhone to a Gateway first.",
            ])
        }
        guard self.hasOperatorAdminScope else {
            throw NSError(domain: "WatchDirectSetup", code: 2, userInfo: [
                NSLocalizedDescriptionKey: "The iPhone connection needs operator.admin access.",
            ])
        }
        guard let route = await self.operatorGateway.currentRoute() else {
            throw CancellationError()
        }
        let status = await watchMessagingService.status()
        guard status.supported, status.paired, status.appInstalled else {
            throw NSError(domain: "WatchDirectSetup", code: 3, userInfo: [
                NSLocalizedDescriptionKey: "Pair an Apple Watch and install the OpenClaw watch app first.",
            ])
        }

        let response = try await operatorGateway.request(
            method: "device.pair.setupCode",
            paramsJSON: #"{"includeQr":false,"bootstrapProfile":"voice-node"}"#,
            timeoutSeconds: 20,
            ifCurrentRoute: route)
        let setup = try JSONDecoder().decode(SetupCodeResponse.self, from: response)
        guard let setupLink = GatewayConnectDeepLink.fromSetupCode(setup.setupCode),
              setupLink.connectionEndpoints.contains(where: \.tls)
        else {
            throw NSError(domain: "WatchDirectSetup", code: 4, userInfo: [
                NSLocalizedDescriptionKey: "Direct Apple Watch mode requires a trusted HTTPS Gateway endpoint.",
            ])
        }
        try Task.checkCancellation()
        guard await self.operatorGateway.currentRoute() == route else { throw CancellationError() }
        return try await self.watchMessagingService.sendDirectNodeSetup(setupCode: setup.setupCode)
    }

    func refreshWatchMessagingStatus() async {
        self.watchMessagingStatus = await self.watchMessagingService.status()
    }

    private func locationMode() -> OpenClawLocationMode {
        let raw = UserDefaults.standard.string(forKey: "location.enabledMode") ?? "off"
        return OpenClawLocationMode(rawValue: raw) ?? .off
    }

    fileprivate static func decodeParams<T: Decodable>(_ type: T.Type, from json: String?) throws -> T {
        guard let json else {
            throw NSError(domain: "Gateway", code: 20, userInfo: [
                NSLocalizedDescriptionKey: "INVALID_REQUEST: paramsJSON required",
            ])
        }
        return try JSONDecoder().decode(type, from: Data(json.utf8))
    }

    fileprivate static func encodePayload(_ obj: some Encodable) throws -> String {
        // JSONEncoder guarantees UTF-8 output.
        try String(bytes: JSONEncoder().encode(obj), encoding: .utf8)!
    }

    private func isCameraEnabled() -> Bool {
        // Default-on: if the key doesn't exist yet, treat it as enabled.
        if UserDefaults.standard.object(forKey: "camera.enabled") == nil { return true }
        return UserDefaults.standard.bool(forKey: "camera.enabled")
    }

    nonisolated static func cameraFacingPreference(rawValue: String?) -> OpenClawCameraFacing {
        rawValue.flatMap(OpenClawCameraFacing.init(rawValue:)) ?? .front
    }

    func setPreferredCameraFacing(_ facing: OpenClawCameraFacing) {
        guard self.preferredCameraFacing != facing else { return }
        self.preferredCameraFacing = facing
        UserDefaults.standard.set(facing.rawValue, forKey: Self.preferredCameraFacingKey)
    }

    func flipPreferredCameraFacing() {
        self.setPreferredCameraFacing(self.preferredCameraFacing == .front ? .back : .front)
        UIImpactFeedbackGenerator(style: .light).impactOccurred()
    }
}

extension NodeAppModel {
    var mainSessionKey: String {
        Self.mainSessionKey(
            baseKey: self.mainSessionBaseKey,
            selectedAgentID: self.activeAgentID,
            defaultAgentID: self.gatewayDefaultAgentId)
    }

    nonisolated static func mainSessionKey(
        baseKey: String,
        selectedAgentID: String?,
        defaultAgentID: String?) -> String
    {
        let base = SessionKey.normalizeMainKey(baseKey)
        let agentId = (selectedAgentID ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let defaultId = (defaultAgentID ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        if agentId.isEmpty || (!defaultId.isEmpty && agentId == defaultId) { return base }
        return SessionKey.makeAgentSessionKey(agentId: agentId, baseKey: base)
    }

    var chatSessionKey: String {
        Self.trimmedOrNil(self.focusedChatSessionKey) ?? self.mainSessionKey
    }

    /// `preview` is the list row that was tapped. The chat header shows its title until the
    /// opened chat loads its own copy of the row, instead of a placeholder.
    func openChat(sessionKey: String?, preview: OpenClawChatSessionEntry? = nil) {
        self.chatSessionPreview = preview.map {
            ChatSessionPreview(gatewayID: self.chatTranscriptCacheGatewayID, entry: $0)
        }
        let focusChanged = self.focusChatSession(sessionKey, preview: preview)
        if let current = self.chatPresentation.viewModel,
           focusChanged || current.sessionKey != self.chatSessionKey,
           self.chatSessionRoutingContract != nil
        {
            self.chatPresentation.sync(appModel: self)
        }
        self.openChatRequestID &+= 1
    }

    func savedSidebarFocus(gatewayID: String, sessionKey: String?, binding: String) -> IOSSidebarOwner? {
        let key = GatewayStableIdentifier.Key(gatewayID)
        guard let focus = self.bareRowFocus[key], let profileID = focus.profileID,
              focus.binding == binding, sessionKey?.utf8.elementsEqual(focus.sessionKey.utf8) == true,
              let owner = try? self.clientDatabases?.loadSessionRoutingState(gatewayID: gatewayID).roster?.owner,
              owner.credentialBinding == binding, owner.profileID == profileID else { return nil }
        return IOSSidebarOwner(
            gatewayOwner: self.chatViewModelOwnerID(for: gatewayID), agentID: focus.agentID, profileID: profileID)
    }

    /// The tapped row for this chat, when it came from the same Gateway.
    func chatSessionPreview(for sessionKey: String) -> OpenClawChatSessionEntry? {
        guard let preview = self.chatSessionPreview,
              preview.gatewayID == self.chatTranscriptCacheGatewayID ||
              GatewayStableIdentifier.matches(preview.gatewayID, self.chatTranscriptCacheGatewayID),
              preview.entry.key.caseInsensitiveCompare(sessionKey) == .orderedSame
        else { return nil }
        return preview.entry
    }

    func consumeOpenChatRequest(_ requestID: Int) -> Bool {
        guard requestID != 0,
              requestID == self.openChatRequestID,
              requestID != self.consumedOpenChatRequestID
        else { return false }
        self.consumedOpenChatRequestID = requestID
        return true
    }

    func requestLiveVoiceStart() {
        self.pendingLiveVoiceStart = true
    }

    func consumeLiveVoiceStartRequest(
        isSceneActive: Bool,
        isOnboardingPresented: Bool,
        hasGatewayConfiguration: Bool)
    {
        guard self.pendingLiveVoiceStart, isSceneActive else { return }
        // Consume before admission: finishing onboarding must not start a forgotten request.
        self.pendingLiveVoiceStart = false
        guard !isOnboardingPresented, hasGatewayConfiguration else {
            self.toasts.post(OpenClawToast(
                String(localized: "Connect to start Live Voice."),
                systemImage: "mic.slash",
                kind: .warning))
            return
        }
        self.openChat(sessionKey: self.chatSessionKey)
        guard !self.talkMode.isEnabled else { return }
        self.setTalkEnabled(true)
        if !self.talkMode.isEnabled {
            // Start Live Voice from Shortcuts or Siri stays the other way to try again.
            self.toasts.post(OpenClawToast(
                String(localized: "Couldn’t start Live Voice."),
                systemImage: "mic.slash",
                kind: .error,
                action: .tryAgain { [weak self] in self?.requestLiveVoiceStart() }))
        }
    }

    private var pendingReconnectChoices: [AgentSummary]? {
        self.operatorConnected && self.gatewayAgentRoster == nil ? self.reconnectRoster : nil
    }

    var sidebarAgentChoices: [AgentSummary]? {
        if self.pausedChatRoute != nil { return [] }
        if case .existingHome = self.offlineAgentAccess {
            return self.newChatAgents ?? self.pendingReconnectChoices ?? []
        }
        return self.lastKnownSelectableAgents
    }

    var newChatAgents: [AgentSummary]? {
        guard self.pausedChatRoute == nil else { return nil }
        if self.isOperatorGatewayConnected {
            guard !self.gatewayAgentRosterLoadFailed, !self.isRefreshingAgentRoster else { return nil }
            return self.selectableGatewayAgents
        }
        // A connection-local row restores Home, never choices. Only the
        // verified roster retained by this process can authorize a new draft.
        if case .existingHome = self.offlineAgentAccess, self.establishedHomeAgentID == nil { return nil }
        return self.lastKnownSelectableAgents
    }

    private func isSelectableChatAgent(_ agentID: String?) -> Bool {
        guard let agentID else { return false }
        if let agents = self.newChatAgents {
            return agents.contains { $0.id == agentID }
        }
        guard case .legacy = self.offlineAgentAccess else { return false }
        return !self.isOperatorGatewayConnected && agentID == self.activeAgentID
    }

    /// Keep the established Home visible while reconnecting. Only offline replies
    /// may use this route without the new connection's selectable list.
    private var establishedHomeAgentID: String? {
        guard case let .existingHome(agentID, binding) = self.offlineAgentAccess,
              self.chatSessionRoutingContract != nil,
              self.chatSessionRoutingGatewayKey == GatewayStableIdentifier.key(self.chatTranscriptCacheGatewayID),
              self.sidebarCredentialBinding == binding
        else { return nil }
        return agentID
    }

    private static func isBareConversation(_ key: String, mainKey: String?) -> Bool {
        let key = OpenClawChatSessionKey.comparisonKey(key)
        return !key.hasPrefix("agent:") && key != "unknown" && key != "global" &&
            key != "main" && key != mainKey?.lowercased()
    }

    private var isHomeChat: Bool {
        guard let focus = self.focusedChatSessionKey else { return true }
        let key = OpenClawChatSessionKey.comparisonKey(focus)
        let base = SessionKey.normalizeMainKey(self.mainSessionBaseKey).lowercased()
        if key == base || key == "main" || (key == "global" && self.gatewaySessionScope == "global") { return true }
        guard let owner = OpenClawChatSessionKey.agentID(from: key) else { return false }
        return key == "agent:\(owner):main" || key == "agent:\(owner):\(base)"
    }

    var awaitingHomeRoster: Bool {
        guard self.isHomeChat else { return false }
        let owner = self.chatDeliveryAgentId
        if !self.isOperatorGatewayConnected, case .existingHome = self.offlineAgentAccess {
            return owner == nil || owner != self.establishedHomeAgentID
        }
        return !self.isSelectableChatAgent(owner)
    }

    func allowsChatSubmission(in chat: OpenClawChatViewModel) -> Bool {
        guard self.pausedChatRoute == nil, self.explicitChatFocus?.pendingProfileID == nil,
              !chat.isQuestionAuthorityRetired else { return false }
        if chat.ownsNewChatDraft { return self.isSelectableChatDraft(sessionKey: chat.sessionKey) }
        guard chat.sessionKey == self.chatSessionKey else { return false }
        if let agentID = self.explicitChatFocus?.rowAgentID, !self.isHomeChat {
            return chat.currentSessionTarget.agentID?.lowercased() == agentID
        }
        guard self.isHomeChat else { return true }
        let target = chat.currentSessionTarget
        let owner = OpenClawChatSessionKey.agentID(from: target.sessionKey) ?? target.agentID
        return owner?.lowercased() == self.chatDeliveryAgentId && !self.awaitingHomeRoster
    }

    func chatRetryAuthorization(in chat: OpenClawChatViewModel) -> OpenClawChatRetryAuthorization? {
        guard self.allowsChatSubmission(in: chat) else { return nil }
        guard self.operatorConnected, self.isHomeChat, !chat.ownsNewChatDraft,
              case let .existingHome(_, binding) = self.offlineAgentAccess else { return .standard }
        guard let liveHomeRetryRoster, let owner = self.chatDeliveryAgentId,
              binding == self.admittedRosterBinding, binding == self.sidebarCredentialBinding else { return nil }
        return OpenClawChatRetryAuthorization(liveRoster: liveHomeRetryRoster, agentID: owner)
    }

    var canStartNewChat: Bool {
        (self.isOperatorGatewayConnected || self.hasVerifiedChatOfflineRoutingIdentity) &&
            self.isSelectableChatAgent(self.activeAgentID)
    }

    func isSelectableChatDraft(sessionKey: String) -> Bool {
        self.isSelectableChatAgent(OpenClawChatSessionKey.agentID(from: sessionKey))
    }

    @discardableResult
    func startNewChatDraft(
        in viewModel: OpenClawChatViewModel,
        selecting agentID: String? = nil,
        focusComposer: Bool = false,
        quoting excerpt: OpenClawChatReplyTarget? = nil,
        onRefused: (String) -> Void = { _ in },
        onAccepted: () -> Void = {}) -> Bool
    {
        guard self.canStartNewChat, let target = agentID ?? self.activeAgentID,
              self.isSelectableChatAgent(target) else { return false }
        // Persist a connection-local switch before the composer moves its files
        // and focus. A failed write must leave the original draft untouched.
        if let agentID, viewModel.canCarryNewChatDraft, case .existingHome = self.offlineAgentAccess {
            self.setSelectedAgentId(agentID, preservingFocusedChatSession: true)
            guard self.selectedAgentId == agentID else { return false }
        }
        guard viewModel.startNewChatDraft(
            agentID: agentID,
            fallbackAgentID: target,
            focusComposer: focusComposer,
            quoting: excerpt,
            onRefused: onRefused,
            onAccepted: onAccepted)
        else { return false }
        if let agentID, self.selectedAgentId != agentID {
            self.setSelectedAgentId(agentID, preservingFocusedChatSession: true)
        }
        return true
    }

    @discardableResult
    func requestNewChat(from source: OpenClawChatViewModel? = nil, onAccepted: () -> Void = {}) -> Bool {
        guard self.canStartNewChat else {
            return self.refuseNewChat(self.newChatUnavailableMessage)
        }
        if source == nil {
            self.chatPresentation.sync(appModel: self)
        }
        guard let viewModel = self.chatPresentation.viewModel,
              source == nil || (source === viewModel && viewModel.sessionKey == self.chatSessionKey),
              self.chatPresentation.isCurrent(appModel: self)
        else {
            return self.refuseNewChat(String(localized: "Chat changed. Try again in the current chat."))
        }
        var refusal: String?
        guard self.startNewChatDraft(
            in: viewModel,
            focusComposer: UIDevice.current.userInterfaceIdiom == .phone,
            onRefused: { refusal = $0 },
            onAccepted: onAccepted)
        else {
            return self.refuseNewChat(refusal ?? String(
                localized: "Draft unavailable. Try again in the current chat."))
        }
        self.chatPresentation.sync(appModel: self)
        return true
    }

    var agentRosterSaveError: String? {
        guard self.failedToSaveAgentRoster else { return nil }
        return String(localized: "Couldn’t save the agent list. Sending is paused.")
    }

    var newChatUnavailableMessage: String {
        if let error = self.agentRosterSaveError { return error }
        if !self.isOperatorGatewayConnected {
            return String(localized: "Gateway disconnected. Reconnect and try again.")
        }
        if self.showsGatewayAgentRosterRetry, !self.isRetryingGatewayAgentRoster {
            return String(
                format: String(
                    localized: "Can’t load agents. Tap “%@” in the sidebar.",
                    comment: "%@ is the Try again button in the sidebar that reloads the agent list."),
                String(localized: "Try again"))
        }
        if self.newChatAgents == nil {
            return String(localized: "Agents are loading. Try again shortly.")
        }
        return String(
            localized: "No agents available. Ask your admin for access.")
    }

    private func refuseNewChat(_ message: String) -> Bool {
        self.toasts.post(OpenClawToast(message, systemImage: "exclamationmark.bubble", kind: .warning))
        return false
    }

    func consumeDashboardNavigationRequest(_ requestID: Int) -> Bool {
        guard requestID != 0,
              requestID == self.dashboardNavigationRequestID,
              requestID != self.consumedDashboardNavigationRequestID
        else { return false }
        self.consumedDashboardNavigationRequestID = requestID
        return true
    }

    @discardableResult
    func focusChatSession(_ sessionKey: String?, preview: OpenClawChatSessionEntry? = nil) -> Bool {
        let sourceAgentID = preview == nil ? nil : self.chatDeliveryAgentId
        let previousSessionKey = self.chatSessionKey
        let nextSessionKey = Self.trimmedOrNil(sessionKey)
        // Talk can temporarily target a Watch-selected chat. Wake still belongs
        // to phone focus, even when Talk already has the destination key.
        let changed = previousSessionKey != (nextSessionKey ?? self.mainSessionKey)
        if changed {
            self.voiceWake.discardCaptureForRouteChange()
        }
        self.deferredRosterFocus = nil
        if let nextSessionKey {
            if self.explicitChatFocus?.ownerID != self.chatViewModelOwnerID ||
                self.focusedChatSessionKey?.utf8.elementsEqual(nextSessionKey.utf8) != true
            {
                self.focusedChatSessionKey = nextSessionKey
                self.explicitChatFocus = (self.chatViewModelOwnerID, nil, nil)
            }
        } else {
            self.focusedChatSessionKey = nil
        }
        if let preview, let nextSessionKey, preview.key.utf8.elementsEqual(nextSessionKey.utf8),
           let sourceAgentID, Self.trimmedOrNil(preview.agentId)?.lowercased() == sourceAgentID,
           Self.isBareConversation(nextSessionKey, mainKey: self.mainSessionBaseKey)
        {
            self.explicitChatFocus?.rowAgentID = sourceAgentID
        }
        if let stableID = self.connectedGatewayID {
            self.saveChatFocus(stableID: stableID)
        }
        self.synchronizeTalkSessionKey()
        return changed
    }

    private func saveChatFocus(stableID: String) {
        let key = GatewayStableIdentifier.Key(stableID)
        if let agentID = self.explicitChatFocus?.rowAgentID, let sessionKey = self.focusedChatSessionKey {
            // Never persist a row as a bare link if it cannot be tied to this pairing.
            guard let owner = try? self.clientDatabases?.loadSessionRoutingState(gatewayID: stableID).roster?.owner,
                  owner.credentialBinding != nil || owner.profileID != nil,
                  owner.credentialBinding == self.sidebarCredentialBinding,
                  owner.profileID == nil || self.sidebarProfileID == nil || owner.profileID == self.sidebarProfileID
            else {
                self.bareRowFocus[key] = nil
                GatewaySettingsStore.saveGatewayFocusedChatSessionKey(stableID: stableID, sessionKey: nil)
                return
            }
            self.bareRowFocus[key] = BareRowFocus(
                sessionKey: sessionKey, agentID: agentID, profileID: owner.profileID, binding: owner.credentialBinding)
        } else {
            self.bareRowFocus[key] = nil
        }
        GatewaySettingsStore.saveGatewayFocusedChatSessionKey(
            stableID: stableID, sessionKey: self.focusedChatSessionKey)
    }

    /// Session changes invalidate queued PTT admission before Talk cancels any
    /// active owner. Otherwise a waiter can wake and retarget to the new chat.
    func synchronizeTalkSessionKey(_ sessionKey: String? = nil) {
        let effectiveSessionKey = sessionKey ?? self.chatSessionKey
        guard !self.talkMode.isUsingMainSessionKey(effectiveSessionKey) else { return }
        self.talkPttCommandEpoch &+= 1
        self.voiceWake.discardCaptureForRouteChange()
        self.talkMode.updateMainSessionKey(effectiveSessionKey)
    }

    var chatAgentId: String {
        if let sessionAgentId = OpenClawChatSessionKey.agentID(from: chatSessionKey) {
            return sessionAgentId
        }
        return self.bareChatAgentID ?? ""
    }

    /// Verified routing owner for sends. Unlike `chatAgentId`, this has no
    /// display fallback: a cold offline start must wait for persisted or
    /// gateway-provided ownership before it can queue durable work.
    var chatDeliveryAgentId: String? {
        if let sessionAgentId = OpenClawChatSessionKey.agentID(from: chatSessionKey) {
            return sessionAgentId.lowercased()
        }
        return self.bareChatAgentID?.lowercased()
    }

    private var focusedRowAgentID: String? {
        guard let focus = self.explicitChatFocus, focus.ownerID == self.chatViewModelOwnerID,
              !self.isHomeChat else { return nil }
        return focus.rowAgentID
    }

    private var bareChatAgentID: String? {
        if self.focusedChatSessionKey != nil {
            if let agentID = self.focusedRowAgentID { return agentID }
            let selected = Self.trimmedOrNil(self.selectedAgentId)
            let fallback = Self.trimmedOrNil(self.gatewayDefaultAgentId)
            guard let agents = self.selectableGatewayAgents
            else { return selected ?? fallback }
            return agents.first { $0.id == selected }?.id ?? fallback
        }
        return self.activeAgentID
    }

    var chatSessionRoutingContract: String? {
        OpenClawChatSessionRoutingContract.make(
            scope: self.gatewaySessionScope,
            mainKey: self.mainSessionBaseKey,
            defaultAgentID: self.gatewayDefaultAgentId)
    }

    /// Chat speaks as the agent's resolved identity (`agent.identity.get`), like web
    /// `assistantIdentity.name` (ui/src/app/assistant-identity.ts:41-58); the roster name
    /// or id labels it until that identity arrives.
    var chatAgentName: String {
        self.chatAgentDisplayName(for: self.chatAgentId)
    }

    func chatAgentDisplayName(for agentID: String) -> String {
        // A cold start can draw the main chat before its routing identity has restored.
        let agentID = agentID.trimmedNonEmpty ?? self.cachedAgentIdentities.defaultAgentID ?? agentID
        return self.chatAgentKnownName(for: agentID) ?? self.agentDisplayName(for: agentID)
    }

    func chatAgentKnownName(for agentID: String) -> String? {
        self.agentIdentityName(for: agentID) ?? self.displayAgents.first(where: { $0.id == agentID })?.name?
            .trimmedNonEmpty
    }

    var chatAgentAvatarURL: String? {
        self.agentIdentityValue(for: self.chatAgentId, key: "avatarUrl")
    }

    var chatAgentAvatarText: String? {
        self.agentIdentityValue(for: self.chatAgentId, key: "emoji")
    }

    var activeAgentName: String {
        self.agentDisplayName(for: self.activeAgentID ?? "")
    }

    var activeAgentID: String? {
        if let paused = self.pausedChatRoute { return paused.home }
        let selected = Self.trimmedOrNil(self.selectedAgentId)
        let canonicalDefault = Self.trimmedOrNil(self.gatewayDefaultAgentId)
        guard let agents = self.lastKnownSelectableAgents else {
            return self.establishedHomeAgentID ?? selected ?? canonicalDefault
        }
        return Self.homeAgentID(ids: agents.map(\.id), selected: selected, defaultID: canonicalDefault)
    }

    private nonisolated static func homeAgentID(ids: [String], selected: String?, defaultID: String?) -> String? {
        ids.first { $0 == selected } ?? ids.first { $0 == defaultID } ?? ids.first
    }

    func agentDisplayName(for agentId: String) -> String {
        let resolvedId = agentId.trimmingCharacters(in: .whitespacesAndNewlines)
        if resolvedId.isEmpty { return "Main" }
        if let match = gatewayAgents.first(where: { $0.id == resolvedId }) {
            return Self.trimmedOrNil(match.name) ?? match.id
        }
        return resolvedId
    }

    private func agentIdentityValue(for agentId: String, key: String) -> String? {
        let resolvedId = agentId.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !resolvedId.isEmpty,
              let match = gatewayAgents.first(where: { $0.id == resolvedId }),
              let rawValue = match.identity?[key]?.value as? String
        else {
            return nil
        }
        return Self.trimmedOrNil(rawValue)
    }

    private func connectToGateway(
        _ nextConfig: GatewayConnectConfig,
        forceReconnect: Bool = false)
    {
        let effectiveStableID = nextConfig.effectiveStableID
        let sessionBox = nextConfig.webSocketSessionBox()
        let previousGatewayStableID = self.activeGatewayConnectConfig?.effectiveStableID
            ?? self.connectedGatewayID
        let isSameGatewayTarget = previousGatewayStableID.map {
            !$0.isEmpty && GatewayStableIdentifier.matches($0, effectiveStableID)
        } ?? false
        let targetChanged = previousGatewayStableID.map {
            !$0.isEmpty && !GatewayStableIdentifier.matches($0, effectiveStableID)
        } ?? false
        let preconnectProblem = self.gatewayPreconnectProblem
        let preservesPreconnectProblem = GatewayStableIdentifier.matches(
            preconnectProblem?.stableID,
            effectiveStableID)
        self.gatewayPreconnectProblem = nil
        // The route commits here; its sessions report every state after this point.
        self.setGatewayConnectionProgress(nil)
        if targetChanged || preconnectProblem != nil {
            // A new target cannot inherit the previous route's problem; the connect below resets the pause.
            self.lastGatewayProblem = nil
        }
        if let preconnectProblem, preservesPreconnectProblem {
            // A preflight failure owns its snapshot. Late callbacks from the old route must not
            // substitute their problem or pairing controls when this target commits.
            self.lastGatewayProblem = preconnectProblem.problem
        }
        let hasForeignCachedApproval = self.watchExecApprovalPromptsByID.values.contains {
            !GatewayStableIdentifier.matches($0.gatewayStableID, effectiveStableID)
        }
        if hasForeignCachedApproval || targetChanged {
            // Approval IDs are gateway-local authorization handles. A target switch must remove
            // every cached surface so stale prompts cannot authorize work on the replacement.
            invalidateExecApprovalSurfacesForGatewayChange()
        }
        let operatorLoopRequired = shouldStartOperatorGatewayLoop(
            token: nextConfig.operatorCredentials.token,
            bootstrapToken: nextConfig.bootstrapToken,
            password: nextConfig.operatorCredentials.password,
            deviceAuthGatewayID: nextConfig.nodeOptions.deviceAuthGatewayID ?? effectiveStableID,
            allowStoredDeviceAuth: nextConfig.nodeOptions.allowStoredDeviceAuth,
            ingressPrincipal: nextConfig.ingressAuthorization?.principal,
            hasBasicProxyLogin: nextConfig.ingressAuthorization?.basicLogin != nil,
            personalTailscaleAuthentication: nextConfig.personalTailscaleAuthentication,
            deviceIdentityProfile: nextConfig.nodeOptions.deviceIdentityProfile)
        if let activeConfig = activeGatewayConnectConfig,
           activeConfig.hasSameConnectionInputs(as: nextConfig),
           nodeGatewayTask != nil,
           operatorGatewayTask != nil || !operatorLoopRequired,
           preconnectProblem == nil,
           // A paused route restarts instead: an explicit connect leaves the pause.
           !self.connection.isPaused,
           !forceReconnect
        {
            self.pendingForegroundRecovery?.connectGeneration = self.gatewayConnectGeneration
            return
        }

        self.gatewayRouteGeneration &+= 1
        self.stopNodePublishers()
        self.activeGatewayConnectConfig = nextConfig
        // Each started loop is attempting from here. Without an operator loop (bootstrap pairing)
        // the operator stays idle, and chat follows the node. A same-target restart reconnects.
        let attempting = GatewaySessionPhase.connecting(reconnect: isSameGatewayTarget)
        prepareForGatewayConnect(
            stableID: effectiveStableID,
            connection: GatewayConnection(node: attempting, operator: operatorLoopRequired ? attempting : .idle),
            preservingGatewayProblem: isSameGatewayTarget || preservesPreconnectProblem,
            preservingFocusedChatSession: isSameGatewayTarget)
        if operatorLoopRequired {
            startOperatorGatewayLoop(
                config: nextConfig,
                sessionBox: sessionBox)
        } else {
            self.operatorGatewayTask = nil
            Task { await self.operatorGateway.disconnect() }
        }
        startNodeGatewayLoop(
            config: nextConfig,
            sessionBox: sessionBox)
    }

    /// Preferred entry-point: apply a single config object and start both sessions.
    func applyGatewayConnectConfig(
        _ cfg: GatewayConnectConfig,
        forceReconnect: Bool = false)
    {
        let generation = self.beginGatewayConnectAttempt()
        self.applyGatewayConnectConfig(
            cfg,
            forceReconnect: forceReconnect,
            expectedGeneration: generation)
    }

    /// Applies queued work only while its originating gateway attempt is still current.
    func applyGatewayConnectConfig(
        _ cfg: GatewayConnectConfig,
        forceReconnect: Bool = false,
        expectedGeneration: UInt64)
    {
        guard expectedGeneration == self.gatewayConnectGeneration else { return }
        self.isAppleReviewDemoModeEnabled = false
        self.isScreenshotFixtureModeEnabled = false
        self.connectToGateway(cfg, forceReconnect: forceReconnect)
    }

    func beginGatewayConnectAttempt() -> UInt64 {
        if self.reconnectDisposition == .explicitlyDisconnected {
            self.reconnectDisposition = .suspended
        }
        self.gatewayConnectGeneration &+= 1
        return self.gatewayConnectGeneration
    }

    private func invalidateGatewayConnectAttempts() {
        self.gatewayConnectGeneration &+= 1
        self.cancelGatewayPreconnectVerification()
    }

    var hasGatewaySessionResetInFlight: Bool {
        self.gatewaySessionResetTask != nil
    }

    func waitForGatewaySessionResetIfNeeded() async {
        while let gatewaySessionResetTask {
            await gatewaySessionResetTask.value
        }
    }

    @discardableResult
    private func beginGatewaySessionReset(chainingAfterExisting: Bool = false) -> Task<Void, Never> {
        let previousResetTask = self.gatewaySessionResetTask
        if let previousResetTask, !chainingAfterExisting {
            return previousResetTask
        }
        let nodeGatewayTask = self.nodeGatewayTask
        let operatorGatewayTask = self.operatorGatewayTask
        self.invalidateChatSessionRoutingRestore()
        self.talkMode.updateGatewayConnected(false)
        self.voiceWake.discardCaptureForRouteChange()
        self.gatewayRouteGeneration &+= 1
        self.stopNodePublishers()
        nodeGatewayTask?.cancel()
        self.nodeGatewayTask = nil
        operatorGatewayTask?.cancel()
        self.operatorGatewayTask = nil
        let operatorGateway = self.operatorGateway
        let nodeGateway = self.nodeGateway
        self.gatewaySessionResetGeneration &+= 1
        let resetGeneration = self.gatewaySessionResetGeneration
        // Disconnect first so canceled receive loops can unwind, then keep the barrier until their
        // cleanup exits. A stale loop may otherwise disconnect a replacement session after reset.
        let gatewaySessionResetTask = Task {
            await previousResetTask?.value
            await operatorGateway.disconnect()
            await nodeGateway.disconnect()
            await operatorGatewayTask?.value
            await nodeGatewayTask?.value
            if self.gatewaySessionResetGeneration == resetGeneration {
                self.gatewaySessionResetTask = nil
            }
        }
        self.gatewaySessionResetTask = gatewaySessionResetTask
        return gatewaySessionResetTask
    }

    func resetGatewaySessionsForForcedReconnect() async {
        await self.beginGatewaySessionReset().value
    }

    func retireGatewayIngress(for origin: CloudflareAccessOrigin) async {
        guard self.activeGatewayConnectConfig?.ingressAuthorization?.requiresForegroundSignIn == true,
              self.activeGatewayConnectConfig?.ingressAuthorization?.origin == origin else { return }
        // Keep Gateway keys and the pending connection generation. Renewal is an
        // ingress boundary, not a user disconnect, forget, or pairing reset.
        self.disconnectGateway(disablePersistedAutoConnect: false, invalidateConnectAttempts: false)
        await self.waitForGatewaySessionResetIfNeeded()
    }

    func resetGatewaySessionsForTargetSwitch() async {
        // A target awaiting TLS trust must not retain a reconnect route to the previous gateway.
        invalidateExecApprovalSurfacesForGatewayChange()
        self.invalidateGatewayConnectAttempts()
        self.chatSessionRoutingRestoreTask?.cancel()
        self.chatSessionRoutingRestoreTask = nil
        self.disableGatewayAutoReconnect()
        self.activeGatewayConnectConfig = nil
        ShareGatewayRelaySettings.clearConfig()
        await self.resetGatewaySessionsForForcedReconnect()
        guard self.activeGatewayConnectConfig == nil else { return }
        // A connect during teardown owns the route. Otherwise a canceled loop may have persisted
        // the launch toggle and relay config while teardown was in flight.
        self.disableGatewayAutoReconnect()
        ShareGatewayRelaySettings.clearConfig()
        self.setGatewayConnectionProgress(nil)
        self.connectedGatewayID = nil
        self.connection = GatewayConnection()
        self.talkMode.updateGatewayConnected(false)
    }

    func disconnectGateway() {
        self.disconnectGateway(disablePersistedAutoConnect: true, invalidateConnectAttempts: true)
    }

    func suspendGatewayForTargetReview() {
        // Target review pauses live reconnects without changing the user's launch preference.
        self.disconnectGateway(disablePersistedAutoConnect: false, invalidateConnectAttempts: true)
    }

    /// A replacement target may already own the connect generation while the forgotten route is live.
    /// Preserve that generation so teardown cannot strand the replacement offline.
    func disconnectForgottenGateway(preservingPendingConnectAttempt: Bool) {
        self.disconnectGateway(
            disablePersistedAutoConnect: !preservingPendingConnectAttempt,
            invalidateConnectAttempts: !preservingPendingConnectAttempt)
    }

    private func disconnectGateway(
        disablePersistedAutoConnect: Bool,
        invalidateConnectAttempts: Bool)
    {
        invalidateExecApprovalSurfacesForGatewayChange()
        if invalidateConnectAttempts {
            self.invalidateGatewayConnectAttempts()
        }
        self.isAppleReviewDemoModeEnabled = false
        self.isScreenshotFixtureModeEnabled = false
        if disablePersistedAutoConnect {
            self.disableGatewayAutoReconnect(explicitDisconnect: true)
        } else if self.activeGatewayConnectConfig != nil {
            // Suspend only a live route. With nothing to suspend, resume would have nothing to undo.
            self.reconnectDisposition = .suspended
        }
        self.lastGatewayProblem = nil
        self.gatewayPreconnectProblem = nil
        self.cancelTalkPermissionUpgrade()
        // Publish teardown through the shared barrier before returning. A replacement connect
        // must await old loop cleanup instead of racing this synchronous UI action.
        _ = self.beginGatewaySessionReset(chainingAfterExisting: true)
        self.operatorEventTask?.cancel()
        self.operatorEventTask = nil
        LiveActivityManager.shared.endActivity(reason: "manual_disconnect")
        self.setGatewayConnectionProgress(nil)
        self.connectedGatewayID = nil
        self.activeGatewayConnectConfig = nil
        self.connection = GatewayConnection()
        self.talkMode.updateGatewayConnected(false)
        self.invalidateNodePushToTalkRoute()
        self.chatSessionRoutingRestoreTask?.cancel()
        self.chatSessionRoutingRestoreTask = nil
        self.synchronizeTalkSessionKey()
        ShareGatewayRelaySettings.clearConfig()
    }

    private func disableGatewayAutoReconnect(explicitDisconnect: Bool = false) {
        // Runtime teardown and persisted startup routing must move together. Otherwise a relaunch
        // during target review silently reconnects the gateway the user just left.
        if explicitDisconnect {
            self.reconnectDisposition = .explicitlyDisconnected
        } else if self.reconnectAllowed {
            self.reconnectDisposition = .suspended
        }
        UserDefaults.standard.set(false, forKey: "gateway.autoconnect")
    }
}

extension NodeAppModel {
    func resumeGatewayAfterTargetReview(_ config: GatewayConnectConfig) {
        let generation = self.beginGatewayConnectAttempt()
        self.setGatewayConnectionProgress(.connecting)
        // Reapply the exact suspended route only after teardown; a newer target invalidates the generation.
        Task { [weak self] in
            guard let self else { return }
            await self.waitForGatewaySessionResetIfNeeded()
            guard generation == self.gatewayConnectGeneration else { return }
            self.applyGatewayConnectConfig(config, expectedGeneration: generation)
        }
    }

    func prepareForGatewayConnect(
        stableID: String,
        connection: GatewayConnection = GatewayConnection(),
        preservingGatewayProblem: Bool = false,
        preservingFocusedChatSession: Bool = false)
    {
        self.invalidateNodePushToTalkRoute()
        self.operatorTalkConnectionGeneration &+= 1
        self.operatorTalkHydrationGeneration = nil
        if self.chatSessionRoutingRestoreTask != nil { self.invalidateChatSessionRoutingRestore() }
        self.chatSessionRoutingRestoreTask?.cancel()
        self.isAppleReviewDemoModeEnabled = false
        self.isScreenshotFixtureModeEnabled = false
        self.reconnectDisposition = .allowed
        if !preservingFocusedChatSession { self.deferredRosterFocus = nil }
        // A new connect leaves any pause. A retained error is presentation history, not live control.
        self.connection = connection
        if !preservingGatewayProblem {
            // Same-target reconnects keep the prior failure readable until success or a new failure.
            // Initial connects and target changes must not inherit another gateway's problem state.
            self.clearGatewayConnectionProblem()
        }
        self.nodeGatewayTask?.cancel()
        self.operatorGatewayTask?.cancel()
        self.connectedGatewayID = stableID
        self.talkMode.updateGatewayConnected(false)
        self.operatorEventTask?.cancel()
        self.operatorEventTask = nil
        LiveActivityManager.shared.endActivity(reason: "new_gateway_connect")
        if self.chatSessionRoutingContract == nil ||
            self.chatSessionRoutingGatewayKey != GatewayStableIdentifier.key(stableID)
        {
            self.clearChatSessionRoutingIdentity()
        }
        self.gatewayAccentColorHex = nil
        if !preservingFocusedChatSession { self.pausedChatRoute = nil }
        self.clearLiveRoster(keepingRoute: preservingFocusedChatSession)
        self.gatewayAgentRosterLoadFailed = false
        self.isGatewayOverviewStale = true
        self.selectedAgentId = GatewaySettingsStore.loadGatewaySelectedAgentId(stableID: stableID)
        // Session keys are gateway-owned: transport reconnects keep the active chat,
        // while initial connects and target changes must not inherit another route.
        if !preservingFocusedChatSession {
            self.focusedChatSessionKey = GatewaySettingsStore.loadGatewayFocusedChatSessionKey(stableID: stableID)
        }
        self.restoreSelectableAgentRoster()
        self.synchronizeTalkSessionKey()
        self.apnsLastRegisteredTokenHex = nil
        self.apnsLastRegisteredGatewayStableID = nil
        self.apnsRegistrationReceipt = nil
        self.completionConfirmationPending = AgentFinishedNotification.preference != nil
        self.chatSessionRoutingRestoreTask = Task { [weak self] in
            guard !Task.isCancelled,
                  GatewayStableIdentifier.matches(self?.connectedGatewayID, stableID)
            else { return }
            await self?.restoreChatSessionRoutingIdentityIfNeeded()
        }
    }

    /// The one live writer of `connection`. It drops events from a superseded route and, in fixture
    /// mode, every live event. Callers without a route (preconnect, background, health) pass nil.
    @discardableResult
    func apply(
        _ event: GatewaySessionEvent,
        to role: GatewaySessionRole,
        route: (generation: UInt64, stableID: String)?) -> Bool
    {
        guard !self.isLocalGatewayFixtureEnabled else { return false }
        if let route, !self.isCurrentGatewayRoute(generation: route.generation, stableID: route.stableID) {
            return false
        }
        switch role {
        case .node:
            let next = self.connection.node.applying(event)
            if next != self.connection.node {
                self.connection.node = next
                // A later node transition supersedes a one-off notice. A notice and preconnect
                // progress never coexist, so clearing it leaves progress alone.
                if self.gatewayStatusText != nil { self.gatewayStatusText = nil }
            }
        case .operator:
            let next = self.connection.operator.applying(event)
            if next != self.connection.operator { self.connection.operator = next }
            // Operator success retires the shown problem once the node is up. Node success or failure
            // owns it while the node is down; a recorded preconnect failure owns its own.
            if case .connected = event, self.gatewayConnected, let problem = self.lastGatewayProblem,
               problem != self.gatewayPreconnectProblem?.problem
            {
                self.lastGatewayProblem = nil
            }
        }
        if self.connection.isPaused {
            switch event {
            case .failed, .dropped: self.stopReconnectingSessions()
            default: break
            }
        }
        return true
    }

    private func stopReconnectingSessions() {
        let stopNode = self.connection.node.connectedInfo == nil
        let stopOperator = self.connection.operator.connectedInfo == nil && !self.connection.allowsOperatorReconnect
        Task {
            if stopNode { await self.nodeGateway.disconnect() }
            if stopOperator { await self.operatorGateway.disconnect() }
        }
    }

    /// Pass a role to leave only that session's pause.
    func resumeAfterUserAction(only role: GatewaySessionRole? = nil) {
        if role != .operator, self.connection.node.pausedProblem != nil { self.connection.node = .idle }
        if role != .node, self.connection.operator.pausedProblem != nil { self.connection.operator = .idle }
    }

    func clearGatewayConnectionProblem() {
        let activeStableID = self.activeGatewayConnectConfig?.effectiveStableID ?? self.connectedGatewayID
        // Success belongs to the active route, not another target still awaiting trust.
        if activeStableID == nil ||
            GatewayStableIdentifier.matches(self.gatewayPreconnectProblem?.stableID, activeStableID)
        {
            self.gatewayPreconnectProblem = nil
        }
        self.lastGatewayProblem = self.operatorGatewayProblem
    }

    func beginGatewayPreconnectVerification(stableID: String) {
        if let preconnectProblem = self.gatewayPreconnectProblem,
           GatewayStableIdentifier.matches(preconnectProblem.stableID, stableID)
        {
            self.lastGatewayProblem = preconnectProblem.problem
        } else {
            let activeStableID = self.activeGatewayConnectConfig?.effectiveStableID ?? self.connectedGatewayID
            if self.gatewayPreconnectProblem != nil || !GatewayStableIdentifier.matches(activeStableID, stableID) {
                self.lastGatewayProblem = nil
            }
            self.gatewayPreconnectProblem = nil
        }
        self.setGatewayConnectionProgress(.verifyingTLS)
    }

    func failGatewayPreconnectVerification(
        _ problem: GatewayConnectionProblem,
        stableID: String,
        host: String?,
        expectedGeneration: UInt64?)
    {
        guard expectedGeneration == self.gatewayConnectGeneration else { return }
        let problem = GatewayConnectionIssue.addingEndpointGuidance(to: problem, host: host)
        self.gatewayPreconnectProblem = (stableID: stableID, problem: problem)
        // The failure belongs to a target that has not committed, so no session phase changes.
        self.lastGatewayProblem = problem
        self.setGatewayConnectionProgress(nil)
    }

    func cancelGatewayPreconnectVerification() {
        guard self.gatewayPreconnectProblem != nil else { return }
        self.gatewayPreconnectProblem = nil
        self.clearGatewayConnectionProblem()
    }

    func gatewayPreconnectProblemKind(for stableID: String) -> GatewayConnectionProblem.Kind? {
        self.hasGatewayPreconnectProblem(for: stableID) ? self.gatewayPreconnectProblem?.problem.kind : nil
    }

    func hasGatewayPreconnectProblem(for stableID: String) -> Bool {
        guard let preconnectProblem = self.gatewayPreconnectProblem else { return false }
        return GatewayStableIdentifier.matches(preconnectProblem.stableID, stableID) &&
            self.lastGatewayProblem == preconnectProblem.problem
    }

    var unresolvedGatewayPreconnectStableID: String? {
        self.gatewayPreconnectProblem?.stableID
    }

    private func applyGatewayConnectionProblem(
        _ problem: GatewayConnectionProblem,
        route: (generation: UInt64, stableID: String)?)
    {
        guard self.apply(.failed(problem), to: .node, route: route) else { return }
        self.lastGatewayProblem = problem
    }

    func applyOperatorGatewayConnectionProblem(
        _ problem: GatewayConnectionProblem,
        route: (generation: UInt64, stableID: String)?)
    {
        let problem = GatewayConnectionIssue.addingEndpointGuidance(
            to: problem,
            host: self.activeGatewayConnectConfig?.url.host)
        guard self.apply(.failed(problem), to: .operator, route: route) else { return }
        self.lastGatewayProblem = problem
    }

    private func shouldStartOperatorGatewayLoop(
        token: String?,
        bootstrapToken: String?,
        password: String?,
        deviceAuthGatewayID: String,
        allowStoredDeviceAuth: Bool = true,
        ingressPrincipal: CloudflareAccessPrincipal? = nil,
        hasBasicProxyLogin: Bool = false,
        personalTailscaleAuthentication: Bool,
        deviceIdentityProfile: GatewayDeviceIdentityProfile = .primary) -> Bool
    {
        let bindingStore = GatewayAccessDeviceAuthBindingStore.shared
        let storedOperatorAuth = bindingStore.storedDeviceAuth(
            role: "operator",
            gatewayID: deviceAuthGatewayID,
            profile: deviceIdentityProfile)
        let canUseStoredOperatorAuth = bindingStore.allowsStoredDeviceAuth(
            entry: storedOperatorAuth,
            principal: ingressPrincipal,
            gatewayID: deviceAuthGatewayID,
            role: "operator",
            profile: deviceIdentityProfile,
            fallbackAllowed: allowStoredDeviceAuth)
        return Self.shouldStartOperatorGatewayLoop(
            token: token,
            bootstrapToken: bootstrapToken,
            password: password,
            hasStoredOperatorToken: canUseStoredOperatorAuth && storedOperatorAuth != nil,
            // Ingress authentication can connect without a Gateway secret; the Gateway still owns admission.
            hasVerifiedIngressPrincipal: ingressPrincipal != nil || personalTailscaleAuthentication,
            hasBasicProxyLogin: hasBasicProxyLogin)
    }

    nonisolated static func shouldStartOperatorGatewayLoop(
        token: String?,
        bootstrapToken: String?,
        password: String?,
        hasStoredOperatorToken: Bool,
        hasVerifiedIngressPrincipal: Bool = false,
        hasBasicProxyLogin: Bool = false) -> Bool
    {
        if self.hasSharedGatewayCredential(token: token, password: password) { return true }
        let trimmedBootstrapToken = bootstrapToken?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        if !trimmedBootstrapToken.isEmpty {
            return false
        }
        return hasStoredOperatorToken || hasVerifiedIngressPrincipal || hasBasicProxyLogin
    }

    private nonisolated static func hasSharedGatewayCredential(token: String?, password: String?) -> Bool {
        token?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty == false ||
            password?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty == false
    }

    private func currentGatewayReconnectAuth(fallback: GatewayConnectConfig) -> GatewayNodeSessionCredentials {
        let config = self.activeGatewayConnectConfig ?? fallback
        return GatewayNodeSessionCredentials(
            token: config.token,
            bootstrapToken: config.bootstrapToken,
            password: config.password)
    }

    func currentGatewayReconnectOptions(
        stableID: String,
        fallback: GatewayConnectOptions) -> GatewayConnectOptions
    {
        guard let config = activeGatewayConnectConfig,
              GatewayStableIdentifier.matches(config.effectiveStableID, stableID)
        else { return fallback }
        return config.nodeOptions
    }

    nonisolated static func usesBootstrapCredential(
        token: String?,
        bootstrapToken: String?,
        password: String?) -> Bool
    {
        !self.hasSharedGatewayCredential(token: token, password: password) &&
            bootstrapToken?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty == false
    }

    private enum GatewayCredentialHandoffError: Error {
        case missingRoles(Set<String>)
        case persistenceFailed
    }

    private func completeSuccessfulGatewayAuthHandoff(
        stableID: String,
        routeGeneration: UInt64,
        authRoles: (received: Set<String>, persisted: Set<String>),
        nodeOptions: GatewayConnectOptions) async -> GatewayConnectOptions?
    {
        guard self.isCurrentGatewayRoute(generation: routeGeneration, stableID: stableID) else { return nil }
        do {
            // Bootstrap authentication is single-use. Do not keep a consumed bootstrap
            // route alive unless both replacement sessions can authenticate from secure storage.
            let requiredRoles: Set = ["node", "operator"]
            guard authRoles.persisted.isSuperset(of: requiredRoles) else {
                if nodeOptions.allowStoredDeviceAuth {
                    return nodeOptions
                }
                let missingRoles = requiredRoles.subtracting(authRoles.received)
                throw missingRoles.isEmpty
                    ? GatewayCredentialHandoffError.persistenceFailed
                    : GatewayCredentialHandoffError.missingRoles(missingRoles)
            }
            guard let config = activeGatewayConnectConfig,
                  GatewayStableIdentifier.matches(config.effectiveStableID, stableID)
            else { return nil }
            let instanceID = GatewaySettingsStore.currentInstanceID()
            let deviceAuthGatewayID = nodeOptions.deviceAuthGatewayID ?? stableID
            if let principal = config.ingressAuthorization?.principal {
                guard GatewayAccessDeviceAuthBindingStore.shared.bindGatewayIssuedToken(
                    principal: principal,
                    gatewayID: deviceAuthGatewayID,
                    role: "operator",
                    profile: nodeOptions.deviceIdentityProfile,
                    persistedRoles: authRoles.persisted),
                    GatewayAccessDeviceAuthBindingStore.shared.bindGatewayIssuedToken(
                        principal: principal,
                        gatewayID: deviceAuthGatewayID,
                        role: "node",
                        profile: nodeOptions.deviceIdentityProfile,
                        persistedRoles: authRoles.persisted)
                else { throw GatewayCredentialHandoffError.persistenceFailed }
            }
            if let metadata = GatewaySettingsStore.loadGatewayCredentialMetadata(
                instanceId: instanceID,
                gatewayStableID: deviceAuthGatewayID),
                metadata.suppressStoredDeviceAuth
            {
                guard try GatewaySettingsStore.completeGatewayCredentialHandoff(
                    instanceId: instanceID,
                    gatewayStableID: deviceAuthGatewayID)
                else { throw GatewayCredentialHandoffError.persistenceFailed }
            }
            var reconnectOptions = nodeOptions
            reconnectOptions.allowStoredDeviceAuth = true
            let reconnectConfig = GatewayConnectConfig(
                url: config.url,
                stableID: config.stableID,
                tls: config.tls,
                token: config.token,
                bootstrapToken: nil,
                password: config.password,
                nodeOptions: reconnectOptions,
                ingressAuthorization: config.ingressAuthorization,
                personalTailscaleAuthentication: config.personalTailscaleAuthentication)
            self.activeGatewayConnectConfig = reconnectConfig

            if self.operatorGatewayTask == nil,
               self.shouldStartOperatorGatewayLoop(
                   token: config.operatorCredentials.token,
                   bootstrapToken: nil,
                   password: config.operatorCredentials.password,
                   deviceAuthGatewayID: deviceAuthGatewayID,
                   allowStoredDeviceAuth: true,
                   ingressPrincipal: config.ingressAuthorization?.principal,
                   hasBasicProxyLogin: config.ingressAuthorization?.basicLogin != nil,
                   personalTailscaleAuthentication: config.personalTailscaleAuthentication,
                   deviceIdentityProfile: reconnectOptions.deviceIdentityProfile)
            {
                let sessionBox = config.webSocketSessionBox()
                self.startOperatorGatewayLoop(
                    config: reconnectConfig,
                    sessionBox: sessionBox)
            }
            return reconnectOptions
        } catch {
            await self.handleGatewayCredentialHandoffFailure(
                stableID: stableID,
                routeGeneration: routeGeneration,
                error: error)
            return nil
        }
    }

    private func gatewayOptionsAfterSuccessfulConnection(
        _ nodeOptions: GatewayConnectOptions,
        stableID: String,
        routeGeneration: UInt64,
        auth: GatewayNodeSessionCredentials,
        previousTokenVersion: GatewayAccessDeviceAuthBindingStore.TokenVersion?) async -> GatewayConnectOptions?
    {
        guard self.isCurrentGatewayRoute(generation: routeGeneration, stableID: stableID) else { return nil }
        if !nodeOptions.allowStoredDeviceAuth, Self.usesBootstrapCredential(
            token: auth.token,
            bootstrapToken: auth.bootstrapToken,
            password: auth.password)
        {
            let authRoles = await nodeGateway.currentDeviceAuthRoles()
            return await self.completeSuccessfulGatewayAuthHandoff(
                stableID: stableID,
                routeGeneration: routeGeneration,
                authRoles: authRoles,
                nodeOptions: nodeOptions)
        }
        guard let config = self.activeGatewayConnectConfig,
              GatewayStableIdentifier.matches(config.effectiveStableID, stableID)
        else { return nil }
        return Self.nodeOptionsAfterSuccessfulDeviceAuthHandshake(
            nodeOptions,
            principal: config.ingressAuthorization?.principal,
            gatewayID: nodeOptions.deviceAuthGatewayID ?? stableID,
            profile: nodeOptions.deviceIdentityProfile,
            previousTokenVersion: previousTokenVersion)
    }

    private func handleGatewayCredentialHandoffFailure(
        stableID: String,
        routeGeneration: UInt64,
        error: Error) async
    {
        // Both handoff checks can fail for one connection; the first pause owns the route.
        guard self.isCurrentGatewayRoute(generation: routeGeneration, stableID: stableID),
              self.nodeGatewayProblem == nil
        else { return }
        let problem: GatewayConnectionProblem
        let technicalDetails: String
        switch error {
        case let GatewayCredentialHandoffError.missingRoles(roles):
            technicalDetails = "Gateway credential handoff missing roles: \(roles.sorted().joined(separator: ", "))."
            problem = GatewayConnectionProblem(
                kind: .unknown,
                owner: .gateway,
                title: "Gateway setup incomplete",
                message: """
                The Gateway did not provide all credentials required by this iPhone. \
                Generate a new iPhone setup code on the Gateway, then scan it in Settings → Gateway. \
                Automatic reconnect is paused until you retry setup.
                """,
                docsURL: URL(string: "https://docs.openclaw.ai/platforms/ios"),
                retryable: true,
                pauseReconnect: true,
                technicalDetails: technicalDetails)
        default:
            technicalDetails = error is GatewayCredentialHandoffError
                ? "Gateway credential handoff persistence failed."
                : "Gateway credential handoff persistence failed: \(error.localizedDescription)"
            problem = GatewayConnectionProblem(
                kind: .unknown,
                owner: .iphone,
                title: "Credential save failed",
                message: "OpenClaw disconnected because it could not securely save the new gateway credential.",
                retryable: true,
                pauseReconnect: true,
                technicalDetails: technicalDetails)
        }
        GatewayDiagnostics.log(technicalDetails)
        // The pause stops reconnects in this run; relaunch must not dial the failed handoff either.
        UserDefaults.standard.set(false, forKey: "gateway.autoconnect")
        // Pause before cancelling the loops so their exit keeps this problem.
        self.applyGatewayConnectionProblem(problem, route: (routeGeneration, stableID))
        self.nodeGatewayTask?.cancel()
        self.nodeGatewayTask = nil
        self.operatorGatewayTask?.cancel()
        self.operatorGatewayTask = nil
        await self.nodeGateway.disconnect()
        await self.operatorGateway.disconnect()
    }

    private func refreshBackgroundReconnectSuppressionIfNeeded(source: String) {
        guard self.isBackgrounded else { return }
        guard !self.backgroundReconnectSuppressed else { return }
        guard let leaseUntil = backgroundReconnectLeaseUntil else {
            self.suppressBackgroundReconnect(reason: "\(source):no_lease")
            return
        }
        if Date() >= leaseUntil {
            self.suppressBackgroundReconnect(reason: "\(source):lease_expired")
        }
    }

    private func shouldPauseReconnectLoopInBackground(source: String) -> Bool {
        self.refreshBackgroundReconnectSuppressionIfNeeded(source: source)
        return self.isBackgrounded && self.backgroundReconnectSuppressed
    }

    private enum GatewayReconnectWait {
        case backgroundSuppression
        case foregroundConnection
        case retry
    }

    private func gatewayReconnectWait(
        owner: GatewaySessionRole,
        pairingRetry: inout GatewayPairingRetry) -> GatewayReconnectWait?
    {
        let eligible = self.routeAllowsReconnect
        let waitingRole: GatewaySessionRole = self.operatorGatewayProblem == nil ? .node : .operator
        if pairingRetry.isDue(
            active: eligible && self.isSceneActive && owner == waitingRole && self.connection.isPausedOnlyForPairing,
            now: .now)
        {
            self.resumeAfterUserAction(only: owner)
            return nil
        }
        if eligible, !self.connection.isPaused || (owner == .operator && self.connection.allowsOperatorReconnect) {
            let source = owner == .node ? "node_loop" : "operator_loop"
            if self.shouldPauseReconnectLoopInBackground(source: source) {
                return .backgroundSuppression
            }
            guard self.isGatewayConnected(owner) else { return nil }
        }
        return !self.isBackgrounded && self.isGatewayConnected(owner) ? .foregroundConnection : .retry
    }

    private func sleepBeforeGatewayRetry(_ role: GatewaySessionRole, seconds: Double) async {
        let sleep = Task { _ = try? await Task.sleep(for: .seconds(seconds)) }
        self.gatewayRetrySleeps[role] = sleep
        await withTaskCancellationHandler { await sleep.value } onCancel: { sleep.cancel() }
        if self.gatewayRetrySleeps[role] == sleep { self.gatewayRetrySleeps[role] = nil }
    }

    private func waitForGatewayReconnectRecheck(owner: GatewaySessionRole, wait: GatewayReconnectWait) async {
        if wait == .retry {
            // Recheck grace and lease expiry while background connections are allowed.
            await self.sleepBeforeGatewayRetry(owner, seconds: 1)
            return
        }
        let waiting = Observations {
            if wait == .backgroundSuppression {
                // A new lease clears suppression even if the app stays in the background.
                self.isBackgrounded && self.backgroundReconnectSuppressed
            } else {
                !self.isBackgrounded && self.isGatewayConnected(owner)
            }
        }
        for await stillWaiting in waiting where !stillWaiting {
            return
        }
    }

    private func isCurrentGatewayRoute(generation: UInt64, stableID: String) -> Bool {
        generation == self.gatewayRouteGeneration &&
            GatewayStableIdentifier.matches(
                self.activeGatewayConnectConfig?.effectiveStableID,
                stableID)
    }

    private func isCurrentExecApprovalReadbackRoute(generation: UInt64, stableID: String) -> Bool {
        #if DEBUG
        if self.testExecApprovalPromptFetchHandler != nil {
            return generation == self.gatewayRouteGeneration &&
                GatewayStableIdentifier.matches(
                    self.currentExecApprovalGatewayStableID(),
                    stableID)
        }
        #endif
        return self.isCurrentGatewayRoute(generation: generation, stableID: stableID)
    }

    private func gatewayRouteCheck(
        generation: UInt64,
        stableID: String) -> @MainActor @Sendable () -> Bool
    {
        { [weak self] in
            self?.isCurrentGatewayRoute(generation: generation, stableID: stableID) == true
        }
    }

    private func handleOperatorGatewayConnected(
        url: URL,
        stableID: String,
        routeGeneration: UInt64) async
    {
        guard !self.isLocalGatewayFixtureEnabled,
              self.isCurrentGatewayRoute(generation: routeGeneration, stableID: stableID)
        else { return }
        guard let route = await self.operatorGateway.currentRoute() else { return }
        let access = await self.operatorGateway.currentReactionAccess(ifCurrentRoute: route)
        let supportsAgentFinished = await self.operatorGateway.supportsServerCapability(
            .iosAgentFinished, ifCurrentRoute: route) == true
        // Control UI pages build their URL when they appear after connect; admit the mount first.
        await self.refreshControlUiBasePath(stableID: stableID, routeGeneration: routeGeneration)
        let subscription = await Self.makeOperatorEventSubscription(gateway: self.operatorGateway)
        guard await self.operatorGateway.currentRoute() == route,
              !self.isLocalGatewayFixtureEnabled,
              self.isCurrentGatewayRoute(generation: routeGeneration, stableID: stableID),
              self.activeGatewayConnectConfig?.ingressAuthorization?.isCurrent() ?? true
        else {
            subscription.cancel()
            return
        }
        self.operatorTalkConnectionGeneration &+= 1
        let talkConnectionGeneration = self.operatorTalkConnectionGeneration
        self.operatorTalkHydrationGeneration = talkConnectionGeneration
        defer {
            if self.operatorTalkHydrationGeneration == talkConnectionGeneration {
                self.operatorTalkHydrationGeneration = nil
            }
        }
        let shouldContinue: @MainActor @Sendable () -> Bool = { [weak self] in
            guard let self else { return false }
            return self.operatorTalkConnectionGeneration == talkConnectionGeneration &&
                self.isCurrentGatewayRoute(generation: routeGeneration, stableID: stableID)
        }
        self.startOperatorEventSync(
            subscription: subscription,
            operatorRoute: route,
            shouldContinue: shouldContinue)
        self.apply(
            .connected(GatewaySessionInfo(
                supportsAgentFinished: supportsAgentFinished,
                hasAdminScope: access?.scopes?.contains("operator.admin") == true,
                roleAllowsAdmin: access?.roleAllowsAdmin,
                profileID: access?.userID)),
            to: .operator,
            route: (routeGeneration, stableID))
        await self.refreshDesktopObserveAvailability(
            stableID: stableID,
            routeGeneration: routeGeneration)
        guard self.isCurrentGatewayRoute(generation: routeGeneration, stableID: stableID) else { return }
        GatewayDiagnostics.log(
            "operator gateway connected host=\(url.host ?? "?") scheme=\(url.scheme ?? "?")")

        // Resolve an untouched address once, without delaying chat or reconnect hydration.
        if GatewaySettingsStore.loadGatewayRegistry().entries.contains(where: {
            GatewayStableIdentifier.matches($0.stableID, stableID) && $0.hasAutomaticAddressName
        }) {
            Task {
                struct HostInfo: Decodable { let machineName: String }
                guard await self.operatorGateway.supportsServerMethod("system.info", ifCurrentRoute: route) == true,
                      let data = try? await self.operatorGateway.request(
                          method: "system.info",
                          paramsJSON: "{}",
                          timeoutSeconds: 5,
                          ifCurrentRoute: route),
                      let info = try? JSONDecoder().decode(HostInfo.self, from: data), shouldContinue()
                else { return }
                GatewaySettingsStore.setGatewayName(info.machineName, stableID: stableID, onlyIfAutomatic: true)
            }
        }
        // Watch approval resolutions flush from the reconcile-gated watch path
        // (reconcileWatchExecApprovalCache), not eagerly on operator connect.
        if let chatSessionRoutingRestoreTask {
            await chatSessionRoutingRestoreTask.value
        }
        guard shouldContinue() else { return }
        self.chatSessionRoutingRestoreTask = nil
        if self.pendingCompletion != nil {
            Task { await self.openPendingCompletion() }
        }
        self.isGatewayOverviewStale = true
        await self.refreshBrandingFromGateway(shouldApply: shouldContinue)
        guard shouldContinue() else { return }
        await self.refreshAgentsFromGateway(shouldApply: shouldContinue)
        guard shouldContinue() else { return }
        await self.talkMode.reloadConfig(shouldApply: shouldContinue)
        guard shouldContinue() else { return }
        self.requestTalkPermissionUpgradeIfNeeded()
        if self.forceOperatorTalkPermissionUpgradeRequest {
            guard !self.talkMode.gatewayTalkPermissionState.requiresTalkPermissionAction else { return }
            self.cancelTalkPermissionUpgrade()
        }
        self.admitTalkAfterSessionHydration()
        await self.talkMode.prefetchRealtimeSessionIfReady(
            shouldApply: shouldContinue)
        guard shouldContinue() else { return }
        await refreshShareRouteFromGateway(shouldApply: shouldContinue)
        guard shouldContinue() else { return }
        await registerAPNsTokenIfNeeded(shouldContinue: shouldContinue)
        guard shouldContinue() else { return }
        Task { [weak self] in
            await self?.refreshWakeWordsFromGateway(shouldApply: shouldContinue)
        }
        await self.prepareShareGatewayDeviceAuth(stableID: stableID, shouldContinue: shouldContinue)
    }

    private func prepareShareGatewayDeviceAuth(
        stableID: String,
        shouldContinue: @escaping @MainActor @Sendable () -> Bool) async
    {
        guard let config = self.activeGatewayConnectConfig,
              config.ingressAuthorization?.requiresForegroundSignIn != true
        else { return }
        do {
            try await ShareGatewayRelaySettings.prepareDeviceAuth(
                operatorGateway: self.operatorGateway,
                url: config.url,
                gatewayStableID: config.nodeOptions.deviceAuthGatewayID ?? stableID,
                sessionBox: ShareGatewayRelaySettings.webSocketSessionBox(
                    tlsFingerprintSHA256: config.tls?.expectedFingerprint,
                    requiresSystemTrust: config.ingressAuthorization?.basicLogin != nil),
                extraHeadersProvider: {
                    try await MainActor.run {
                        guard shouldContinue() else { throw CancellationError() }
                        let headers = GatewaySettingsStore.loadGatewayCustomHeaders(gatewayStableID: stableID)
                        return try config.ingressAuthorization?.basicLogin?.headers(
                            for: config.url, customHeaders: headers) ?? headers
                    }
                })
        } catch {
            guard shouldContinue() else { return }
            ShareGatewayRelaySettings.saveLastEvent(
                "Sharing setup incomplete: open OpenClaw to reconnect, then try sharing again.")
        }
    }

    private func admitTalkAfterSessionHydration() {
        self.synchronizeTalkSessionKey()
        self.talkMode.updateGatewayConnected(true)
    }

    private func handleNodeGatewayConnected(
        url: URL,
        stableID: String,
        routeGeneration: UInt64,
        nodeOptions: GatewayConnectOptions,
        auth: GatewayNodeSessionCredentials) async
    {
        guard !self.isLocalGatewayFixtureEnabled,
              self.isCurrentGatewayRoute(generation: routeGeneration, stableID: stableID)
        else { return }
        let usedBootstrapToken = Self.usesBootstrapCredential(
            token: auth.token,
            bootstrapToken: auth.bootstrapToken,
            password: auth.password)
        if usedBootstrapToken {
            let authRoles = await nodeGateway.currentDeviceAuthRoles()
            guard await self.completeSuccessfulGatewayAuthHandoff(
                stableID: stableID,
                routeGeneration: routeGeneration,
                authRoles: authRoles,
                nodeOptions: nodeOptions) != nil
            else { return }
        }

        guard self.apply(
            .connected(GatewaySessionInfo(serverName: url.host ?? "gateway")),
            to: .node,
            route: (routeGeneration, stableID))
        else { return }
        self.clearGatewayConnectionProblem()
        _ = GatewaySettingsStore.markGatewayConnected(
            stableID: stableID,
            atMs: Int(Date().timeIntervalSince1970 * 1000))
        if self.autoConnectEnabledGeneration != self.gatewayConnectGeneration {
            self.autoConnectEnabledGeneration = self.gatewayConnectGeneration
            UserDefaults.standard.set(true, forKey: "gateway.autoconnect")
        }
        guard self.isCurrentGatewayRoute(generation: routeGeneration, stableID: stableID) else { return }
        let requiresForegroundSignIn = self.activeGatewayConnectConfig?.ingressAuthorization?
            .requiresForegroundSignIn == true
        ShareGatewayRelaySettings.saveConfig(ShareGatewayRelayConfig(
            gatewayURLString: url.absoluteString,
            gatewayStableID: nodeOptions.deviceAuthGatewayID,
            token: requiresForegroundSignIn ? nil : auth.token,
            password: requiresForegroundSignIn ? nil : auth.password,
            sessionKey: self.mainSessionKey,
            contact: self.defaultShareContact,
            deliveryChannel: self.shareDeliveryChannel,
            deliveryTo: self.shareDeliveryTo,
            requiresForegroundSignIn: requiresForegroundSignIn,
            tlsFingerprintSHA256: requiresForegroundSignIn
                ? nil : self.activeGatewayConnectConfig?.tls?.expectedFingerprint,
            customHeaders: requiresForegroundSignIn ? nil : GatewaySettingsStore.loadGatewayCustomHeaders(
                gatewayStableID: stableID),
            basicProxyLogin: self.activeGatewayConnectConfig?.ingressAuthorization?.basicLogin))
        GatewayDiagnostics.log(
            "gateway connected host=\(url.host ?? "?") scheme=\(url.scheme ?? "?")")

        if let address = await nodeGateway.currentRemoteAddress() {
            guard self.apply(.addressResolved(address), to: .node, route: (routeGeneration, stableID)) else { return }
        }
        guard self.isCurrentGatewayRoute(generation: routeGeneration, stableID: stableID) else { return }
        let shouldContinue = self.gatewayRouteCheck(
            generation: routeGeneration,
            stableID: stableID)
        await self.startNodePublishers(shouldContinue: shouldContinue)
        guard shouldContinue() else { return }
        await onNodeGatewayConnected(shouldContinue: shouldContinue)
        guard shouldContinue() else { return }
        SignificantLocationMonitor.startIfNeeded(
            locationService: self.locationService,
            locationMode: self.locationMode(),
            gateway: self.nodeGateway,
            beforeSend: { [weak self] in
                await self?.handleSignificantLocationWakeIfNeeded()
            })
    }

    private func startOperatorGatewayLoop(
        config: GatewayConnectConfig,
        sessionBox: WebSocketSessionBox?)
    {
        let stableID = config.effectiveStableID
        let routeGeneration = self.gatewayRouteGeneration
        // Async reconnect helpers can resume after Disconnect or a target switch. Only the
        // current route may install a new loop after those suspension points.
        guard self.isCurrentGatewayRoute(generation: routeGeneration, stableID: stableID) else { return }
        let ingressAuthorization = config.ingressAuthorization
        // Operator session reconnects independently (chat/talk/config/voicewake), but we tie its
        // lifecycle to the current gateway config so it doesn't keep running across Disconnect.
        self.operatorGatewayTask = Task { [weak self] in
            guard let self else { return }
            var pairingRetry = GatewayPairingRetry()
            var attempt = 0
            while !Task.isCancelled,
                  self.isCurrentGatewayRoute(generation: routeGeneration, stableID: stableID)
            {
                if let wait = self.gatewayReconnectWait(owner: .operator, pairingRetry: &pairingRetry) {
                    await self.waitForGatewayReconnectRecheck(owner: .operator, wait: wait)
                    continue
                }

                self.apply(.attemptStarted, to: .operator, route: (routeGeneration, stableID))
                let reconnectAuth = (self.activeGatewayConnectConfig ?? config).operatorCredentials
                // Bootstrap handoff enables stored auth in the active config. Reconnects must
                // consume that current ownership state instead of the loop's one-shot bootstrap options.
                let reconnectOptions = self.currentGatewayReconnectOptions(
                    stableID: stableID,
                    fallback: config.nodeOptions)
                let talkPermissionUpgradeRequest = self.forceOperatorTalkPermissionUpgradeRequest
                let deviceAuthGatewayID = reconnectOptions.deviceAuthGatewayID ?? stableID
                let principal = ingressAuthorization?.principal
                let operatorAuthState = self.operatorDeviceAuthState(
                    gatewayID: deviceAuthGatewayID,
                    principal: principal,
                    profile: reconnectOptions.deviceIdentityProfile,
                    fallbackAllowed: reconnectOptions.allowStoredDeviceAuth)
                let operatorOptions = self.reconnectOperatorOptions(
                    clientId: reconnectOptions.clientId,
                    reconnectOptions: reconnectOptions,
                    gatewayID: deviceAuthGatewayID,
                    credentials: reconnectAuth,
                    principal: principal,
                    forceTalkPermissionUpgradeRequest: talkPermissionUpgradeRequest,
                    allowStoredDeviceAuth: operatorAuthState.allowStoredDeviceAuth)

                do {
                    try await self.operatorGateway.connect(
                        url: config.url,
                        credentials: reconnectAuth,
                        connectOptions: operatorOptions,
                        sessionBox: sessionBox,
                        extraHeadersProvider: {
                            if let ingressAuthorization {
                                return try await ingressAuthorization.headers(config.url)
                            }
                            return GatewaySettingsStore.loadGatewayCustomHeaders(gatewayStableID: stableID)
                        },
                        onConnected: { [weak self] in
                            await self?.handleOperatorGatewayConnectedAfterDeviceAuthHandshake(
                                url: config.url,
                                stableID: stableID,
                                routeGeneration: routeGeneration,
                                principal: principal,
                                gatewayID: deviceAuthGatewayID,
                                profile: reconnectOptions.deviceIdentityProfile,
                                previousTokenVersion: operatorAuthState.tokenVersion)
                        },
                        onDisconnected: { [weak self] reason in
                            guard let self else { return }
                            await MainActor.run {
                                guard self.apply(.dropped, to: .operator, route: (routeGeneration, stableID))
                                else { return }
                                self.talkMode.updateGatewayConnected(false)
                                // The Live Activity turns to "No updates since …" until the Gateway is back.
                            }
                            GatewayDiagnostics.log("operator gateway disconnected reason=\(reason)")
                        },
                        onInvoke: { req in
                            // Operator session should not handle node.invoke requests.
                            BridgeInvokeResponse(
                                id: req.id,
                                ok: false,
                                error: OpenClawNodeError(
                                    code: .invalidRequest,
                                    message: "INVALID_REQUEST: operator session cannot invoke node commands"))
                        },
                        onRouteInvalidated: { [weak self] in
                            await MainActor.run {
                                self?.handleOperatorGatewayRouteInvalidated(
                                    routeGeneration: routeGeneration,
                                    stableID: stableID)
                            }
                        })

                    attempt = 0
                    await self.sleepBeforeGatewayRetry(.operator, seconds: 1)
                } catch {
                    guard self.isCurrentGatewayRoute(
                        generation: routeGeneration,
                        stableID: stableID) else { break }
                    attempt += 1
                    GatewayDiagnostics.log("operator gateway connect error: \(error.localizedDescription)")
                    let problem: GatewayConnectionProblem? = await MainActor.run {
                        let nextProblem = GatewayConnectionProblemMapper.map(error: error)
                        let route = (generation: routeGeneration, stableID: stableID)
                        guard !self.isLocalGatewayFixtureEnabled,
                              self.isCurrentGatewayRoute(generation: route.generation, stableID: route.stableID)
                        else { return nil }
                        if let nextProblem, nextProblem.needsPairingApproval || nextProblem.pauseReconnect {
                            self.applyOperatorGatewayConnectionProblem(nextProblem, route: route)
                        } else {
                            // Retryable failures back off without recording a problem.
                            self.apply(.failed(nextProblem), to: .operator, route: route)
                        }
                        if talkPermissionUpgradeRequest, nextProblem?.kind == .pairingScopeUpgradeRequired {
                            self.talkMode.markTalkPermissionUpgradeRequested()
                        }
                        return nextProblem
                    }
                    // The loop waits on the pause at its top; apply stopped this socket's watchdog.
                    if problem?.needsPairingApproval == true || problem?.pauseReconnect == true { continue }
                    let sleepSeconds = min(8.0, 0.5 * pow(1.7, Double(attempt)))
                    await self.sleepBeforeGatewayRetry(.operator, seconds: sleepSeconds)
                }
            }
        }
    }

    private static func nodeDeviceAuthState(
        gatewayID: String,
        principal: CloudflareAccessPrincipal?,
        profile: GatewayDeviceIdentityProfile,
        fallbackAllowed: Bool) -> (
        allowStoredDeviceAuth: Bool,
        tokenVersion: GatewayAccessDeviceAuthBindingStore.TokenVersion?)
    {
        let bindingStore = GatewayAccessDeviceAuthBindingStore.shared
        let stored = bindingStore.storedDeviceAuth(
            role: "node",
            gatewayID: gatewayID,
            profile: profile)
        return (
            allowStoredDeviceAuth: bindingStore.allowsStoredDeviceAuth(
                entry: stored,
                principal: principal,
                gatewayID: gatewayID,
                role: "node",
                profile: profile,
                fallbackAllowed: fallbackAllowed),
            tokenVersion: bindingStore.tokenVersion(for: stored))
    }

    private static func nodeOptionsAfterSuccessfulDeviceAuthHandshake(
        _ options: GatewayConnectOptions,
        principal: CloudflareAccessPrincipal?,
        gatewayID: String,
        profile: GatewayDeviceIdentityProfile,
        previousTokenVersion: GatewayAccessDeviceAuthBindingStore.TokenVersion?) -> GatewayConnectOptions
    {
        guard let principal,
              GatewayAccessDeviceAuthBindingStore.shared.bindCurrentTokenAfterHandshake(
                  principal: principal,
                  gatewayID: gatewayID,
                  role: "node",
                  profile: profile,
                  previousVersion: previousTokenVersion)
        else { return options }
        var next = options
        next.allowStoredDeviceAuth = true
        return next
    }

    private func operatorDeviceAuthState(
        gatewayID: String,
        principal: CloudflareAccessPrincipal?,
        profile: GatewayDeviceIdentityProfile,
        fallbackAllowed: Bool) -> (
        allowStoredDeviceAuth: Bool,
        tokenVersion: GatewayAccessDeviceAuthBindingStore.TokenVersion?)
    {
        let bindingStore = GatewayAccessDeviceAuthBindingStore.shared
        let stored = bindingStore.storedDeviceAuth(
            role: "operator",
            gatewayID: gatewayID,
            profile: profile)
        return (
            allowStoredDeviceAuth: bindingStore.allowsStoredDeviceAuth(
                entry: stored,
                principal: principal,
                gatewayID: gatewayID,
                role: "operator",
                profile: profile,
                fallbackAllowed: fallbackAllowed),
            tokenVersion: bindingStore.tokenVersion(for: stored))
    }

    private func reconnectOperatorOptions(
        clientId: String,
        reconnectOptions: GatewayConnectOptions,
        gatewayID: String,
        credentials: GatewayNodeSessionCredentials,
        principal: CloudflareAccessPrincipal?,
        forceTalkPermissionUpgradeRequest: Bool,
        allowStoredDeviceAuth: Bool) -> GatewayConnectOptions
    {
        self.makeOperatorConnectOptions(
            clientId: clientId,
            displayName: reconnectOptions.clientDisplayName,
            deviceAuthGatewayID: gatewayID,
            includeAdminScope: self.shouldRequestOperatorAdminScope(
                gatewayID: gatewayID,
                token: credentials.token,
                password: credentials.password,
                forceTalkPermissionUpgradeRequest: forceTalkPermissionUpgradeRequest,
                ingressPrincipal: principal,
                deviceIdentityProfile: reconnectOptions.deviceIdentityProfile),
            includeApprovalScope: self.shouldRequestOperatorApprovalScope(
                gatewayID: gatewayID,
                token: credentials.token,
                password: credentials.password,
                forceTalkPermissionUpgradeRequest: forceTalkPermissionUpgradeRequest,
                ingressPrincipal: principal,
                deviceIdentityProfile: reconnectOptions.deviceIdentityProfile),
            forceExplicitScopes: forceTalkPermissionUpgradeRequest,
            allowStoredDeviceAuth: allowStoredDeviceAuth)
    }

    private func handleOperatorGatewayConnectedAfterDeviceAuthHandshake(
        url: URL,
        stableID: String,
        routeGeneration: UInt64,
        principal: CloudflareAccessPrincipal?,
        gatewayID: String,
        profile: GatewayDeviceIdentityProfile,
        previousTokenVersion: GatewayAccessDeviceAuthBindingStore.TokenVersion?) async
    {
        guard self.isCurrentGatewayRoute(generation: routeGeneration, stableID: stableID) else { return }
        _ = GatewayAccessDeviceAuthBindingStore.shared.bindCurrentTokenAfterHandshake(
            principal: principal,
            gatewayID: gatewayID,
            role: "operator",
            profile: profile,
            previousVersion: previousTokenVersion)
        await self.handleOperatorGatewayConnected(url: url, stableID: stableID, routeGeneration: routeGeneration)
    }

    private func handleOperatorGatewayRouteInvalidated(routeGeneration: UInt64, stableID: String) {
        guard self.isCurrentGatewayRoute(generation: routeGeneration, stableID: stableID) else { return }
        self.invalidateOperatorTalkRoute()
    }

    func invalidateOperatorTalkRoute() {
        self.operatorTalkConnectionGeneration &+= 1
        self.operatorTalkHydrationGeneration = nil
        // A socket replacement invalidates Talk, not gateway identity hydration. The
        // replacement connection must await the same restore before admitting capture.
        self.apply(.dropped, to: .operator, route: nil)
        self.talkMode.updateGatewayConnected(false)
        self.invalidateNodePushToTalkRoute()
    }

    private func handleNodeGatewayRouteInvalidated(routeGeneration: UInt64, stableID: String) {
        guard self.isCurrentGatewayRoute(generation: routeGeneration, stableID: stableID) else { return }
        self.stopNodePublishers()
        self.invalidateNodePushToTalkRoute()
    }

    private func stopNodePublishers() {
        self.nodeApprovalTask?.cancel()
        self.nodeApprovalTask = nil
        self.nodeHostStatsTask?.cancel()
        self.nodeHostStatsTask = nil
    }

    private func startNodePublishers(
        shouldContinue: @escaping @MainActor @Sendable () -> Bool) async
    {
        self.stopNodePublishers()
        guard let route = await self.nodeGateway.currentRoute(), shouldContinue(), self.gatewayConnected else { return }
        let gateway = self.nodeGateway
        let approval = await gateway.makeServerEventSubscription(bufferingNewest: 1) { event in
            event.event == "node.pair.resolved" &&
                event.payload?.dictionaryValue?["decision"]?.stringValue == "approved"
        }
        guard shouldContinue(), await gateway.currentRoute() == route, shouldContinue() else {
            approval.cancel()
            return
        }
        self.nodeApprovalTask = Task { [weak self] in
            defer { approval.cancel() }
            for await _ in approval.events {
                guard let self, !Task.isCancelled, await gateway.currentRoute() == route,
                      !Task.isCancelled, shouldContinue() else { return }
                _ = await Self.publishNodeStats(gateway: gateway, route: route)
                guard !Task.isCancelled, await gateway.currentRoute() == route, shouldContinue() else { return }
                await self.resumePendingForegroundNodeActionsIfNeeded(
                    trigger: "node_approved",
                    shouldContinue: { !Task.isCancelled && shouldContinue() })
            }
        }
        self.nodeHostStatsTask = Task {
            var failureLogged = false
            let logger = Logger(subsystem: "ai.openclawfoundation.app", category: "NodeHostStats")
            // App route generations survive socket reconnects; the captured route fences both.
            while !Task.isCancelled, shouldContinue(), await gateway.currentRoute() == route {
                guard !Task.isCancelled, shouldContinue() else { return }
                let sent = await Self.publishNodeStats(gateway: gateway, route: route)
                guard !Task.isCancelled, shouldContinue() else { return }
                if !sent, !failureLogged {
                    logger.debug("Node host stats publish failed")
                    failureLogged = true
                }
                do {
                    try await Task.sleep(for: .seconds(NodeHostStatsReporter.intervalSeconds))
                } catch {
                    return
                }
            }
        }
    }

    private static func publishNodeStats(gateway: GatewayNodeSession, route: GatewayNodeSessionRoute) async -> Bool {
        guard let payload = try? self.encodePayload(NodeHostStatsReporter.makePayload()) else { return false }
        return await gateway.sendEvent(
            event: NodeHostStatsReporter.eventName,
            payloadJSON: payload,
            ifCurrentRoute: route)
    }

    func invalidateNodePushToTalkRoute() {
        self.talkPttCommandEpoch &+= 1
        self.voiceWake.discardCaptureForRouteChange()
        _ = self.talkMode.cancelPushToTalk(expectedTranscriptionOnly: false)
    }

    private func startNodeGatewayLoop(
        config: GatewayConnectConfig,
        sessionBox: WebSocketSessionBox?)
    {
        let stableID = config.effectiveStableID
        let routeGeneration = self.gatewayRouteGeneration
        guard self.isCurrentGatewayRoute(generation: routeGeneration, stableID: stableID) else { return }
        self.nodeGatewayTask = Task { [weak self] in
            guard let self else { return }
            var pairingRetry = GatewayPairingRetry()
            var attempt = 0
            var options = config.nodeOptions
            while !Task.isCancelled,
                  self.isCurrentGatewayRoute(generation: routeGeneration, stableID: stableID)
            {
                if let wait = self.gatewayReconnectWait(owner: .node, pairingRetry: &pairingRetry) {
                    await self.waitForGatewayReconnectRecheck(owner: .node, wait: wait)
                    continue
                }
                if !self.isLocalGatewayFixtureEnabled {
                    self.apply(.attemptStarted, to: .node, route: (routeGeneration, stableID))
                }
                let epochMs = Int(Date().timeIntervalSince1970 * 1000)
                let reconnectAuth = self.currentGatewayReconnectAuth(fallback: config)
                let deviceAuthGatewayID = options.deviceAuthGatewayID ?? stableID
                let nodeAuthState = Self.nodeDeviceAuthState(
                    gatewayID: deviceAuthGatewayID,
                    principal: config.ingressAuthorization?.principal,
                    profile: options.deviceIdentityProfile,
                    fallbackAllowed: options.allowStoredDeviceAuth)
                var candidateOptions = options
                candidateOptions.allowStoredDeviceAuth = nodeAuthState.allowStoredDeviceAuth
                let connectedOptions = candidateOptions
                GatewayDiagnostics.log("connect attempt epochMs=\(epochMs) url=\(config.url.absoluteString)")
                do {
                    try await self.nodeGateway.connect(
                        url: config.url,
                        credentials: reconnectAuth,
                        connectOptions: connectedOptions,
                        sessionBox: sessionBox,
                        extraHeadersProvider: {
                            if let ingressAuthorization = config.ingressAuthorization {
                                return try await ingressAuthorization.headers(config.url)
                            }
                            return GatewaySettingsStore.loadGatewayCustomHeaders(gatewayStableID: stableID)
                        },
                        onConnected: { [weak self] in
                            await self?.handleNodeGatewayConnected(
                                url: config.url,
                                stableID: stableID,
                                routeGeneration: routeGeneration,
                                nodeOptions: connectedOptions,
                                auth: reconnectAuth)
                        },
                        onDisconnected: { [weak self] reason in
                            guard let self else { return }
                            await MainActor.run {
                                // GatewayChannel reconnects a dropped socket itself: the node reads as reconnecting.
                                _ = self.apply(.dropped, to: .node, route: (routeGeneration, stableID))
                            }
                            GatewayDiagnostics.log("gateway disconnected reason: \(reason)")
                        },
                        onInvoke: { [weak self] req in
                            guard let self else {
                                return BridgeInvokeResponse(
                                    id: req.id,
                                    ok: false,
                                    error: OpenClawNodeError(
                                        code: .unavailable,
                                        message: "UNAVAILABLE: node not ready"))
                            }
                            return await self.handleInvoke(req, gatewayStableID: stableID)
                        },
                        onRouteInvalidated: { [weak self] in
                            await MainActor.run {
                                self?.handleNodeGatewayRouteInvalidated(
                                    routeGeneration: routeGeneration,
                                    stableID: stableID)
                            }
                        })
                    guard let reconnectOptions = await self.gatewayOptionsAfterSuccessfulConnection(
                        connectedOptions,
                        stableID: stableID,
                        routeGeneration: routeGeneration,
                        auth: reconnectAuth,
                        previousTokenVersion: nodeAuthState.tokenVersion)
                    else { break }
                    options = reconnectOptions
                    attempt = 0
                    await self.sleepBeforeGatewayRetry(.node, seconds: 1)
                } catch {
                    guard !Task.isCancelled,
                          self.isCurrentGatewayRoute(generation: routeGeneration, stableID: stableID)
                    else { break }
                    attempt += 1
                    let problem = self.recordNodeGatewayConnectionError(error, route: (routeGeneration, stableID))
                    GatewayDiagnostics.log("gateway connect error: \(error.localizedDescription)")
                    if !self.isLocalGatewayFixtureEnabled, problem.pauseReconnect || problem.needsPairingApproval {
                        continue
                    }
                    let sleepSeconds = min(8.0, 0.5 * pow(1.7, Double(attempt)))
                    await self.sleepBeforeGatewayRetry(.node, seconds: sleepSeconds)
                }
            }
            self.resetNodeGatewayLoopStatusIfCurrent(routeGeneration: routeGeneration, stableID: stableID)
        }
    }

    private func recordNodeGatewayConnectionError(
        _ error: Error,
        route: (generation: UInt64, stableID: String)?) -> GatewayConnectionProblem
    {
        let problem = self.mapNodeGatewayConnectionError(error)
        if let previous = self.operatorGatewayProblem,
           GatewayConnectionProblemMapper.shouldPreserve(previousProblem: previous, over: problem)
        {
            if self.apply(.failed(nil), to: .node, route: route) { self.lastGatewayProblem = previous }
            return previous
        }
        self.applyGatewayConnectionProblem(problem, route: route)
        return problem
    }

    /// Every node connect error yields a problem; one the mapper does not know retries without pausing.
    func mapNodeGatewayConnectionError(_ error: Error) -> GatewayConnectionProblem {
        let problem = GatewayConnectionProblemMapper.map(
            error: error,
            preserving: self.nodeGatewayProblem)
            ?? GatewayConnectionProblem.unmapped(error)
        let url = self.activeGatewayConnectConfig?.url
        return GatewayConnectionIssue.addingEndpointGuidance(
            to: problem,
            host: url?.host,
            port: url.map { $0.port ?? ($0.scheme == "wss" ? 443 : 80) })
    }

    private func resetNodeGatewayLoopStatusIfCurrent(routeGeneration: UInt64, stableID: String) {
        let route = (generation: routeGeneration, stableID: stableID)
        guard self.apply(.stopped, to: .node, route: route) else { return }
        self.apply(.stopped, to: .operator, route: route)
        self.talkMode.updateGatewayConnected(false)
        // A pause keeps its problem and target through loop exit until the user resumes or reconnects.
        guard !self.connection.isPaused else { return }
        self.lastGatewayProblem = nil
        LiveActivityManager.shared.endActivity(reason: "gateway_loop_stopped")
        self.connectedGatewayID = nil
        // Retain the last verified routing contract for offline capture; reconnect compares it
        // with the live gateway before replay.
        self.synchronizeTalkSessionKey()
    }

    private func shouldRequestOperatorApprovalScope(
        gatewayID: String,
        token: String?,
        password: String?,
        forceTalkPermissionUpgradeRequest: Bool = false,
        ingressPrincipal: CloudflareAccessPrincipal? = nil,
        deviceIdentityProfile: GatewayDeviceIdentityProfile = .primary) -> Bool
    {
        let bindingStore = GatewayAccessDeviceAuthBindingStore.shared
        let storedOperatorAuth = bindingStore.storedDeviceAuth(
            role: "operator",
            gatewayID: gatewayID,
            profile: deviceIdentityProfile)
        let storedOperatorScopes = bindingStore.authorizedScopes(
            entry: storedOperatorAuth,
            principal: ingressPrincipal,
            gatewayID: gatewayID,
            role: "operator",
            profile: deviceIdentityProfile)
        return Self.shouldRequestOperatorApprovalScope(
            token: token,
            password: password,
            storedOperatorScopes: storedOperatorScopes,
            forceTalkPermissionUpgradeRequest: forceTalkPermissionUpgradeRequest)
    }

    nonisolated static func shouldRequestOperatorApprovalScope(
        token: String?,
        password: String?,
        storedOperatorScopes: [String],
        forceTalkPermissionUpgradeRequest: Bool = false) -> Bool
    {
        if forceTalkPermissionUpgradeRequest {
            return storedOperatorScopes.contains("operator.approvals")
        }
        return self.hasSharedGatewayCredential(token: token, password: password) ||
            storedOperatorScopes.contains("operator.approvals")
    }

    private func shouldRequestOperatorAdminScope(
        gatewayID: String,
        token: String?,
        password: String?,
        forceTalkPermissionUpgradeRequest: Bool = false,
        ingressPrincipal: CloudflareAccessPrincipal? = nil,
        deviceIdentityProfile: GatewayDeviceIdentityProfile = .primary) -> Bool
    {
        let bindingStore = GatewayAccessDeviceAuthBindingStore.shared
        let storedOperatorAuth = bindingStore.storedDeviceAuth(
            role: "operator",
            gatewayID: gatewayID,
            profile: deviceIdentityProfile)
        let storedOperatorScopes = bindingStore.authorizedScopes(
            entry: storedOperatorAuth,
            principal: ingressPrincipal,
            gatewayID: gatewayID,
            role: "operator",
            profile: deviceIdentityProfile)
        return Self.shouldRequestOperatorAdminScope(
            token: token,
            password: password,
            storedOperatorScopes: storedOperatorScopes,
            forceTalkPermissionUpgradeRequest: forceTalkPermissionUpgradeRequest)
    }

    nonisolated static func shouldRequestOperatorAdminScope(
        token: String?,
        password: String?,
        storedOperatorScopes: [String],
        forceTalkPermissionUpgradeRequest: Bool = false) -> Bool
    {
        if forceTalkPermissionUpgradeRequest {
            return false
        }
        return self.hasSharedGatewayCredential(token: token, password: password) ||
            storedOperatorScopes.contains("operator.admin")
    }

    private func makeOperatorConnectOptions(
        clientId: String,
        displayName: String?,
        deviceAuthGatewayID: String? = nil,
        includeAdminScope: Bool = false,
        includeApprovalScope: Bool,
        forceExplicitScopes: Bool = false,
        allowStoredDeviceAuth: Bool = true) -> GatewayConnectOptions
    {
        var scopes = ["operator.read", "operator.write", "operator.talk.secrets"]
        if includeAdminScope {
            scopes.append("operator.admin")
        }
        // Older paired tokens request a scope upgrade before interactive prompts can arrive.
        if includeApprovalScope {
            scopes.append("operator.approvals")
            scopes.append("operator.questions")
        }
        return GatewayConnectOptions(
            role: "operator",
            scopes: scopes,
            scopesAreExplicit: forceExplicitScopes,
            caps: [
                OpenClawGatewayClientCapability.chatVideoUpload,
                "ui-desktop-commands",
                OpenClawGatewayClientCapability.agentKind,
                OpenClawGatewayClientCapability.approvals,
                OpenClawGatewayClientCapability.inlineWidgets,
                OpenClawGatewayClientCapability.modelSelectionPolicy,
                OpenClawGatewayClientCapability.sessionEditorAttachmentWarnings,
                GatewayServerCapability.sessionScopedStreamDeltas.rawValue,
                OpenClawGatewayClientCapability.ultrafast,
            ],
            commands: [],
            permissions: [:],
            clientId: clientId,
            clientMode: "ui",
            clientDisplayName: displayName,
            includeDeviceIdentity: true,
            allowStoredDeviceAuth: allowStoredDeviceAuth,
            deviceAuthGatewayID: deviceAuthGatewayID)
    }

    /// An offline draft may use a verified route, never an agent already known
    /// to be unavailable. A connected socket must still load its own roster.
    private func clearLiveRoster(keepingRoute: Bool) {
        if !keepingRoute {
            self.reconnectRoster = nil
        } else if let agents = self.selectableGatewayAgents {
            self.reconnectRoster = agents
        }
        self.gatewayAgentRoster = nil
    }

    /// Runs after every `connection` write; only an operator authority change has effects.
    private func operatorConnectionDidChange(from previous: GatewaySessionInfo?) {
        let current = self.connection.operator.connectedInfo
        guard previous != current else { return }
        self.operatorAuthorityGeneration &+= 1
        self.pendingDesktopCommand = nil
        let changedProfile = if let currentProfile = current?.profileID, let profile = self.sidebarProfileID {
            profile != currentProfile
        } else {
            false
        }
        self.clearLiveRoster(keepingRoute: !changedProfile)
        self.admittedRosterBinding = current == nil ? nil : self.sidebarCredentialBinding
        self.rosterRequiresReconnection = false
        self.gatewayAgentRosterLoadFailed = false
        self.isRetryingGatewayAgentRoster = false
        if let current {
            self.pendingForegroundRecovery = nil
            if self.savedDrafts?.profile != current.profileID { self.savedDrafts = nil }
            let previousProfile = self.sidebarProfileID
            if let previousProfile, previousProfile != current.profileID {
                self.chatPresentation.viewModel?.resetSessionPullRequests(resubscribe: true)
            }
            self.sidebarProfileID = current.profileID
            if changedProfile, let gatewayID = self.chatTranscriptCacheGatewayID {
                self.retireSelectableAgentRoster(gatewayID: gatewayID)
            }
            if self.cachedSidebarOwner?.profileID != current.profileID { self.cachedSidebarOwner = nil }
            self.restoreSelectableAgentRoster(previousProfile: previousProfile)
            if self.sidebarOwner == nil || self.personalPinsOwner != self.sidebarOwner {
                self.personalSidebarPins = IOSSidebarPins()
            }
        }
        let connected = current != nil
        guard connected != (previous != nil) else { return }
        guard connected else {
            self.chatPresentation.viewModel?.suspendDesktopHandoffs()
            self.isDesktopObserveAvailable = false
            Task { [weak self] in
                await self?.syncWatchAppSnapshot(reason: "operator_offline")
            }
            return
        }
        Task { [weak self] in
            guard let self else { return }
            await self.flushPendingExecApprovalResolvedPushes()
            if await self.reconcileWatchExecApprovalCache(reason: "operator_reconnected") {
                await self.flushPendingWatchExecApprovalResolutions()
            }
            await self.flushQueuedWatchMessagesIfAvailable(resetRetryBudget: true)
            await self.syncWatchAppSnapshot(reason: "operator_online")
        }
    }

    private func refreshDesktopObserveAvailability(stableID: String, routeGeneration: UInt64) async {
        // Advertised methods belong to one admitted operator route. Never let a
        // reconnect publish support learned from the socket it replaced.
        guard self.isCurrentGatewayRoute(generation: routeGeneration, stableID: stableID),
              let route = await self.operatorGateway.currentRoute(ifGatewayID: stableID)
        else {
            self.isDesktopObserveAvailable = false
            return
        }
        let supported = await self.operatorGateway.supportsServerMethod(
            "desktop.observe",
            ifCurrentRoute: route) == true
        guard self.isCurrentGatewayRoute(generation: routeGeneration, stableID: stableID),
              await self.operatorGateway.currentRoute(ifGatewayID: stableID) == route
        else { return }
        self.isDesktopObserveAvailable = supported
    }

    private func refreshControlUiBasePath(stableID: String, routeGeneration: UInt64) async {
        guard self.isCurrentGatewayRoute(generation: routeGeneration, stableID: stableID),
              let route = await self.operatorGateway.currentRoute(ifGatewayID: stableID)
        else { return }
        let basePath = await self.operatorGateway.currentControlUiBasePath(ifCurrentRoute: route)
        guard self.isCurrentGatewayRoute(generation: routeGeneration, stableID: stableID),
              await self.operatorGateway.currentRoute(ifGatewayID: stableID) == route
        else { return }
        self.activeGatewayConnectConfig?.controlUiBasePath = basePath
    }
}

extension NodeAppModel {
    /// Both local transports must retire the same real gateway owners before a
    /// fixture publishes connected state; stale loops must never outlive the switch.
    private func prepareLocalGatewayFixture(screenshot: Bool) {
        self.invalidateGatewayConnectAttempts()
        self.isAppleReviewDemoModeEnabled = !screenshot
        self.isScreenshotFixtureModeEnabled = screenshot
        self.reconnectDisposition = .suspended
        self.lastGatewayProblem = nil
        self.nodeGatewayTask?.cancel()
        self.nodeGatewayTask = nil
        self.operatorGatewayTask?.cancel()
        self.operatorGatewayTask = nil
        self.operatorEventTask?.cancel()
        self.operatorEventTask = nil
        LiveActivityManager.shared.endActivity(
            reason: screenshot ? "screenshot_fixture" : "apple_review_demo")

        Task {
            await self.operatorGateway.disconnect()
            await self.nodeGateway.disconnect()
        }

        self.setGatewayConnectionProgress(nil)
    }

    private func configureLocalGatewayFixtureSession(_ fixture: LocalChatFixture) {
        self.mainSessionBaseKey = "main"
        self.gatewaySessionScope = "per-sender"
        self.chatSessionRoutingGatewayKey = nil
        self.gatewayAccentColorHex = nil
        self.selectedAgentId = nil
        self.gatewayDefaultAgentId = fixture.defaultAgentID
        self.gatewayAgents = fixture.agents
        self.focusedChatSessionKey = nil
        self.synchronizeTalkSessionKey()
    }

    func enterAppleReviewDemoMode() {
        self.prepareLocalGatewayFixture(screenshot: false)
        self.connection = GatewayConnection(node: .connected(GatewaySessionInfo(
            serverName: AppleReviewDemoMode.gatewayName,
            remoteAddress: AppleReviewDemoMode.gatewayAddress)))
        self.connectedGatewayID = AppleReviewDemoMode.gatewayID
        self.activeGatewayConnectConfig = nil
        UserDefaults.standard.set(false, forKey: "talk.background.enabled")
        self.talkMode.updateGatewayConnected(false)
        self.talkMode.setEnabled(false)
        self.talkMode.statusText = "Demo mode only"
        self.configureLocalGatewayFixtureSession(.appleReviewDemo)
    }

    func enterScreenshotFixtureMode() {
        self.prepareLocalGatewayFixture(screenshot: true)
        self.connection = GatewayConnection(
            node: .connected(GatewaySessionInfo(
                serverName: ScreenshotFixtureMode.gatewayName,
                remoteAddress: ScreenshotFixtureMode.gatewayAddress)),
            operator: .connected(GatewaySessionInfo(hasAdminScope: true)))
        self.connectedGatewayID = ScreenshotFixtureMode.gatewayID
        self.activeGatewayConnectConfig = nil
        self.configureLocalGatewayFixtureSession(.appScreenshots)
        self.talkMode.enterScreenshotFixtureMode()
    }
}

extension NodeAppModel {
    private struct PendingForegroundNodeAction: Decodable {
        var id: String
        var command: String
        var paramsJSON: String?
        var enqueuedAtMs: Int?
    }

    private struct PendingForegroundNodeActionsResponse: Decodable {
        var nodeId: String?
        var actions: [PendingForegroundNodeAction]
    }

    private func refreshShareRouteFromGateway(shouldApply: () -> Bool = { true }) async {
        struct SessionRow: Decodable {
            var key: String
            var updatedAt: Double?
            var lastChannel: String?
            var lastTo: String?
        }
        struct SessionsListResult: Decodable {
            var sessions: [SessionRow]
        }

        do {
            guard let sourceGatewayID = self.chatTranscriptCacheGatewayID,
                  let sourceRoute = await operatorGateway.currentRoute(ifGatewayID: sourceGatewayID)
            else { return }
            let sourceAgentID = self.chatDeliveryAgentId
            let sourceMainSessionKey = self.mainSessionKey
            let request = OpenClawChatGatewayRequests.sessionsList(
                limit: 80,
                search: nil,
                archived: false,
                agentID: sourceAgentID,
                timeoutMs: 10000)
            let response = try await operatorGateway.request(request, ifCurrentRoute: sourceRoute)
            let decoded = try JSONDecoder().decode(SessionsListResult.self, from: response)
            let sorted = decoded.sessions.sorted { ($0.updatedAt ?? 0) > ($1.updatedAt ?? 0) }
            let selected = sorted.first { row in
                row.key == sourceMainSessionKey &&
                    Self.trimmedOrNil(row.lastChannel) != nil && Self.trimmedOrNil(row.lastTo) != nil
            }
            let channel = Self.trimmedOrNil(selected?.lastChannel)
            let to = Self.trimmedOrNil(selected?.lastTo)

            guard shouldApply(),
                  GatewayStableIdentifier.matches(self.chatTranscriptCacheGatewayID, sourceGatewayID),
                  self.chatDeliveryAgentId == sourceAgentID,
                  self.mainSessionKey == sourceMainSessionKey
            else { return }
            self.shareDeliveryChannel = channel
            self.shareDeliveryTo = to
            self.updateShareRelayRouteIfConfigured()
        } catch {
            // Best-effort only.
        }
    }

    /// The sidebar roster changed: publish the share sheet's destinations once it settles, so a burst
    /// of roster updates (a reply streaming in, a reload) costs one small write.
    func scheduleShareDestinationsPublish(_ rows: [OpenClawChatSessionEntry]? = nil) {
        if let rows { self.shareDestinationRows = rows }
        self.shareDestinationsPublishTask?.cancel()
        self.shareDestinationsPublishTask = Task { [weak self] in
            try? await Task.sleep(for: .milliseconds(750))
            guard !Task.isCancelled else { return }
            self?.publishShareDestinations()
        }
    }

    /// The share sheet cannot list sessions itself; it offers what the app's roster shows for this agent.
    func publishShareDestinations() {
        guard let relay = ShareGatewayRelaySettings.loadConfig(),
              let gatewayID = self.chatTranscriptCacheGatewayID,
              GatewayStableIdentifier.matches(relay.gatewayStableID, gatewayID)
        else { return }
        let agentID = Self.trimmedOrNil(self.chatDeliveryAgentId)
        let mainSessionKey = self.mainSessionKey
        let look = agentID.map { self.shareAgentLook(for: $0) }
        let destinations = ShareRecentDestinations(
            gatewayStableID: relay.gatewayStableID,
            homeSessionKey: mainSessionKey,
            agentID: agentID,
            agentName: agentID.map { self.chatAgentDisplayName(for: $0) },
            agentAvatar: look?.avatar,
            agentBadge: look?.badge,
            sessions: Self.shareRecentSessions(
                from: self.shareDestinationRows,
                mainSessionKey: mainSessionKey,
                agentID: agentID))
        // Ordering by activity reshuffles timestamps on every reply; only a change the sheet shows is written.
        guard !Self.shareDestinationsLookAlike(destinations, self.lastPublishedShareDestinations) else { return }
        self.lastPublishedShareDestinations = destinations
        ShareGatewayRelaySettings.saveRecentDestinations(destinations, store: self.shareDestinationStore)
    }

    static func shareDestinationsLookAlike(_ lhs: ShareRecentDestinations?, _ rhs: ShareRecentDestinations?) -> Bool {
        guard let lhs, let rhs else { return lhs == nil && rhs == nil }
        return lhs.gatewayStableID == rhs.gatewayStableID && lhs.homeSessionKey == rhs.homeSessionKey &&
            lhs.agentID == rhs.agentID && lhs.agentName == rhs.agentName && lhs.agentAvatar == rhs.agentAvatar &&
            lhs.agentBadge == rhs.agentBadge &&
            lhs.sessions.map(\.sessionKey) == rhs.sessions.map(\.sessionKey) &&
            lhs.sessions.map(\.title) == rhs.sessions.map(\.title)
    }

    /// The share sheet draws the agent as the app does: its avatar image, or the emoji or initials
    /// once the app knows there is no image. Before that, neither, and the sheet shows the app.
    private func shareAgentLook(for agentID: String) -> (avatar: Data?, badge: String?) {
        if let image = self.agentAvatarImage(for: agentID) {
            return (Self.shareAvatarData(image), nil)
        }
        guard self.knowsAgentAvatar(for: agentID) else { return (nil, nil) }
        let agent = self.displayAgents.first { $0.id == agentID }
        let badge = AgentIdentityPresentation.badge(
            avatarText: agent?.identity?["emoji"]?.value as? String,
            displayName: self.chatAgentDisplayName(for: agentID))
        return (nil, badge)
    }

    /// Avatars resolve after the roster; publish again so the sheet's title picks them up.
    func refreshShareRecentAgentLook() {
        self.scheduleShareDestinationsPublish()
    }

    /// Clearing the local chat cache also clears what the share sheet can read from it.
    func clearShareDestinations() async {
        self.shareDestinationsPublishTask?.cancel()
        self.lastPublishedShareDestinations = nil
        ShareGatewayRelaySettings.saveRecentDestinations(nil, store: self.shareDestinationStore)
        await self.shareDestinationStore?.waitForPendingWrites()
    }

    static func shareRecentSessions(
        from entries: [OpenClawChatSessionEntry],
        mainSessionKey: String,
        agentID: String?,
        limit: Int = 5) -> [ShareRecentSession]
    {
        // The list names the main chat "agent:<id>:main" while the relay may hold the bare "main".
        var homeKeys: Set<String> = [mainSessionKey]
        if let agentID { homeKeys.insert("agent:\(agentID):\(mainSessionKey)") }
        // Only the agent's top-level conversations: child sessions (with a parent or a spawner),
        // subagents and scheduled (cron) sessions are not share destinations.
        let candidates = entries
            .filter { !$0.isArchived }
            .filter { entry in
                // The roster belongs to one agent; a row naming another agent is not reachable from its main chat.
                guard let agentID, let rowAgent = OpenClawChatSessionKey.agentID(from: entry.key) else { return true }
                return rowAgent.lowercased() == agentID.lowercased()
            }
            .filter { $0.parentSessionKey?.trimmedNonEmpty == nil && $0.spawnedBy?.trimmedNonEmpty == nil }
            .filter { !$0.key.contains(":subagent:") && !$0.key.contains(":cron:") }
            .sorted { ($0.updatedAt ?? 0) > ($1.updatedAt ?? 0) }
        let sessions = candidates.compactMap { entry -> ShareRecentSession? in
            // Untitled sessions would all read the same; only the main chat keeps its fallback name.
            let isHome = homeKeys.contains(entry.key)
            let title = isHome
                ? SessionPresentation.title(entry)
                : SessionPresentation.title(entry, includesRoutingFallback: false)
            guard let title else { return nil }
            return ShareRecentSession(
                sessionKey: isHome ? mainSessionKey : entry.key,
                title: title,
                updatedAtMs: entry.updatedAt)
        }
        return Array(sessions.prefix(limit))
    }

    private static func shareAvatarData(_ image: UIImage) -> Data? {
        let side: CGFloat = 96
        let format = UIGraphicsImageRendererFormat.default()
        format.scale = 1
        let scale = max(side / max(image.size.width, 1), side / max(image.size.height, 1))
        let drawn = CGSize(width: image.size.width * scale, height: image.size.height * scale)
        return UIGraphicsImageRenderer(size: CGSize(width: side, height: side), format: format).pngData { _ in
            image.draw(in: CGRect(
                x: (side - drawn.width) / 2,
                y: (side - drawn.height) / 2,
                width: drawn.width,
                height: drawn.height))
        }
    }

    /// Start with the default agent's Home; global sessions have no unique agent destination.
    private var defaultShareContact: ShareAgentContact? {
        guard self.gatewaySessionScope == "per-sender", let id = self.gatewayDefaultAgentId,
              self.gatewayAgents.contains(where: { $0.id == id && $0.isSelectableAgent }) else { return nil }
        return ShareAgentContact(
            sessionKey: SessionKey.makeAgentSessionKey(agentId: id, baseKey: self.mainSessionBaseKey),
            name: self.chatAgentDisplayName(for: id),
            avatar: self.agentAvatarImage(for: id)?.pngData())
    }

    func updateShareRelayRouteIfConfigured() {
        guard let relay = ShareGatewayRelaySettings.loadConfig(),
              GatewayStableIdentifier.matches(relay.gatewayStableID, self.chatTranscriptCacheGatewayID)
        else { return }
        ShareGatewayRelaySettings.saveConfig(ShareGatewayRelayConfig(
            gatewayURLString: relay.gatewayURLString,
            gatewayStableID: relay.gatewayStableID,
            token: relay.token,
            password: relay.password,
            sessionKey: self.mainSessionKey,
            contact: self.defaultShareContact,
            deliveryChannel: self.shareDeliveryChannel,
            deliveryTo: self.shareDeliveryTo,
            requiresForegroundSignIn: relay.requiresForegroundSignIn,
            tlsFingerprintSHA256: relay.tlsFingerprintSHA256,
            customHeaders: relay.customHeaders,
            basicProxyLogin: relay.basicProxyLogin))
    }

    func recordShareEvent(_ text: String) {
        ShareGatewayRelaySettings.saveLastEvent(text)
    }

    func onNodeGatewayConnected(
        shouldContinue: @MainActor @Sendable () -> Bool = { true }) async
    {
        guard shouldContinue() else { return }
        if AgentFinishedNotification.enabled || self.apnsRegistrationReceipt?.agentFinished == nil {
            self.apnsLastRegisteredTokenHex = nil
        }
        await self.registerAPNsTokenIfNeeded(shouldContinue: shouldContinue)
        guard shouldContinue() else { return }
        await self.syncWatchAppSnapshot(
            reason: "node_connected",
            includeChat: true,
            shouldContinue: shouldContinue)
        guard shouldContinue() else { return }
        await self.syncWatchExecApprovalSnapshot(
            reason: "node_connected",
            shouldContinue: shouldContinue)
        guard shouldContinue() else { return }
        await self.resumePendingForegroundNodeActionsIfNeeded(
            trigger: "node_connected",
            shouldContinue: shouldContinue)
    }

    private func resumePendingForegroundNodeActionsIfNeeded(
        trigger: String,
        shouldContinue: @MainActor @Sendable () -> Bool = { true }) async
    {
        guard shouldContinue() else { return }
        guard !self.isBackgrounded else { return }
        guard self.gatewayConnected else { return }
        guard !self.pendingForegroundActionDrainInFlight else {
            self.pendingForegroundActionDrainRequested = true
            return
        }

        self.pendingForegroundActionDrainInFlight = true
        defer {
            self.pendingForegroundActionDrainInFlight = false
            if self.pendingForegroundActionDrainRequested {
                self.pendingForegroundActionDrainRequested = false
                // Serialize non-idempotent action execution, then retry against whichever
                // exact route is current after the suspended drain has unwound.
                Task { @MainActor [weak self] in
                    await self?.resumePendingForegroundNodeActionsIfNeeded(trigger: "coalesced")
                }
            }
        }

        let routeGeneration = self.gatewayRouteGeneration
        guard let gatewayStableID = self.connectedGatewayID,
              let nodeRoute = await self.nodeGateway.currentRoute(),
              shouldContinue(),
              self.isCurrentGatewayRoute(generation: routeGeneration, stableID: gatewayStableID)
        else { return }

        do {
            let routeContext = GatewaySessionRouteContext(
                session: self.nodeGateway,
                route: nodeRoute,
                gatewayStableID: gatewayStableID,
                routeGeneration: routeGeneration)
            let payload = try await nodeGateway.request(
                method: "node.pending.pull",
                paramsJSON: "{}",
                timeoutSeconds: 6,
                ifCurrentRoute: nodeRoute)
            let decoded = try JSONDecoder().decode(
                PendingForegroundNodeActionsResponse.self,
                from: payload)
            guard await self.isCurrentGatewaySessionRoute(
                routeContext,
                shouldContinue: shouldContinue)
            else { return }
            self.retainCompletedPendingForegroundActionIDs(
                presentIn: decoded.actions,
                gatewayStableID: gatewayStableID)
            guard !decoded.actions.isEmpty else { return }
            self.pendingActionLogger
                .info("pending actions trigger=\(trigger, privacy: .public)")
            self.pendingActionLogger.info("pending actions count=\(decoded.actions.count, privacy: .public)")
            await self.applyPendingForegroundNodeActions(
                decoded.actions,
                trigger: trigger,
                routeContext: routeContext,
                shouldContinue: shouldContinue)
        } catch {
            // Best-effort only.
        }
    }

    private func applyPendingForegroundNodeActions(
        _ actions: [PendingForegroundNodeAction],
        trigger: String,
        routeContext: GatewaySessionRouteContext,
        shouldContinue: @MainActor @Sendable () -> Bool) async
    {
        let gatewayStableID = routeContext.gatewayStableID
        for action in actions {
            guard shouldContinue() else { return }
            guard await self.isCurrentGatewaySessionRoute(
                routeContext,
                shouldContinue: shouldContinue)
            else { return }
            guard !self.isBackgrounded else {
                self.pendingActionLogger.info(
                    "Pending action replay paused trigger=\(trigger, privacy: .public): app backgrounded")
                return
            }
            let req = BridgeInvokeRequest(
                id: action.id,
                command: action.command,
                paramsJSON: action.paramsJSON)
            let alreadyCompleted = self.completedPendingForegroundActionIDsByGateway[gatewayStableID]?
                .contains(action.id) == true
            if !alreadyCompleted {
                let result = await handleInvoke(
                    req,
                    gatewayStableID: gatewayStableID)
                self.pendingActionLogger
                    .info("pending replay trigger=\(trigger, privacy: .public) id=\(action.id, privacy: .public)")
                self.pendingActionLogger.info("pending replay ok=\(result.ok, privacy: .public)")
                self.pendingActionLogger.info("pending replay command=\(action.command, privacy: .public)")
                guard result.ok else { return }
                // The gateway queue is connection-independent. Remember successful local
                // execution until its source gateway accepts the ACK so reconnects cannot replay it.
                self.completedPendingForegroundActionIDsByGateway[gatewayStableID, default: []]
                    .insert(action.id)
                guard shouldContinue() else { return }
            }
            let acked = await ackPendingForegroundNodeAction(
                id: action.id,
                trigger: trigger,
                command: action.command,
                gatewayStableID: gatewayStableID)
            guard acked else { return }
            self.removeCompletedPendingForegroundActionID(
                action.id,
                gatewayStableID: gatewayStableID)
        }
    }

    private func retainCompletedPendingForegroundActionIDs(
        presentIn actions: [PendingForegroundNodeAction],
        gatewayStableID: String)
    {
        guard let completed = self.completedPendingForegroundActionIDsByGateway[gatewayStableID] else {
            return
        }
        let retained = completed.intersection(actions.map(\.id))
        if retained.isEmpty {
            self.completedPendingForegroundActionIDsByGateway.removeValue(forKey: gatewayStableID)
        } else {
            self.completedPendingForegroundActionIDsByGateway[gatewayStableID] = retained
        }
    }

    private func removeCompletedPendingForegroundActionID(
        _ id: String,
        gatewayStableID: String)
    {
        self.completedPendingForegroundActionIDsByGateway[gatewayStableID]?.remove(id)
        if self.completedPendingForegroundActionIDsByGateway[gatewayStableID]?.isEmpty == true {
            self.completedPendingForegroundActionIDsByGateway.removeValue(forKey: gatewayStableID)
        }
    }

    private func isCurrentGatewaySessionRoute(
        _ context: GatewaySessionRouteContext,
        shouldContinue: @MainActor @Sendable () -> Bool) async -> Bool
    {
        guard shouldContinue(),
              self.isCurrentGatewayRoute(
                  generation: context.routeGeneration,
                  stableID: context.gatewayStableID)
        else { return false }
        guard await context.session.currentRoute() == context.route else { return false }
        return shouldContinue() &&
            self.isCurrentGatewayRoute(
                generation: context.routeGeneration,
                stableID: context.gatewayStableID)
    }

    private func ackPendingForegroundNodeAction(
        id: String,
        trigger: String,
        command: String,
        gatewayStableID: String) async -> Bool
    {
        do {
            guard GatewayStableIdentifier.matches(
                self.activeGatewayConnectConfig?.effectiveStableID,
                gatewayStableID),
                let currentRoute = await self.nodeGateway.currentRoute(),
                GatewayStableIdentifier.matches(
                    self.activeGatewayConnectConfig?.effectiveStableID,
                    gatewayStableID)
            else { return false }
            let paramsJSON = try Self.encodePayload(NodePendingAckParams(ids: [id]))
            _ = try await self.nodeGateway.request(
                method: "node.pending.ack",
                paramsJSON: paramsJSON,
                timeoutSeconds: 6,
                ifCurrentRoute: currentRoute)
            return true
        } catch {
            self.pendingActionLogger
                .error("pending ack failed trigger=\(trigger, privacy: .public) id=\(id, privacy: .public)")
            self.pendingActionLogger.error("pending ack command=\(command, privacy: .public)")
            self.pendingActionLogger.error("pending ack error=\(String(describing: error), privacy: .public)")
            return false
        }
    }

    private func restorePersistedWatchExecApprovalBridgeState() {
        guard let data = UserDefaults.standard.data(forKey: Self.watchExecApprovalBridgeStateKey),
              let state = try? JSONDecoder().decode(PersistedWatchExecApprovalBridgeState.self, from: data)
        else {
            return
        }
        // Shipped caches before unified approvals have no owner kind. Preserve only
        // their exact ID + gateway owner until approval.get rebuilds canonical state.
        let typedApprovals = state.approvals.filter {
            guard let kind = ApprovalKind(rawValue: $0.kind ?? "") else { return false }
            return kind == .exec || kind == .plugin
        }
        self.watchExecApprovalPromptsByID = typedApprovals.reduce(into: [:]) { result, prompt in
            guard let approvalID = ExecApprovalIdentifier.key(prompt.id) else { return }
            result[approvalID] = prompt
        }
        let legacyReadbacks = state.approvals.compactMap { prompt -> PersistedExecApprovalReadback? in
            guard prompt.kind == nil else { return nil }
            return PersistedExecApprovalReadback(
                approvalId: prompt.id,
                gatewayStableID: prompt.gatewayStableID)
        }
        var restoredReadbacks = Set<ExecApprovalInboxKey>()
        self.pendingPersistedExecApprovalReadbacks = ((state.pendingApprovalReadbacks ?? []) + legacyReadbacks)
            .filter { readback in
                guard let key = Self.persistedExecApprovalReadbackKey(readback) else { return false }
                return restoredReadbacks.insert(key).inserted
            }
            .sorted(by: Self.persistedExecApprovalReadbackSortsBefore)
        var restoredUncertainties = Set<ExecApprovalInboxKey>()
        let persistedUncertainties = state.approvalUncertainties ?? []
        self.execApprovalUncertainties = persistedUncertainties.reduce(into: [:]) { result, uncertainty in
            guard !uncertainty.message.isEmpty,
                  let key = Self.persistedExecApprovalUncertaintyKey(uncertainty),
                  restoredUncertainties.insert(key).inserted
            else { return }
            result[key] = ExecApprovalUncertaintyState(
                token: UUID(),
                message: uncertainty.message)
        }
        for key in restoredUncertainties where !restoredReadbacks.contains(key) {
            self.pendingPersistedExecApprovalReadbacks.append(PersistedExecApprovalReadback(
                approvalId: key.approvalID.rawValue,
                gatewayStableID: key.gatewayID.rawValue))
        }
        self.pendingPersistedExecApprovalReadbacks.sort(
            by: Self.persistedExecApprovalReadbackSortsBefore)
        func restorePushes(_ pushes: [ApprovalNotificationPrompt]?) -> [ApprovalNotificationPrompt] {
            var seen = Set<ExecApprovalPushKey>()
            return (pushes ?? []).filter { push in
                guard push.gatewayDeviceId?.isEmpty != true,
                      let pushKey = Self.execApprovalPushKey(push)
                else { return false }
                return seen.insert(pushKey).inserted
            }.sorted(by: Self.execApprovalPushSortsBefore)
        }
        self.pendingWatchExecApprovalRecoveryPushes = restorePushes(state.pendingApprovalPushes)
        self.pendingExecApprovalResolvedPushes = restorePushes(state.pendingResolvedPushes)
        var restoredReplyIDs = Set<String>()
        self.pendingWatchExecApprovalResolutions = Array((state.pendingResolutions ?? []).filter { event in
            let replyID = event.replyId.trimmingCharacters(in: .whitespacesAndNewlines)
            let approvalID = ExecApprovalIdentifier.exact(event.approvalId)
            let gatewayID = GatewayStableIdentifier.exact(event.gatewayStableID)
            return !replyID.isEmpty &&
                approvalID != nil &&
                gatewayID != nil &&
                restoredReplyIDs.insert(replyID).inserted
        }.suffix(32))
        self.pruneExpiredWatchExecApprovalPrompts()
        // This persisted cache backs the phone inbox too. Restore every supported kind
        // here; Watch publication applies its exec-only filter at the delivery boundary.
        for prompt in self.watchExecApprovalPromptsByID.values {
            guard let inboxKey = Self.execApprovalInboxKey(prompt) else { continue }
            self.execApprovalInboxPromptsByKey[inboxKey] = prompt
        }
        self.persistWatchExecApprovalBridgeState()
    }

    private func currentExecApprovalGatewayStableID() -> String? {
        // Remembered presentation ownership is not a configured approval route.
        GatewayStableIdentifier.exact(self.activeGatewayConnectConfig?.effectiveStableID)
    }

    func refreshPendingApprovalInbox() async {
        await self.refreshPendingApprovalInbox(expectedOperatorRoute: nil, shouldContinue: { true })
    }

    private func schedulePendingApprovalInboxRefresh(
        expectedOperatorRoute: GatewayNodeSessionRoute?,
        shouldContinue: @escaping @MainActor @Sendable () -> Bool)
    {
        self.approvalInboxEventRefreshTask?.cancel()
        self.approvalInboxEventRefreshTask = Task { [weak self] in
            await self?.refreshPendingApprovalInbox(
                expectedOperatorRoute: expectedOperatorRoute,
                shouldContinue: shouldContinue)
        }
    }

    private func refreshPendingApprovalInbox(
        expectedOperatorRoute: GatewayNodeSessionRoute?,
        shouldContinue: @MainActor @Sendable @escaping () -> Bool) async
    {
        self.pruneExpiredWatchExecApprovalPrompts()
        guard shouldContinue(), let gatewayStableID = self.currentExecApprovalGatewayStableID() else { return }
        let routeGeneration = self.gatewayRouteGeneration
        let authorityGeneration = self.operatorAuthorityGeneration
        let route = await self.operatorGateway.currentRoute()
        guard expectedOperatorRoute == nil || expectedOperatorRoute == route else { return }
        #if DEBUG
        guard self.testApprovalInboxListHandler != nil || (self.operatorConnected && route != nil) else { return }
        #else
        guard self.operatorConnected, route != nil else { return }
        #endif
        // Same rule as Control UI canReviewApprovals: a Gateway that omits granted scopes keeps review.
        if let route,
           let scopes = await self.operatorGateway.currentOperatorScopes(ifCurrentRoute: route),
           scopes.isDisjoint(with: ["operator.approvals", "operator.admin"])
        {
            return
        }
        self.approvalInboxRefreshGeneration &+= 1
        let generation = self.approvalInboxRefreshGeneration
        let isCurrent: @MainActor @Sendable () -> Bool = { [weak self] in
            guard let self else { return false }
            return shouldContinue() && !Task.isCancelled &&
                self.approvalInboxRefreshGeneration == generation &&
                self.operatorAuthorityGeneration == authorityGeneration &&
                self.isCurrentExecApprovalReadbackRoute(generation: routeGeneration, stableID: gatewayStableID)
        }
        for (kind, method) in [
            (ApprovalKind.exec, "exec.approval.list"),
            (.plugin, "plugin.approval.list"),
            (.systemAgent, "openclaw.approval.list"),
        ] {
            guard isCurrent() else { return }
            do {
                let response = try await self.fetchPendingApprovalList(method: method, route: route)
                guard await self.operatorGateway.currentRoute() == route, isCurrent() else { return }
                let discoveries = try JSONDecoder().decode([ApprovalInboxDiscovery].self, from: response)
                let knownKeys = Set(self.execApprovalInboxPromptsByKey.compactMap { key, prompt in
                    prompt.kind == kind.rawValue && self.isExecApprovalPromptCurrent(prompt) ? key : nil
                })
                var listedKeys = Set<ExecApprovalInboxKey>()
                for discovery in discoveries {
                    guard isCurrent() else { return }
                    guard discovery.approvalKind == nil || discovery.approvalKind == kind.rawValue,
                          discovery.createdAtMs.isFinite, discovery.createdAtMs >= 0,
                          discovery.expiresAtMs.isFinite,
                          discovery.expiresAtMs > Date().timeIntervalSince1970 * 1000,
                          let key = Self.execApprovalInboxKey(
                              approvalID: discovery.id,
                              gatewayStableID: gatewayStableID)
                    else { continue }
                    listedKeys.insert(key)
                    guard self.terminalExecApprovals[key] == nil else { continue }
                    let outcome = await self.fetchExecApprovalPrompt(
                        approvalId: discovery.id,
                        sourceReason: "inbox_discovery",
                        expectedOperatorRoute: route,
                        shouldContinue: isCurrent)
                    guard await self.operatorGateway.currentRoute() == route, isCurrent() else { return }
                    self.applyPendingApprovalInboxReadback(
                        outcome,
                        discovery: discovery,
                        kind: kind,
                        gatewayStableID: gatewayStableID,
                        authorityGeneration: authorityGeneration)
                }
                guard isCurrent() else { return }
                // A successful list is authoritative only for its own kind. Failed or
                // unavailable sibling lists must not discard their pending approvals.
                for key in knownKeys.subtracting(listedKeys) {
                    self.execApprovalInboxPromptsByKey.removeValue(forKey: key)
                    self.watchExecApprovalPromptsByID.removeValue(forKey: key.approvalID)
                }
                self.persistWatchExecApprovalBridgeState()
            } catch {
                // Shipped peers may not advertise every family; the remaining lists
                // and live events still contribute to the same inbox.
                continue
            }
        }
    }

    private func applyPendingApprovalInboxReadback(
        _ outcome: ExecApprovalPromptFetchOutcome,
        discovery: ApprovalInboxDiscovery,
        kind: ApprovalKind,
        gatewayStableID: String,
        authorityGeneration: UInt64)
    {
        switch outcome {
        case var .loaded(prompt):
            guard prompt.kind == kind.rawValue else { return }
            prompt.attentionSource = Self.approvalAttentionSource(
                discovery, authorityGeneration: authorityGeneration)
            self.upsertWatchExecApprovalPrompt(prompt)
        case let .terminal(terminal):
            guard terminal.kind == kind else { return }
            self.markExecApprovalOwnerTerminal(approvalId: terminal.id, gatewayStableID: gatewayStableID)
        case .stale:
            self.markExecApprovalOwnerTerminal(approvalId: discovery.id, gatewayStableID: gatewayStableID)
        case .failed:
            break
        }
    }

    private func fetchPendingApprovalList(method: String, route: GatewayNodeSessionRoute?) async throws -> Data {
        #if DEBUG
        if let testApprovalInboxListHandler { return try await testApprovalInboxListHandler(method) }
        #endif
        return try await self.operatorGateway.request(
            method: method,
            paramsJSON: "{}",
            timeoutSeconds: 12,
            ifCurrentRoute: route)
    }

    private static func approvalAttentionSource(
        _ discovery: ApprovalInboxDiscovery,
        authorityGeneration: UInt64) -> ApprovalAttentionSource
    {
        ApprovalAttentionSource(
            sessionKey: self.trimmedOrNil(discovery.request.sessionKey),
            agentID: self.trimmedOrNil(discovery.request.agentId),
            createdAtMs: discovery.createdAtMs,
            authorityGeneration: authorityGeneration)
    }

    private func isExecApprovalPromptCurrent(_ prompt: ExecApprovalPrompt) -> Bool {
        guard ApprovalKind(rawValue: prompt.kind ?? "") != nil else { return false }
        return GatewayStableIdentifier.matches(
            self.currentExecApprovalGatewayStableID(),
            prompt.gatewayStableID)
    }

    private func isWatchExecApprovalPromptCurrent(_ prompt: ExecApprovalPrompt) -> Bool {
        prompt.kind == ApprovalKind.exec.rawValue &&
            GatewayStableIdentifier.matches(
                self.currentExecApprovalGatewayStableID(),
                prompt.gatewayStableID)
    }

    private func invalidateExecApprovalSurfacesForGatewayChange() {
        self.approvalInboxRefreshGeneration &+= 1
        self.approvalInboxEventRefreshTask?.cancel()
        self.approvalInboxEventRefreshTask = nil
        self.approvalInboxExpiryTask?.cancel()
        self.approvalInboxExpiryTask = nil
        self.pendingExecApprovalPromptRequestGeneration &+= 1
        self.dismissPendingExecApprovalPrompt()
        self.pendingNotificationPermissionGuidancePrompt = nil
        self.watchExecApprovalPromptsByID.removeAll()
        self.execApprovalInboxPromptsByKey.removeAll()
        self.dismissedExecApprovalPresentationKeys.removeAll()
        self.terminalExecApprovals.removeAll()
        self.terminalExecApprovalKeyOrder.removeAll()
        self.resettableWatchResolutionAttempts.removeAll()
        // In-flight resolution attempts are owner-scoped write fences keyed by
        // (approvalID, gatewayStableID). They must survive a target switch so returning
        // to the owner cannot double-submit while the original write outcome is unknown;
        // completion defers and terminal cleanup remove them per key.
        // Uncertainties are owner-scoped durable records of lost write outcomes, not
        // gateway-local UI. They must survive a target switch so returning to the owner
        // keeps that approval frozen until approval.get classifies it canonically.
        let requestedPushes = self.pendingWatchExecApprovalRecoveryPushes
        self.pendingWatchExecApprovalRecoveryPushes.removeAll()
        let resolvedPushes = self.pendingExecApprovalResolvedPushes
        self.pendingExecApprovalResolvedPushes.removeAll()
        self.persistWatchExecApprovalBridgeState()
        Task { @MainActor [weak self] in
            if let self {
                // Keep notification pushes until terminal state so route invalidation can remove
                // only alerts owned by the old gateway, never a newly delivered replacement.
                var seen = Set<ExecApprovalPushKey>()
                for push in requestedPushes + resolvedPushes {
                    guard let pushKey = Self.execApprovalPushKey(push),
                          seen.insert(pushKey).inserted
                    else { continue }
                    await ApprovalNotificationBridge.removeNotifications(
                        for: push,
                        notificationCenter: self.notificationCenter)
                }
            }
            await self?.syncWatchExecApprovalSnapshot(reason: "gateway_changed")
        }
    }

    private func persistWatchExecApprovalBridgeState() {
        self.pruneExpiredWatchExecApprovalPrompts()
        let approvals = self.watchExecApprovalPromptsByID.values.sorted(by: Self.watchExecApprovalPromptSortsBefore)
        let pendingApprovalPushes = self.pendingWatchExecApprovalRecoveryPushes
            .sorted(by: Self.execApprovalPushSortsBefore)
        let pendingResolvedPushes = self.pendingExecApprovalResolvedPushes
            .sorted(by: Self.execApprovalPushSortsBefore)
        let approvalUncertainties = self.execApprovalUncertainties.map { key, state in
            PersistedExecApprovalUncertainty(
                approvalId: key.approvalID.rawValue,
                gatewayStableID: key.gatewayID.rawValue,
                message: state.message)
        }.sorted(by: Self.persistedExecApprovalUncertaintySortsBefore)
        guard let data = try? JSONEncoder().encode(
            PersistedWatchExecApprovalBridgeState(
                approvals: approvals,
                pendingApprovalReadbacks: self.pendingPersistedExecApprovalReadbacks,
                approvalUncertainties: approvalUncertainties,
                pendingApprovalPushes: pendingApprovalPushes,
                pendingResolvedPushes: pendingResolvedPushes,
                pendingResolutions: pendingWatchExecApprovalResolutions))
        else {
            return
        }
        UserDefaults.standard.set(data, forKey: Self.watchExecApprovalBridgeStateKey)
    }

    private func pruneExpiredWatchExecApprovalPrompts() {
        let currentNowMs = Int64(Date().timeIntervalSince1970 * 1000)
        self.watchExecApprovalPromptsByID = self.watchExecApprovalPromptsByID.filter { _, prompt in
            guard let expiresAtMs = prompt.expiresAtMs else { return true }
            return expiresAtMs > currentNowMs
        }
        self.execApprovalInboxPromptsByKey = self.execApprovalInboxPromptsByKey.filter { _, prompt in
            prompt.expiresAtMs.map { $0 > currentNowMs } != false
        }
        if let prompt = self.pendingExecApprovalPrompt,
           let expiresAtMs = prompt.expiresAtMs, expiresAtMs <= currentNowMs,
           self.pendingExecApprovalPromptOutcome == nil
        {
            self.markPendingExecApprovalTerminal(
                approvalId: prompt.id,
                outcome: ExecApprovalOutcome(text: "This approval has expired.", tone: .warning))
        }
        self.approvalInboxExpiryTask?.cancel()
        self.approvalInboxExpiryTask = nil
        guard let nextExpiry = self.execApprovalInboxPromptsByKey.values.compactMap(\.expiresAtMs).min() else {
            return
        }
        self.approvalInboxExpiryTask = Task { @MainActor [weak self] in
            do {
                try await Task.sleep(for: .milliseconds(max(1, nextExpiry - currentNowMs)))
            } catch { return }
            self?.persistWatchExecApprovalBridgeState()
        }
    }

    private func handleWatchMessagingStatusChanged(_ status: WatchMessagingStatus) async {
        self.watchMessagingStatus = status
        guard status.supported, status.paired, status.appInstalled else { return }
        guard status.reachable || status.activationState == "activated" else { return }
        let reason = status.reachable ? "watch_reachable" : "watch_activated"
        await self.flushQueuedWatchMessagesIfAvailable()
        await self.syncWatchAppSnapshot(reason: reason, includeChat: status.reachable)
        guard self.isBackgrounded else { return }
        await self.syncWatchExecApprovalSnapshot(reason: reason)
    }

    private static func appendPendingApproval<Item>(
        _ item: Item,
        to items: inout [Item],
        maximumCount: Int? = nil,
        key: (Item) -> (some Equatable)?,
        sortedBy sortsBefore: (Item, Item) -> Bool) -> Bool
    {
        guard let itemKey = key(item), !items.contains(where: { key($0) == itemKey }) else { return false }
        items.append(item)
        if let maximumCount, items.count > maximumCount { items.removeFirst() }
        items.sort(by: sortsBefore)
        return true
    }

    private static func removePendingApproval<Item>(
        _ item: Item,
        from items: inout [Item],
        key: (Item) -> (some Equatable)?) -> Bool
    {
        guard let itemKey = key(item) else { return false }
        let originalCount = items.count
        items.removeAll { key($0) == itemKey }
        return items.count != originalCount
    }

    private func appendPendingWatchExecApprovalRecoveryPush(_ push: ApprovalNotificationPrompt) {
        guard Self.appendPendingApproval(
            push,
            to: &self.pendingWatchExecApprovalRecoveryPushes,
            key: Self.execApprovalPushKey,
            sortedBy: Self.execApprovalPushSortsBefore)
        else { return }
        self.persistWatchExecApprovalBridgeState()
    }

    func removePendingWatchExecApprovalRecoveryPush(_ push: ApprovalNotificationPrompt) {
        guard Self.removePendingApproval(
            push,
            from: &self.pendingWatchExecApprovalRecoveryPushes,
            key: Self.execApprovalPushKey)
        else { return }
        self.persistWatchExecApprovalBridgeState()
    }

    private func removeWatchExecApprovalRecoveryNotification(_ push: ApprovalNotificationPrompt) async {
        await ApprovalNotificationBridge.removeNotifications(
            for: push,
            notificationCenter: self.notificationCenter)
        self.removePendingWatchExecApprovalRecoveryPush(push)
    }

    private func appendPendingExecApprovalResolvedPush(_ push: ApprovalNotificationPrompt) {
        // A silent resolution push is not replayed by the gateway. Keep it until the
        // authenticated owner route returns so its matching notification cannot linger.
        guard Self.appendPendingApproval(
            push,
            to: &self.pendingExecApprovalResolvedPushes,
            maximumCount: 32,
            key: Self.execApprovalPushKey,
            sortedBy: Self.execApprovalPushSortsBefore)
        else { return }
        self.persistWatchExecApprovalBridgeState()
    }

    func removePendingExecApprovalResolvedPush(_ push: ApprovalNotificationPrompt) {
        guard Self.removePendingApproval(
            push,
            from: &self.pendingExecApprovalResolvedPushes,
            key: Self.execApprovalPushKey)
        else { return }
        self.persistWatchExecApprovalBridgeState()
    }

    private func removePendingPersistedExecApprovalReadback(
        _ readback: PersistedExecApprovalReadback)
    {
        guard Self.removePendingApproval(
            readback,
            from: &self.pendingPersistedExecApprovalReadbacks,
            key: Self.persistedExecApprovalReadbackKey)
        else { return }
        self.persistWatchExecApprovalBridgeState()
    }

    private func appendPendingPersistedExecApprovalReadback(
        approvalId: String,
        gatewayStableID: String)
    {
        let readback = PersistedExecApprovalReadback(
            approvalId: approvalId,
            gatewayStableID: gatewayStableID)
        // A requested event is an edge trigger, not replayed state. Retain its exact owner
        // until approval.get classifies it so a reconnect cannot lose a parked approval.
        guard Self.appendPendingApproval(
            readback,
            to: &self.pendingPersistedExecApprovalReadbacks,
            maximumCount: 64,
            key: Self.persistedExecApprovalReadbackKey,
            sortedBy: Self.persistedExecApprovalReadbackSortsBefore)
        else { return }
        self.persistWatchExecApprovalBridgeState()
    }

    private func upsertWatchExecApprovalPrompt(_ prompt: ExecApprovalPrompt) {
        guard self.isExecApprovalPromptCurrent(prompt),
              let approvalID = ExecApprovalIdentifier.key(prompt.id),
              let inboxKey = Self.execApprovalInboxKey(prompt),
              self.terminalExecApprovals[inboxKey] == nil,
              prompt.expiresAtMs.map({ $0 > Int64(Date().timeIntervalSince1970 * 1000) }) != false
        else { return }
        var prompt = prompt
        // Canonical readback omits pending sourceSessionKey. Preserve the source
        // already discovered for this exact approval and operator authority.
        if prompt.attentionSource == nil {
            prompt.attentionSource = self.execApprovalInboxPromptsByKey[inboxKey]?.attentionSource
        }
        self.watchExecApprovalPromptsByID[approvalID] = prompt
        self.execApprovalInboxPromptsByKey[inboxKey] = prompt
        self.persistWatchExecApprovalBridgeState()
    }

    private func markExecApprovalOwnerTerminal(
        approvalId: String,
        gatewayStableID: String,
        appliedResult: ExecApprovalTerminalResult? = nil)
    {
        guard let approvalID = ExecApprovalIdentifier.key(approvalId),
              let inboxKey = Self.execApprovalInboxKey(
                  approvalID: approvalId,
                  gatewayStableID: gatewayStableID)
        else { return }
        if self.terminalExecApprovals[inboxKey] == nil {
            self.terminalExecApprovals[inboxKey] = .observed
            self.terminalExecApprovalKeyOrder.append(inboxKey)
            if self.terminalExecApprovalKeyOrder.count > 256 {
                let evictedKey = self.terminalExecApprovalKeyOrder.removeFirst()
                self.terminalExecApprovals.removeValue(forKey: evictedKey)
            }
        }
        if let appliedResult {
            self.terminalExecApprovals[inboxKey] = .appliedHere(appliedResult)
        }
        self.execApprovalInboxPromptsByKey.removeValue(forKey: inboxKey)
        self.dismissedExecApprovalPresentationKeys.remove(inboxKey)
        self.resettableWatchResolutionAttempts.removeValue(forKey: inboxKey)
        self.activeExecApprovalResolutionAttempts.removeValue(forKey: inboxKey)
        self.execApprovalUncertainties.removeValue(forKey: inboxKey)
        self.pendingPersistedExecApprovalReadbacks.removeAll {
            Self.persistedExecApprovalReadbackKey($0) == inboxKey
        }
        if GatewayStableIdentifier.matches(
            self.watchExecApprovalPromptsByID[approvalID]?.gatewayStableID,
            gatewayStableID)
        {
            self.watchExecApprovalPromptsByID.removeValue(forKey: approvalID)
        }
        self.persistWatchExecApprovalBridgeState()
    }

    private static func makeWatchExecApprovalItem(from prompt: ExecApprovalPrompt) -> OpenClawWatchExecApprovalItem {
        let decisions = prompt.allowedDecisions.compactMap(OpenClawWatchExecApprovalDecision.init(rawValue:))
        let preview = Self.trimmedOrNil(prompt.commandPreview) ?? Self.trimmedOrNil(prompt.commandText)
        return OpenClawWatchExecApprovalItem(
            id: prompt.id,
            gatewayStableID: prompt.gatewayStableID,
            commandText: prompt.commandText,
            commandPreview: preview,
            warningText: Self.trimmedOrNil(prompt.warningText),
            host: Self.trimmedOrNil(prompt.host),
            nodeId: Self.trimmedOrNil(prompt.nodeId),
            agentId: Self.trimmedOrNil(prompt.agentId),
            expiresAtMs: prompt.expiresAtMs,
            allowedDecisions: decisions,
            // Prefer the watch's neutral/default presentation until approval.get
            // carries an explicit risk signal for exec approvals.
            risk: nil)
    }

    private func publishWatchExecApprovalPrompt(
        _ prompt: ExecApprovalPrompt,
        reason: String,
        resetResolutionAttemptId: String? = nil,
        syncSnapshots: Bool = true) async
    {
        guard self.isWatchExecApprovalPromptCurrent(prompt),
              let inboxKey = Self.execApprovalInboxKey(prompt),
              self.terminalExecApprovals[inboxKey] == nil
        else { return }
        let deliveryGeneration = self.gatewayConnectGeneration
        let message = OpenClawWatchExecApprovalPromptMessage(
            approval: Self.makeWatchExecApprovalItem(from: prompt),
            sentAtMs: Int64(Date().timeIntervalSince1970 * 1000),
            resetResolutionAttemptId: resetResolutionAttemptId)
        do {
            _ = try await self.watchMessagingService.sendExecApprovalPrompt(message)
        } catch {
            self.watchExecApprovalLogger
                .error(
                    "watch approval prompt failed id=\(prompt.id, privacy: .public) reason=\(reason, privacy: .public)")
            self.watchExecApprovalLogger.error(
                "watch approval prompt error=\(error.localizedDescription, privacy: .public)")
        }
        guard syncSnapshots else { return }
        if deliveryGeneration != self.gatewayConnectGeneration {
            // WatchConnectivity may finish by durably queueing the old payload after a route
            // switch. Publish the replacement owner snapshots after that send completes.
            await self.syncWatchAppSnapshot(reason: "\(reason)_route_repair")
            await self.syncWatchExecApprovalSnapshot(reason: "\(reason)_route_repair")
            return
        }
        await self.syncWatchAppSnapshot(reason: "\(reason)_app")
        await self.syncWatchExecApprovalSnapshot(reason: "\(reason)_snapshot")
    }

    private func publishWatchExecApprovalResolved(
        approvalId: String,
        gatewayStableID: String,
        decision: OpenClawWatchExecApprovalDecision?,
        outcome: OpenClawWatchExecApprovalOutcome,
        outcomeText: String,
        resolvedAtMs: Int64,
        source: String,
        syncSnapshots: Bool = true) async
    {
        guard let approvalID = ExecApprovalIdentifier.exact(approvalId) else { return }
        self.markExecApprovalOwnerTerminal(
            approvalId: approvalID,
            gatewayStableID: gatewayStableID)
        let message = OpenClawWatchExecApprovalResolvedMessage(
            approvalId: approvalID,
            gatewayStableID: gatewayStableID,
            decision: decision,
            outcome: outcome,
            resolvedAtMs: resolvedAtMs,
            source: source,
            outcomeText: outcomeText)
        do {
            _ = try await self.watchMessagingService.sendExecApprovalResolved(message)
        } catch {
            self.watchExecApprovalLogger
                .error(
                    "watch approval resolve failed id=\(approvalID, privacy: .public)")
            self.watchExecApprovalLogger.error(
                "watch approval resolve error=\(error.localizedDescription, privacy: .public)")
        }
        if syncSnapshots {
            await self.syncWatchAppSnapshot(reason: "resolved_app")
            await self.syncWatchExecApprovalSnapshot(reason: "resolved_snapshot")
        }
    }

    private func publishWatchExecApprovalTerminal(
        _ result: ExecApprovalTerminalResult,
        gatewayStableID: String,
        source: ExecApprovalTerminalSource,
        syncSnapshots: Bool = true) async
    {
        let (terminal, source) = self.execApprovalTerminalPresentation(
            result, source: source, gatewayStableID: gatewayStableID)
        guard terminal.kind == .exec else {
            self.markExecApprovalOwnerTerminal(
                approvalId: terminal.id,
                gatewayStableID: gatewayStableID)
            return
        }
        let reason: OpenClawWatchExecApprovalCloseReason
        switch terminal.verdict {
        case let .decided(decision):
            let outcome: OpenClawWatchExecApprovalOutcome = switch decision {
            case .allowOnce: .allowedOnce
            case .allowAlways: .allowedAlways
            case .deny: .denied
            }
            await self.publishWatchExecApprovalResolved(
                approvalId: terminal.id,
                gatewayStableID: gatewayStableID,
                decision: OpenClawWatchExecApprovalDecision(rawValue: decision.rawValue),
                outcome: outcome,
                outcomeText: Self.execApprovalTerminalText(
                    terminal,
                    alreadyResolved: source == .anotherReviewer),
                resolvedAtMs: terminal.resolvedAtMs,
                source: source.watchSource,
                syncSnapshots: syncSnapshots)
            return
        case .expired:
            reason = .expired
        case .cancelled:
            reason = .unavailable
        case .resolvedUnknown:
            reason = .resolved
        }
        await self.publishWatchExecApprovalExpired(
            approvalId: terminal.id,
            gatewayStableID: gatewayStableID,
            reason: reason,
            syncSnapshots: syncSnapshots)
    }

    private func publishWatchExecApprovalExpired(
        approvalId: String,
        gatewayStableID: String,
        reason: OpenClawWatchExecApprovalCloseReason,
        approvalKind: ApprovalKind = .exec,
        syncSnapshots: Bool = true) async
    {
        guard let approvalID = ExecApprovalIdentifier.exact(approvalId) else { return }
        self.markExecApprovalOwnerTerminal(
            approvalId: approvalID,
            gatewayStableID: gatewayStableID)
        guard approvalKind == .exec else { return }
        let message = OpenClawWatchExecApprovalExpiredMessage(
            approvalId: approvalID,
            gatewayStableID: gatewayStableID,
            reason: reason,
            expiredAtMs: Int64(Date().timeIntervalSince1970 * 1000))
        do {
            _ = try await self.watchMessagingService.sendExecApprovalExpired(message)
        } catch {
            self.watchExecApprovalLogger
                .error(
                    "watch approval expiry failed id=\(approvalID, privacy: .public)")
            self.watchExecApprovalLogger.error(
                "watch approval expiry error=\(error.localizedDescription, privacy: .public)")
        }
        if syncSnapshots {
            await self.syncWatchAppSnapshot(reason: "expired_\(reason.rawValue)_app")
            await self.syncWatchExecApprovalSnapshot(reason: "expired_\(reason.rawValue)")
        }
    }

    private func syncWatchExecApprovalSnapshot(
        reason: String,
        requestId: String? = nil,
        requestGatewayStableID: String? = nil,
        shouldContinue: @MainActor @Sendable () -> Bool = { true }) async
    {
        guard shouldContinue() else { return }
        let deliveryGeneration = self.gatewayConnectGeneration
        self.pruneExpiredWatchExecApprovalPrompts()
        let approvals = self.watchExecApprovalPromptsByID.values
            .filter(self.isWatchExecApprovalPromptCurrent)
            .sorted(by: Self.watchExecApprovalPromptSortsBefore)
            .map(Self.makeWatchExecApprovalItem)
        let gatewayStableID = self.currentExecApprovalGatewayStableID()
        let exactRequestGatewayStableID = GatewayStableIdentifier.exact(requestGatewayStableID)
        let requestOwnerMatches = GatewayStableIdentifier.matches(gatewayStableID, exactRequestGatewayStableID)
        let canAcknowledgeRequest = requestId?.isEmpty == false && requestOwnerMatches
        let message = OpenClawWatchExecApprovalSnapshotMessage(
            approvals: approvals,
            gatewayStableID: gatewayStableID,
            sentAtMs: Int64(Date().timeIntervalSince1970 * 1000),
            snapshotId: UUID().uuidString,
            requestId: canAcknowledgeRequest ? requestId : nil,
            requestGatewayStableID: canAcknowledgeRequest ? exactRequestGatewayStableID : nil)
        do {
            guard shouldContinue() else { return }
            _ = try await self.watchMessagingService.syncExecApprovalSnapshot(message)
            if deliveryGeneration != self.gatewayConnectGeneration {
                await self.syncWatchExecApprovalSnapshot(reason: "\(reason)_route_repair")
            }
        } catch {
            GatewayDiagnostics.log(
                "watch exec approval: sync snapshot failed reason=\(reason) error=\(error.localizedDescription)")
            self.watchExecApprovalLogger
                .error(
                    "watch approval snapshot failed reason=\(reason, privacy: .public)")
            self.watchExecApprovalLogger.error(
                "watch approval snapshot error=\(error.localizedDescription, privacy: .public)")
        }
    }

    private func makeWatchChatPreview(sessionKey: String, agentID: String?) async -> WatchChatPreview {
        do {
            let payload: OpenClawChatHistoryPayload
            if self.isAppleReviewDemoModeEnabled {
                payload = try await self.appleReviewDemoChatTransport.requestHistory(sessionKey: sessionKey)
            } else {
                guard self.isOperatorGatewayConnected else {
                    return WatchChatPreview(
                        items: [],
                        status: OpenClawWatchAppStatus(code: .chatConnectIPhone),
                        statusText: "Connect iPhone chat to read messages")
                }
                payload = try await IOSGatewayChatTransport(gateway: self.operatorSession, globalAgentId: agentID)
                    .requestHistory(sessionKey: sessionKey, agentID: nil, ifCurrentRoute: nil)
            }

            let items = OpenClawChatHistoryPresentation.makeWatchItems(from: payload.messages ?? [])
            return WatchChatPreview(
                items: items,
                status: items.isEmpty
                    ? OpenClawWatchAppStatus(code: .chatNoMessages)
                    : nil,
                statusText: items.isEmpty ? "No chat messages yet" : nil)
        } catch {
            GatewayDiagnostics.log("watch app snapshot: chat preview failed error=\(error.localizedDescription)")
            return WatchChatPreview(
                items: [],
                status: OpenClawWatchAppStatus(code: .chatUnavailable),
                statusText: "Chat unavailable")
        }
    }

    private static func watchExecApprovalPromptSortsBefore(
        _ lhs: ExecApprovalPrompt,
        _ rhs: ExecApprovalPrompt) -> Bool
    {
        let lhsExpires = lhs.expiresAtMs ?? Int64.max
        let rhsExpires = rhs.expiresAtMs ?? Int64.max
        return lhsExpires != rhsExpires
            ? lhsExpires < rhsExpires
            : ExecApprovalIdentifier.sortsBefore(lhs.id, rhs.id)
    }

    private func makeWatchAppSnapshot(
        chatPreview: WatchChatPreview? = nil,
        chatDeliveryContext: OpenClawWatchChatDeliveryContext? = nil) -> OpenClawWatchAppSnapshotMessage
    {
        self.pruneExpiredWatchExecApprovalPrompts()
        let watchGatewayConnected = self.isAppleReviewDemoModeEnabled
            || (self.gatewayConnected && self.operatorConnected)
        // The Watch needs both sessions; once the node is up, the operator is the one holding it back.
        let session = watchGatewayConnected || !self.gatewayConnected ? self.connection.node : self.connection.operator
        let source = GatewayStatusBuilder.source(for: session, appModel: self)
        return OpenClawWatchAppSnapshotMessage(
            gatewayStatus: watchGatewayConnected
                ? OpenClawWatchAppStatus(code: .gatewayConnected)
                : Self.makeWatchGatewayStatus(source),
            gatewayStatusText: source.statusText,
            gatewayConnected: watchGatewayConnected,
            agentName: self.chatAgentName,
            agentAvatarURL: self.chatAgentAvatarURL,
            agentAvatarText: self.chatAgentAvatarText,
            sessionKey: self.chatSessionKey,
            gatewayStableID: self.currentWatchChatGatewayStableID(),
            talkStatus: self.makeWatchTalkStatus(),
            talkStatusText: self.talkMode.statusText,
            talkEnabled: self.talkMode.isEnabled,
            talkListening: self.talkMode.isListening,
            talkSpeaking: self.talkMode.isSpeaking,
            pendingApprovalCount: self.watchExecApprovalPromptsByID.count,
            chatItems: chatPreview?.items,
            chatStatus: chatPreview?.status,
            chatStatusText: chatPreview?.statusText,
            sentAtMs: Int64(Date().timeIntervalSince1970 * 1000),
            snapshotId: UUID().uuidString,
            chatDeliveryContext: chatDeliveryContext)
    }

    private static func makeWatchGatewayStatus(_ source: GatewayStatusSource) -> OpenClawWatchAppStatus {
        switch source {
        case let .problem(problem), let .phase(.paused(problem)):
            self.makeWatchGatewayProblemStatus(problem)
        case .progress(.awaitingTrust):
            OpenClawWatchAppStatus(code: .legacy, verbatim: source.statusText)
        case .progress(.connecting), .progress(.verifyingTLS):
            OpenClawWatchAppStatus(code: .gatewayConnecting)
        case let .notice(notice, _):
            OpenClawWatchAppStatus(code: .legacy, verbatim: notice)
        case .phase(.idle):
            OpenClawWatchAppStatus(code: .gatewayOffline)
        case let .phase(.connecting(reconnect)):
            OpenClawWatchAppStatus(code: reconnect ? .gatewayReconnecting : .gatewayConnecting)
        case .phase(.connected):
            OpenClawWatchAppStatus(code: .gatewayConnected)
        }
    }

    /// Starting or ending preconnect work supersedes any earlier notice.
    func setGatewayConnectionProgress(_ progress: GatewayConnectionProgress?) {
        self.gatewayStatusText = nil
        self.gatewayConnectionProgress = progress
    }

    private static func makeWatchGatewayProblemStatus(
        _ problem: GatewayConnectionProblem) -> OpenClawWatchAppStatus
    {
        let requestID: String? = switch problem.kind {
        case .pairingRequired, .pairingRoleUpgradeRequired, .pairingScopeUpgradeRequired,
             .pairingMetadataUpgradeRequired, .protocolMismatch:
            problem.requestId
        default:
            nil
        }
        let code: OpenClawWatchAppStatusCode = requestID != nil
            ? .gatewayProblemWithRequestID
            : .gatewayProblem
        let requestArguments = requestID.map { [$0] } ?? []
        return switch problem.titlePresentation {
        case let .localized(key):
            OpenClawWatchAppStatus(
                code: code,
                localizationKey: key,
                arguments: requestArguments)
        case let .localizedFormat(key, arguments):
            OpenClawWatchAppStatus(
                code: code,
                localizationKey: key,
                arguments: arguments + requestArguments)
        case let .verbatim(value):
            OpenClawWatchAppStatus(
                code: code,
                arguments: requestArguments,
                verbatim: value)
        }
    }

    private func makeWatchTalkStatus() -> OpenClawWatchAppStatus {
        if self.talkMode.isSpeaking {
            return OpenClawWatchAppStatus(code: .talkSpeaking)
        }
        if self.talkMode.isListening {
            return OpenClawWatchAppStatus(code: .talkListening)
        }
        if self.talkMode.hasActivePushToTalkSession {
            return self.makeWatchTalkPresentationStatus()
        }
        switch self.talkMode.watchPresentation {
        case .localized, .verbatim:
            return self.makeWatchTalkPresentationStatus()
        case .phase:
            break
        }
        if !self.talkMode.isEnabled {
            return OpenClawWatchAppStatus(code: .talkOff)
        }
        if !self.talkMode.isGatewayConnected {
            return OpenClawWatchAppStatus(code: .talkOffline)
        }
        switch self.talkMode.gatewayTalkPermissionState {
        case .unknown, .ready:
            break
        case let .missingScope(scope):
            return OpenClawWatchAppStatus(code: .talkPermissionRequired, arguments: [scope])
        case .requestingUpgrade:
            return OpenClawWatchAppStatus(code: .talkRequestingApproval)
        case .upgradeRequested:
            return OpenClawWatchAppStatus(code: .talkApprovalRequested)
        case let .requestFailed(message), let .loadFailed(message):
            return OpenClawWatchAppStatus(code: .talkFailure, verbatim: message)
        case .apiKeyMissing:
            return OpenClawWatchAppStatus(code: .talkAPIKeyMissing)
        }
        return self.makeWatchTalkPresentationStatus()
    }

    private func makeWatchTalkPresentationStatus() -> OpenClawWatchAppStatus {
        switch self.talkMode.watchPresentation {
        case let .localized(key):
            return OpenClawWatchAppStatus(code: .talkFailure, localizationKey: key)
        case .phase:
            break
        case let .verbatim(value):
            return OpenClawWatchAppStatus(code: .talkFailure, verbatim: value)
        }
        return switch self.talkMode.phase {
        case .connecting:
            OpenClawWatchAppStatus(code: .talkConnecting)
        case .thinking:
            OpenClawWatchAppStatus(code: .talkThinking)
        case .listening:
            OpenClawWatchAppStatus(code: .talkListening)
        case .speaking:
            OpenClawWatchAppStatus(code: .talkSpeaking)
        case .idle:
            OpenClawWatchAppStatus(code: .talkReady)
        }
    }

    private func handleWatchAppCommand(_ event: WatchAppCommandEvent) async {
        if event.command != .sendChat,
           !self.watchAppCommandTargetsCurrentGatewayIfTagged(event)
        {
            GatewayDiagnostics.log("watch app command skipped: stale gateway target")
            await self.syncWatchAppSnapshot(reason: "watch_command_stale_gateway", includeChat: true)
            return
        }
        switch event.command {
        case .refresh:
            await self.flushQueuedWatchMessagesIfAvailable()
        case .openChat:
            self.openChat(sessionKey: event.sessionKey ?? self.chatSessionKey)
        case .sendChat:
            self.rejectLegacyWatchChat()
            return
        case .startTalk:
            guard !self.isAppleReviewDemoModeEnabled else { break }
            self.synchronizeTalkSessionKey(event.sessionKey ?? self.chatSessionKey)
            self.setTalkEnabled(true)
        case .stopTalk:
            self.setTalkEnabled(false)
        }
        await self.syncWatchAppSnapshot(
            reason: "watch_command_\(event.command.rawValue)",
            includeChat: true)
    }

    func hasHeldWatchMessages(for gatewayID: String) -> Bool {
        self.heldWatchMessages.contains { $0.needsRecovery(beforeForgetting: gatewayID) }
    }

    func refreshWatchMessageJournal() async throws -> OpenClawWatchMessageJournal {
        self.preparedWatchJournal = nil
        return try await self.watchMessageJournal()
    }

    func discardWatchMessage(_ entry: OpenClawWatchMessageEntry, in journal: OpenClawWatchMessageJournal)
        async throws -> OpenClawWatchMessageMutation
    {
        let result = try await journal.discard(id: entry.commandId, exactOwner: entry.owner)
        if self.preparedWatchJournal === journal, result != .superseded {
            self.heldWatchMessages.removeAll { $0.id == entry.id }
        }
        return result
    }

    func watchMessageJournal() async throws -> OpenClawWatchMessageJournal {
        var databaseOwner = self.clientDatabases
        do {
            guard UIApplication.shared.isProtectedDataAvailable else { throw WatchMessagingError.admissionUnavailable }
            databaseOwner = await self.prepareClientDatabases()
            guard let databases = databaseOwner else { throw WatchMessagingError.admissionUnavailable }
            let journal = databases.watchMessages
            if self.preparedWatchJournal !== journal {
                let snapshot = try WatchMessageLegacyDefaults.prepare(.standard)
                let retained = try await journal.importLegacy(
                    snapshot.legacyImport,
                    nowMs: WatchMessagingPayloadCodec.nowMs())
                guard self.clientDatabases === databases else { throw CancellationError() }
                // Another caller may have completed this same preparation while import awaited.
                guard self.preparedWatchJournal !== journal else { return journal }
                guard try WatchMessageLegacyDefaults.finish(snapshot, defaults: .standard) else {
                    throw WatchMessagingError.admissionUnavailable
                }
                self.heldWatchMessages = retained
                self.preparedWatchJournal = journal
                if snapshot.queueData != nil {
                    self.resolvePendingChatOfflineRemovals(
                        databases,
                        registeredGatewayIDs: GatewaySettingsStore.loadGatewayRegistry().entries.map(\.stableID))
                }
                self.clearWatchChatStorageWarning(for: journal)
            }
            return journal
        } catch {
            guard !(error is CancellationError), !Task.isCancelled,
                  self.clientDatabases === databaseOwner
            else { throw error }
            self.watchChatStorageWarning = String(
                localized: "Watch delivery storage is unavailable. Try again on iPhone.")
            throw error
        }
    }

    func clearWatchChatStorageWarning(for journal: OpenClawWatchMessageJournal) {
        self.updateWatchChatStorageWarning(nil, for: journal)
    }

    private func updateWatchChatStorageWarning(_ message: String?, for journal: OpenClawWatchMessageJournal) {
        // A live SQLite handle does not resolve failed re-import or a replacement owner's warning.
        guard !Task.isCancelled, self.preparedWatchJournal === journal,
              self.clientDatabases?.watchMessages === journal
        else { return }
        self.watchChatStorageWarning = message
    }

    private func retireWatchMessageJournal() {
        self.watchReplyCoordinator?.stop()
        self.watchReplyCoordinator = nil
        self.heldWatchMessages = []
        self.preparedWatchJournal = nil
    }

    private func watchChatCoordinator() async throws -> WatchReplyCoordinator {
        let journal = try await self.watchMessageJournal()
        if let coordinator = self.watchReplyCoordinator { return coordinator }
        let coordinator = WatchReplyCoordinator(
            journal: journal,
            gateway: self.operatorSession,
            messaging: self.watchMessagingService,
            reportStorageWarning: { [weak self] message in
                self?.updateWatchChatStorageWarning(message, for: journal)
            })
        self.watchReplyCoordinator = coordinator
        return coordinator
    }

    func admitWatchChatDelivery(
        _ command: OpenClawWatchChatDeliveryCommand,
        destination: OpenClawWatchMessageReceiptDestination = .watch) async throws
    {
        let coordinator: WatchReplyCoordinator
        let entry: OpenClawWatchMessageEntry
        do {
            coordinator = try await self.watchChatCoordinator()
            entry = try await coordinator.admit(command, destination: destination)
        } catch let error as OpenClawWatchChatDeliveryError {
            if destination == .watch, OpenClawWatchChatDeliveryCodec.isPermanentRejectionCode(error.code) {
                // Rejected work never entered phone custody. Only its exact Watch row
                // consumes this denial; there is no phone journal row or receipt ACK.
                let receipt = OpenClawWatchChatDeliveryReceipt(
                    context: command.context,
                    commandId: command.commandId,
                    state: .rejected(code: error.code, message: error.message))
                do {
                    _ = try await self.watchMessagingService.sendChatDeliveryReceipt(receipt)
                } catch {
                    GatewayDiagnostics.log("watch rejection receipt could not be transferred")
                }
            }
            throw error
        }
        guard entry.phase == .queued,
              GatewayStableIdentifier.matches(command.context.gatewayStableID, self.currentWatchChatGatewayStableID())
        else { return }
        let generation = self.gatewayRouteGeneration
        Task { [weak self] in
            guard let self else { return }
            let connected = await self.ensureOperatorConnectionForWatchInteraction(
                timeoutMs: 12000,
                reason: "watch_message",
                routeGeneration: generation,
                gatewayStableID: command.context.gatewayStableID)
            if connected { await coordinator.resume(gatewayStableID: command.context.gatewayStableID) }
        }
    }

    func rejectLegacyWatchChat() {
        self.watchChatAdmissionWarning = String(
            localized: "Update OpenClaw on iPhone and Apple Watch before sending Watch messages.")
        GatewayDiagnostics.log("watch chat rejected: upgrade_required")
    }

    func recordWatchChatAdmissionFailure() {
        self.watchChatAdmissionWarning = String(localized: "Watch reply was not saved. Open iPhone and try again.")
        GatewayDiagnostics.log("watch chat rejected: admission_unavailable")
    }

    private func flushQueuedWatchMessagesIfAvailable(resetRetryBudget: Bool = false) async {
        do {
            let coordinator = try await self.watchChatCoordinator()
            await coordinator.resume(
                gatewayStableID: self.currentWatchChatGatewayStableID(),
                resetRetryBudget: resetRetryBudget)
        } catch {
            GatewayDiagnostics.log("watch chat journal preparation did not finish")
        }
    }

    private func currentWatchChatGatewayStableID() -> String? {
        GatewayStableIdentifier.exact(self.activeGatewayConnectConfig?.effectiveStableID)
    }

    private func watchAppCommandTargetsCurrentGatewayIfTagged(_ event: WatchAppCommandEvent) -> Bool {
        guard let eventGatewayID = GatewayStableIdentifier.exact(event.gatewayStableID) else {
            // The remaining ephemeral controls retain the shipped ownerless wire contract.
            return true
        }
        return GatewayStableIdentifier.matches(eventGatewayID, self.currentWatchChatGatewayStableID())
    }

    nonisolated static func watchThinkingOverride(for kind: OpenClawWatchChatDeliveryKind) -> String? {
        // Free-form Watch chat follows the session; only quick replies request a cheap level.
        kind == .quickReply ? "low" : nil
    }

    private func makeWatchChatDeliveryContext(
        sessionKey: String,
        agentID: String?,
        gatewayStableID: String?) async -> OpenClawWatchChatDeliveryContext?
    {
        guard let gatewayStableID = GatewayStableIdentifier.exact(gatewayStableID),
              let agentID = agentID?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(),
              !agentID.isEmpty, !self.isAppleReviewDemoModeEnabled
        else { return nil }
        let key = sessionKey
        guard !key.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty, key.lowercased() != "unknown" else {
            return nil
        }
        if let scopedAgent = OpenClawChatSessionKey.agentID(from: key) {
            guard scopedAgent.lowercased() == agentID else { return nil }
        } else if key.lowercased().hasPrefix("agent:") {
            return nil
        }
        do {
            let journal = try await self.watchMessageJournal()
            guard let route = try await journal.route(gatewayStableID: gatewayStableID),
                  let generation = route.owner.routeGeneration
            else { return nil }
            let target = IOSGatewayChatTransport.sessionTarget(for: key, selectedAgentID: agentID)
            let context = OpenClawWatchChatDeliveryContext(
                gatewayStableID: gatewayStableID,
                routeGeneration: generation,
                agentId: agentID,
                sessionKey: key,
                deliverySessionKey: target.sessionKey,
                sessionRoutingContract: route.routingIdentity.contract)
            try OpenClawWatchChatDeliveryCodec.validateContext(context)
            return context
        } catch {
            return nil
        }
    }

    private func syncWatchAppSnapshot(
        reason: String,
        includeChat: Bool = false,
        shouldContinue: @MainActor @Sendable () -> Bool = { true }) async
    {
        guard shouldContinue() else { return }
        let status = await self.watchMessagingService.status()
        // An installed companion can receive the snapshot later even when it is not reachable.
        guard shouldContinue(), status.supported, status.paired, status.appInstalled else { return }
        let deliveryGeneration = self.gatewayConnectGeneration
        let sessionKey = self.chatSessionKey
        let agentID = self.chatDeliveryAgentId
        let context = await self.makeWatchChatDeliveryContext(
            sessionKey: sessionKey, agentID: agentID, gatewayStableID: self.currentWatchChatGatewayStableID())
        let chatPreview = includeChat ? await makeWatchChatPreview(sessionKey: sessionKey, agentID: agentID) : nil
        guard shouldContinue() else { return }
        guard deliveryGeneration == self.gatewayConnectGeneration,
              sessionKey.utf8.elementsEqual(self.chatSessionKey.utf8), agentID == self.chatDeliveryAgentId
        else {
            await self.syncWatchAppSnapshot(reason: "\(reason)_route_repair")
            return
        }
        let message = self.makeWatchAppSnapshot(chatPreview: chatPreview, chatDeliveryContext: context)
        do {
            guard shouldContinue() else { return }
            _ = try await self.watchMessagingService.syncAppSnapshot(message)
            if deliveryGeneration != self.gatewayConnectGeneration {
                await self.syncWatchAppSnapshot(reason: "\(reason)_route_repair")
            }
        } catch {
            GatewayDiagnostics.log(
                "watch app snapshot: failed reason=\(reason) error=\(error.localizedDescription)")
        }
    }

    private func refreshWatchExecApprovalSnapshotOnDemand(
        reason: String,
        requestId: String?,
        requestGatewayStableID: String?,
        heldApprovals: [WatchExecApprovalSnapshotRequestItem]) async
    {
        let currentGatewayStableID = self.currentExecApprovalGatewayStableID()
        let requestOwnerMatches = GatewayStableIdentifier.matches(
            currentGatewayStableID,
            requestGatewayStableID)
        let heldApprovalsToRead = requestOwnerMatches ? heldApprovals : []
        let hydrationWasAuthoritative = await self.hydrateWatchExecApprovalCacheIfNeeded(
            reason: reason,
            syncSnapshots: false)
        let reconciliationWasAuthoritative = await self.reconcileWatchExecApprovalCache(
            reason: reason,
            heldApprovals: heldApprovalsToRead,
            syncSnapshots: false)
        guard hydrationWasAuthoritative, reconciliationWasAuthoritative else {
            GatewayDiagnostics.log(
                "watch exec approval: refresh on demand withheld snapshot reason=\(reason)")
            return
        }
        await self.syncWatchExecApprovalSnapshot(
            reason: reason,
            requestId: requestOwnerMatches ? requestId : nil,
            requestGatewayStableID: requestOwnerMatches ? requestGatewayStableID : nil)
        await self.syncWatchAppSnapshot(reason: "\(reason)_app", includeChat: true)
    }

    @discardableResult
    func reconcileWatchExecApprovalCache(
        reason: String,
        heldApprovals: [WatchExecApprovalSnapshotRequestItem] = [],
        syncSnapshots: Bool = true) async -> Bool
    {
        guard let gatewayStableID = self.currentExecApprovalGatewayStableID() else { return false }
        var heldApprovalsByID: [ExecApprovalIdentifier.Key: WatchExecApprovalSnapshotRequestItem] = [:]
        for heldApproval in heldApprovals {
            guard let approvalID = ExecApprovalIdentifier.key(heldApproval.approvalId) else { continue }
            if heldApprovalsByID[approvalID] == nil {
                heldApprovalsByID[approvalID] = heldApproval
            }
        }
        let prompts = self.watchExecApprovalPromptsByID.values
            .filter(self.isWatchExecApprovalPromptCurrent)
            .sorted { ExecApprovalIdentifier.sortsBefore($0.id, $1.id) }
        let cachedApprovalIDs = Set(prompts.compactMap { ExecApprovalIdentifier.key($0.id) })
        let persistedReadbacks = self.pendingPersistedExecApprovalReadbacks.filter {
            GatewayStableIdentifier.matches($0.gatewayStableID, gatewayStableID) &&
                ExecApprovalIdentifier.key($0.approvalId).map(cachedApprovalIDs.contains) != true
        }
        guard !prompts.isEmpty || !persistedReadbacks.isEmpty || !heldApprovalsByID.isEmpty else {
            return true
        }

        let visiblePromptAtStart = self.pendingExecApprovalPrompt
        let visiblePromptWasResolving = self.pendingExecApprovalPromptResolving
        let surfaceGenerationAtStart = self.pendingExecApprovalPromptSurfaceGeneration

        var classifiedApprovalIDs = cachedApprovalIDs
        classifiedApprovalIDs.formUnion(persistedReadbacks.compactMap {
            ExecApprovalIdentifier.key($0.approvalId)
        })
        var candidates: [WatchApprovalReadbackCandidate<ExecApprovalPrompt, PersistedExecApprovalReadback>] =
            prompts.map { .cached($0) } + persistedReadbacks.map { .persisted($0) }
        for heldApproval in heldApprovalsByID.values.sorted(by: {
            ExecApprovalIdentifier.sortsBefore($0.approvalId, $1.approvalId)
        }) {
            guard let approvalID = ExecApprovalIdentifier.key(heldApproval.approvalId),
                  classifiedApprovalIDs.insert(approvalID).inserted
            else { continue }
            candidates.append(.held(heldApproval))
        }
        // Cached cards, durable migration rows, then Watch-held actions must retain
        // their original order so presentation and write fences stay deterministic.
        let readback = await self.readBackWatchExecApprovals(
            candidates,
            gatewayStableID: gatewayStableID,
            reason: reason,
            syncSnapshots: syncSnapshots)
        guard readback.isAuthoritative else { return false }
        var loadedPrompts = readback.loadedPrompts

        // Readbacks can interleave with terminal events while awaiting other owners.
        // Re-check the live owner table instead of replaying the stale local array.
        loadedPrompts = loadedPrompts.filter { prompt in
            guard let key = Self.execApprovalInboxKey(prompt),
                  self.terminalExecApprovals[key] == nil
            else { return false }
            return self.execApprovalInboxPromptsByKey[key] == prompt
        }

        for prompt in loadedPrompts {
            guard let approvalID = ExecApprovalIdentifier.key(prompt.id),
                  let heldAttemptID = heldApprovalsByID[approvalID]?.activeResolutionAttemptId,
                  let resetResolutionAttemptId = self.resettableWatchResolutionAttemptID(
                      for: prompt,
                      heldAttemptID: heldAttemptID)
            else { continue }
            await self.publishWatchExecApprovalPrompt(
                prompt,
                reason: "resolve_retry",
                resetResolutionAttemptId: resetResolutionAttemptId,
                syncSnapshots: syncSnapshots)
        }

        let visiblePromptNow = self.pendingExecApprovalPrompt
        let phoneSurfaceUnchanged = self.pendingExecApprovalPromptSurfaceGeneration == surfaceGenerationAtStart
        let matchingVisiblePrompt = phoneSurfaceUnchanged ? visiblePromptNow.flatMap { visiblePrompt in
            loadedPrompts.first { prompt in
                prompt.matches(approvalID: visiblePrompt.id, gatewayStableID: visiblePrompt.gatewayStableID)
            }
        } : nil
        let shouldRestorePhonePrompt = reason == "watch_request" || reason == "operator_reconnected"
        let phoneSurfaceStayedEmpty = visiblePromptAtStart == nil &&
            visiblePromptNow == nil &&
            phoneSurfaceUnchanged
        let firstUndismissedPrompt = loadedPrompts.first { prompt in
            Self.execApprovalInboxKey(prompt).map {
                !self.dismissedExecApprovalPresentationKeys.contains($0)
            } == true
        }
        let selectedPhonePrompt = matchingVisiblePrompt ??
            (phoneSurfaceStayedEmpty && shouldRestorePhonePrompt ? firstUndismissedPrompt : nil)

        for prompt in loadedPrompts where selectedPhonePrompt.map({
            $0.matches(approvalID: prompt.id, gatewayStableID: prompt.gatewayStableID)
        }) != true && ExecApprovalIdentifier.key(prompt.id).flatMap({
            heldApprovalsByID[$0]?.activeResolutionAttemptId
        }) == nil {
            // A Watch-only resolve can lose its response while the iPhone has no visible
            // prompt. Every canonical pending row must unlock its matching Watch card.
            await self.publishWatchExecApprovalPrompt(
                prompt,
                reason: "resolve_retry",
                syncSnapshots: syncSnapshots)
        }

        guard let selectedPhonePrompt else { return true }
        let selectedPromptWasResolving = visiblePromptWasResolving &&
            visiblePromptAtStart.map { ExecApprovalIdentifier.matches($0.id, selectedPhonePrompt.id) } == true &&
            visiblePromptNow.map { ExecApprovalIdentifier.matches($0.id, selectedPhonePrompt.id) } == true &&
            phoneSurfaceUnchanged
        let selectedPromptWriteIsInFlight = self.isExecApprovalResolutionWriteInFlight(
            approvalID: selectedPhonePrompt.id,
            gatewayStableID: selectedPhonePrompt.gatewayStableID)
        self.presentFetchedExecApprovalPrompt(selectedPhonePrompt, publishReason: "resolve_retry")
        if selectedPromptWasResolving, !selectedPromptWriteIsInFlight {
            self.pendingExecApprovalPromptErrorText =
                "The previous decision was not recorded. Review and try again."
        }
        return true
    }

    private func readBackWatchExecApprovals(
        _ candidates: [WatchApprovalReadbackCandidate<ExecApprovalPrompt, PersistedExecApprovalReadback>],
        gatewayStableID: String,
        reason: String,
        syncSnapshots: Bool) async -> (loadedPrompts: [ExecApprovalPrompt], isAuthoritative: Bool)
    {
        var loadedPrompts: [ExecApprovalPrompt] = []
        var isAuthoritative = true
        for candidate in candidates {
            let approvalID: String
            let persistedReadback: PersistedExecApprovalReadback?
            let fetchReason: String
            let markVisiblePromptStale: Bool
            switch candidate {
            case let .cached(prompt):
                approvalID = prompt.id
                persistedReadback = PersistedExecApprovalReadback(
                    approvalId: prompt.id,
                    gatewayStableID: prompt.gatewayStableID)
                fetchReason = reason
                markVisiblePromptStale = true
            case let .persisted(readback):
                approvalID = readback.approvalId
                persistedReadback = readback
                fetchReason = "persisted_upgrade"
                markVisiblePromptStale = false
            case let .held(approval):
                approvalID = approval.approvalId
                persistedReadback = nil
                fetchReason = reason
                markVisiblePromptStale = false
            }

            switch await self.fetchExecApprovalPrompt(
                approvalId: approvalID,
                sourceReason: fetchReason)
            {
            case let .loaded(prompt):
                self.upsertWatchExecApprovalPrompt(prompt)
                if let persistedReadback {
                    self.removePendingPersistedExecApprovalReadback(persistedReadback)
                }
                loadedPrompts.append(prompt)
            case let .terminal(terminal):
                if let persistedReadback {
                    self.removePendingPersistedExecApprovalReadback(persistedReadback)
                }
                let outcome = await self.applyCanonicalExecApprovalTerminal(
                    terminal,
                    source: .anotherReviewer,
                    gatewayStableID: gatewayStableID,
                    syncSnapshots: syncSnapshots)
                if case .failed = outcome {
                    isAuthoritative = false
                }
            case .stale:
                if let persistedReadback {
                    self.removePendingPersistedExecApprovalReadback(persistedReadback)
                }
                if markVisiblePromptStale {
                    self.markPendingExecApprovalTerminal(
                        approvalId: approvalID,
                        outcome: ExecApprovalOutcome(
                            text: "This approval is no longer available.",
                            tone: .warning))
                }
                await self.publishWatchExecApprovalExpired(
                    approvalId: approvalID,
                    gatewayStableID: gatewayStableID,
                    reason: .notFound,
                    syncSnapshots: syncSnapshots)
            case .failed:
                isAuthoritative = false
            }
        }
        return (loadedPrompts, isAuthoritative)
    }

    nonisolated static func watchExecApprovalIDsNeedingFetch(
        candidateIDs: [String],
        cachedApprovalIDs: [String]) -> [String]
    {
        let cachedIDs = Set(cachedApprovalIDs.compactMap(ExecApprovalIdentifier.key))
        var seen = Set<ExecApprovalIdentifier.Key>()
        return candidateIDs.filter { candidateID in
            guard let approvalID = ExecApprovalIdentifier.key(candidateID) else { return false }
            return seen.insert(approvalID).inserted && !cachedIDs.contains(approvalID)
        }
    }

    @discardableResult
    private func hydrateWatchExecApprovalCacheIfNeeded(
        reason: String,
        syncSnapshots: Bool = true) async -> Bool
    {
        self.pruneExpiredWatchExecApprovalPrompts()

        let approvalPushes = await pendingExecApprovalPushesForWatchRecovery()
        let missingApprovalIDs = Set(Self.watchExecApprovalIDsNeedingFetch(
            candidateIDs: approvalPushes.map(\.approvalId),
            cachedApprovalIDs: self.watchExecApprovalPromptsByID.keys.map(\.rawValue))
            .compactMap(ExecApprovalIdentifier.key))
        guard !missingApprovalIDs.isEmpty else {
            return true
        }

        var allReadbacksWereAuthoritative = true
        for push in approvalPushes
            where ExecApprovalIdentifier.key(push.approvalId).map(missingApprovalIDs.contains) == true
        {
            let approvalId = push.approvalId
            let operatorRoute: GatewayNodeSessionRoute
            switch await self.validateExecApprovalPushRoute(push, sourceReason: reason) {
            case let .validated(context):
                operatorRoute = context.route
            case .unavailable:
                allReadbacksWereAuthoritative = false
                continue
            case .mismatchedOwner:
                await self.removeWatchExecApprovalRecoveryNotification(push)
                continue
            }
            let outcome = await fetchExecApprovalPrompt(
                approvalId: approvalId,
                sourceReason: reason,
                expectedOperatorRoute: operatorRoute)
            switch outcome {
            case let .loaded(prompt):
                guard ApprovalKind(rawValue: prompt.kind ?? "") == push.kind else {
                    self.removePendingWatchExecApprovalRecoveryPush(push)
                    await ApprovalNotificationBridge.removeNotifications(
                        for: push,
                        notificationCenter: self.notificationCenter)
                    continue
                }
                self.upsertWatchExecApprovalPrompt(prompt)
            case let .terminal(terminal):
                guard terminal.kind == push.kind else {
                    self.removePendingWatchExecApprovalRecoveryPush(push)
                    await ApprovalNotificationBridge.removeNotifications(
                        for: push,
                        notificationCenter: self.notificationCenter)
                    continue
                }
                self.removePendingWatchExecApprovalRecoveryPush(push)
                await ApprovalNotificationBridge.removeNotifications(
                    for: push,
                    notificationCenter: self.notificationCenter)
                if let gatewayStableID = self.currentExecApprovalGatewayStableID() {
                    await self.publishWatchExecApprovalTerminal(
                        terminal,
                        gatewayStableID: gatewayStableID,
                        source: .gateway,
                        syncSnapshots: syncSnapshots)
                }
            case .stale:
                GatewayDiagnostics.log("watch exec approval: hydrate fetch stale id=\(approvalId)")
                self.removePendingWatchExecApprovalRecoveryPush(push)
                await ApprovalNotificationBridge.removeNotifications(
                    for: push,
                    notificationCenter: self.notificationCenter)
            case let .failed(message):
                allReadbacksWereAuthoritative = false
                self.watchExecApprovalLogger
                    .error("watch approval hydrate failed id=\(approvalId, privacy: .public)")
                self.watchExecApprovalLogger.error("watch approval hydrate reason=\(reason, privacy: .public)")
                self.watchExecApprovalLogger.error("watch approval hydrate error=\(message, privacy: .public)")
            }
        }
        return allReadbacksWereAuthoritative
    }

    private func pendingExecApprovalPushesForWatchRecovery() async -> [ApprovalNotificationPrompt] {
        var pushes = self.pendingWatchExecApprovalRecoveryPushes
        var seen = Set(pushes.compactMap(Self.execApprovalPushKey))

        let delivered = await notificationCenter.deliveredNotifications()
        for snapshot in delivered {
            guard let push = ApprovalNotificationBridge.parseRequestedPush(userInfo: snapshot.userInfo, kind: .exec),
                  let pushKey = Self.execApprovalPushKey(push),
                  seen.insert(pushKey).inserted
            else { continue }
            pushes.append(push)
            // Notification Center may be the only surviving source after relaunch.
            // Persist its owner tag so later route invalidation can remove only this alert.
            self.appendPendingWatchExecApprovalRecoveryPush(push)
        }

        return pushes
    }

    @discardableResult
    func handleWatchExecApprovalResolve(_ event: WatchExecApprovalResolveEvent) async -> Bool {
        guard let approvalID = ExecApprovalIdentifier.exact(event.approvalId) else { return true }
        guard let routedEvent = ownerScopedWatchExecApprovalEvent(
            event,
            approvalID: approvalID)
        else {
            await self.syncWatchExecApprovalSnapshot(reason: "legacy_watch_reply_rejected")
            return true
        }
        guard let currentGatewayStableID = currentExecApprovalGatewayStableID() else {
            self.enqueuePendingWatchExecApprovalResolution(routedEvent)
            return false
        }
        guard GatewayStableIdentifier.matches(
            routedEvent.gatewayStableID,
            currentGatewayStableID)
        else {
            // Watch replies can arrive after a gateway switch. Reassert the current
            // snapshot instead of allowing an old same-ID prompt to target the new gateway.
            await self.syncWatchExecApprovalSnapshot(reason: "stale_gateway_reply")
            return true
        }
        let routeGeneration = self.gatewayRouteGeneration
        var prompt: ExecApprovalPrompt
        if let cachedPrompt = ExecApprovalIdentifier.key(approvalID)
            .flatMap({ watchExecApprovalPromptsByID[$0] }),
            GatewayStableIdentifier.matches(
                cachedPrompt.gatewayStableID,
                currentGatewayStableID),
            isWatchExecApprovalPromptCurrent(cachedPrompt)
        {
            prompt = cachedPrompt
        } else {
            let readback = await self.fetchExecApprovalPrompt(
                approvalId: approvalID,
                sourceReason: "watch_resolve")
            guard self.isCurrentExecApprovalReadbackRoute(
                generation: routeGeneration,
                stableID: currentGatewayStableID)
            else {
                await self.syncWatchExecApprovalSnapshot(reason: "watch_resolve_route_changed")
                return true
            }
            switch readback {
            case let .loaded(loadedPrompt):
                guard self.isWatchExecApprovalPromptCurrent(loadedPrompt) else {
                    await self.syncWatchExecApprovalSnapshot(reason: "watch_resolve_owner_changed")
                    return true
                }
                self.upsertWatchExecApprovalPrompt(loadedPrompt)
                prompt = loadedPrompt
            case let .terminal(terminal):
                _ = await self.applyCanonicalExecApprovalTerminal(
                    terminal,
                    source: .anotherReviewer,
                    gatewayStableID: currentGatewayStableID)
                return true
            case .stale:
                await self.publishWatchExecApprovalExpired(
                    approvalId: approvalID,
                    gatewayStableID: currentGatewayStableID,
                    reason: .notFound)
                return true
            case .failed:
                // Readback never dispatched a write; retain the action for reconnect.
                self.enqueuePendingWatchExecApprovalResolution(routedEvent)
                await self.syncWatchExecApprovalSnapshot(reason: "watch_resolve_readback_failed")
                return false
            }
        }
        guard prompt.allowedDecisions.contains(routedEvent.decision.rawValue) else {
            self.markWatchResolutionAttemptResettable(routedEvent)
            let resetResolutionAttemptId = self.resettableWatchResolutionAttemptID(
                for: prompt,
                heldAttemptID: routedEvent.replyId)
            await self.publishWatchExecApprovalPrompt(
                prompt,
                reason: "resolve_retry",
                resetResolutionAttemptId: resetResolutionAttemptId)
            return true
        }
        guard let resolutionAttempt = self.beginExecApprovalResolutionAttempt(
            approvalID: prompt.id,
            gatewayStableID: prompt.gatewayStableID)
        else {
            // Serialize phone and Watch writes by exact owner + ID. The delivered Watch
            // action remains durable until the active contender releases this lease.
            self.enqueuePendingWatchExecApprovalResolution(routedEvent)
            return false
        }
        defer { self.finishExecApprovalResolutionAttempt(resolutionAttempt) }

        if self.pendingExecApprovalPrompt?.matches(
            approvalID: approvalID, gatewayStableID: prompt.gatewayStableID) == true
        {
            self.pendingExecApprovalPromptResolving = true
            self.pendingExecApprovalPromptErrorText = nil
        }
        let outcome = await resolveExecApprovalNotificationDecision(
            approvalId: approvalID,
            approvalKind: prompt.kind,
            decision: routedEvent.decision.rawValue,
            expectedGatewayStableID: prompt.gatewayStableID,
            sourceReason: "watch_resolve",
            resolutionAttempt: resolutionAttempt)
        if case let .uncertain(message) = outcome {
            // Same contract as the phone path: a gateway switch invalidates the attempt,
            // but the owner-scoped uncertainty + readback record must persist so the
            // delivered Watch decision is never silently dropped without a trace.
            self.markExecApprovalResolutionUncertain(
                approvalID: approvalID,
                gatewayStableID: prompt.gatewayStableID,
                message: message)
        }
        guard self.isActiveExecApprovalResolutionAttempt(resolutionAttempt) else { return true }
        switch outcome {
        case .resolved, .stale:
            return true
        case let .pendingRetry(message), let .failed(message):
            self.markWatchResolutionAttemptResettable(routedEvent)
            self.finishExecApprovalResolutionAttempt(resolutionAttempt)
            // A settled non-terminal attempt releases both the owner lease and any
            // re-presented phone card that was kept resolving by that lease.
            self.unlockPendingExecApprovalPromptForRetry(
                approvalID: approvalID,
                gatewayStableID: prompt.gatewayStableID,
                message: message)
            await self.republishCachedWatchExecApprovalPromptForRetry(
                approvalID: approvalID,
                heldAttemptID: routedEvent.replyId)
            return true
        case .uncertain:
            // Recorded above, before the attempt gate.
            return true
        }
    }

    /// Mirrors the phone path's settled non-terminal handling: when a lease releases
    /// with the approval still pending (or the write failed), the presented card for
    /// this exact owner becomes actionable again with the retry message.
    private func unlockPendingExecApprovalPromptForRetry(
        approvalID: String,
        gatewayStableID: String,
        message: String)
    {
        guard self.pendingExecApprovalPrompt?.matches(approvalID: approvalID, gatewayStableID: gatewayStableID) == true
        else { return }
        self.pendingExecApprovalPromptResolving = false
        self.pendingExecApprovalPromptErrorText = message
    }

    private func republishCachedWatchExecApprovalPromptForRetry(
        approvalID: String,
        heldAttemptID: String) async
    {
        guard let prompt = ExecApprovalIdentifier.key(approvalID)
            .flatMap({ self.watchExecApprovalPromptsByID[$0] })
        else { return }
        await self.publishWatchExecApprovalPrompt(
            prompt,
            reason: "resolve_retry",
            resetResolutionAttemptId: self.resettableWatchResolutionAttemptID(
                for: prompt,
                heldAttemptID: heldAttemptID))
    }

    private func ownerScopedWatchExecApprovalEvent(
        _ event: WatchExecApprovalResolveEvent,
        approvalID: String) -> WatchExecApprovalResolveEvent?
    {
        if GatewayStableIdentifier.exact(event.gatewayStableID) != nil {
            return event
        }
        guard let approvalKey = ExecApprovalIdentifier.key(approvalID),
              let prompt = watchExecApprovalPromptsByID[approvalKey]
        else { return nil }
        // A shipped Watch binary can omit the owner field. Bind only to the prompt that
        // originally supplied this approval ID; never infer ownership from a later route.
        var routedEvent = event
        routedEvent.gatewayStableID = prompt.gatewayStableID
        return routedEvent
    }

    private func enqueuePendingWatchExecApprovalResolution(_ event: WatchExecApprovalResolveEvent) {
        guard let replyID = ExactOpaqueIdentifier.key(event.replyId),
              !self.pendingWatchExecApprovalResolutions.contains(where: {
                  ExactOpaqueIdentifier.key($0.replyId) == replyID
              })
        else { return }
        // transferUserInfo is durable only until delivery. Retain the delivered action until
        // startup restores a route, while bounding malformed or replayed Watch traffic.
        self.pendingWatchExecApprovalResolutions.append(event)
        if self.pendingWatchExecApprovalResolutions.count > 32 {
            self.pendingWatchExecApprovalResolutions.removeFirst()
        }
        self.persistWatchExecApprovalBridgeState()
    }

    private func removePendingWatchExecApprovalResolution(replyID: String) {
        guard let replyKey = ExactOpaqueIdentifier.key(replyID) else { return }
        let originalCount = self.pendingWatchExecApprovalResolutions.count
        self.pendingWatchExecApprovalResolutions.removeAll {
            ExactOpaqueIdentifier.key($0.replyId) == replyKey
        }
        guard self.pendingWatchExecApprovalResolutions.count != originalCount else { return }
        self.persistWatchExecApprovalBridgeState()
    }

    private func flushPendingWatchExecApprovalResolutions() async {
        guard !self.pendingWatchExecApprovalResolutions.isEmpty,
              !self.pendingWatchExecApprovalResolutionFlushInFlight
        else { return }
        self.pendingWatchExecApprovalResolutionFlushInFlight = true
        defer { self.pendingWatchExecApprovalResolutionFlushInFlight = false }
        await self.hydrateWatchExecApprovalCacheIfNeeded(reason: "queued_watch_resolve")
        guard let currentGatewayStableID = currentExecApprovalGatewayStableID() else { return }
        let pending = self.pendingWatchExecApprovalResolutions
        var discardedMismatchedOwner = false
        for event in pending {
            guard GatewayStableIdentifier.matches(
                event.gatewayStableID,
                currentGatewayStableID)
            else {
                discardedMismatchedOwner = true
                self.removePendingWatchExecApprovalResolution(replyID: event.replyId)
                continue
            }
            let completed = await handleWatchExecApprovalResolve(event)
            if completed {
                self.removePendingWatchExecApprovalResolution(replyID: event.replyId)
            }
        }
        if discardedMismatchedOwner {
            await self.syncWatchExecApprovalSnapshot(reason: "queued_stale_gateway_reply")
        }
    }

    func handleExecApprovalRequestedRemotePush(_ push: ApprovalNotificationPrompt) async -> Bool {
        guard let approvalID = ExecApprovalIdentifier.exact(push.approvalId) else { return false }
        let operatorRoute: GatewayNodeSessionRoute
        switch await self.validateExecApprovalPushRoute(push, sourceReason: "push_request") {
        case let .validated(context):
            operatorRoute = context.route
        case .unavailable:
            // APNs delivery is one-shot. Retain the owner-tagged request until its route
            // returns so Watch recovery cannot lose an approval during a reconnect.
            self.appendPendingWatchExecApprovalRecoveryPush(push)
            return true
        case .mismatchedOwner:
            await self.removeWatchExecApprovalRecoveryNotification(push)
            return true
        }
        self.appendPendingWatchExecApprovalRecoveryPush(push)
        guard let gatewayStableID = currentExecApprovalGatewayStableID() else { return true }
        let fetchedPrompt = await fetchExecApprovalPrompt(
            approvalId: approvalID,
            sourceReason: "push_request",
            expectedOperatorRoute: operatorRoute)
        switch fetchedPrompt {
        case let .loaded(prompt):
            guard ApprovalKind(rawValue: prompt.kind ?? "") == push.kind else {
                await self.removeWatchExecApprovalRecoveryNotification(push)
                return false
            }
            self.upsertWatchExecApprovalPrompt(prompt)
            await self.publishWatchExecApprovalPrompt(prompt, reason: "push_request")
            return true
        case let .terminal(terminal):
            guard terminal.kind == push.kind else {
                await self.removeWatchExecApprovalRecoveryNotification(push)
                return false
            }
            await self.removeWatchExecApprovalRecoveryNotification(push)
            self.clearPendingExecApprovalPromptIfMatches(approvalID)
            await self.publishWatchExecApprovalTerminal(
                terminal,
                gatewayStableID: gatewayStableID,
                source: .gateway)
            return true
        case .stale:
            await self.removeWatchExecApprovalRecoveryNotification(push)
            self.clearPendingExecApprovalPromptIfMatches(approvalID)
            await self.publishWatchExecApprovalExpired(
                approvalId: approvalID,
                gatewayStableID: gatewayStableID,
                reason: .notFound,
                approvalKind: push.kind)
            return true
        case let .failed(message):
            self.watchExecApprovalLogger
                .error(
                    "watch approval push fetch failed id=\(approvalID, privacy: .public)")
            self.watchExecApprovalLogger.error("watch approval push fetch error=\(message, privacy: .public)")
            return false
        }
    }

    @discardableResult
    private func handleExecApprovalResolvedForCurrentGateway(
        approvalId: String,
        approvalKind: ApprovalKind = .exec,
        recoveryPushGatewayDeviceID: String? = nil,
        routeContext: GatewaySessionRouteContext? = nil,
        shouldContinue: @MainActor @Sendable () -> Bool = { true }) async
        -> Bool
    {
        guard let approvalID = ExecApprovalIdentifier.exact(approvalId),
              await self.canApplyExecApprovalResolvedState(
                  routeContext: routeContext,
                  shouldContinue: shouldContinue)
        else { return false }

        let currentGatewayStableID = self.currentExecApprovalGatewayStableID()
        let hadWatchPrompt = if let currentGatewayStableID,
                                let approvalKey = ExecApprovalIdentifier.key(approvalID),
                                let watchPrompt = self.watchExecApprovalPromptsByID[approvalKey]
        {
            GatewayStableIdentifier.matches(
                watchPrompt.gatewayStableID,
                currentGatewayStableID)
        } else {
            false
        }
        let hadPendingPrompt = if let currentGatewayStableID {
            self.pendingExecApprovalPrompt?.matches(
                approvalID: approvalID, gatewayStableID: currentGatewayStableID) == true
        } else {
            false
        }
        let recoveryPushes: [ApprovalNotificationPrompt] = if let recoveryPushGatewayDeviceID =
            GatewayStableIdentifier.key(recoveryPushGatewayDeviceID)
        {
            self.pendingWatchExecApprovalRecoveryPushes.filter { push in
                ExecApprovalIdentifier.matches(push.approvalId, approvalID) &&
                    push.kind == approvalKind &&
                    GatewayStableIdentifier.key(push.gatewayDeviceId) == recoveryPushGatewayDeviceID
            }
        } else {
            []
        }
        let hadPendingRecoveryID = !recoveryPushes.isEmpty
        let hadGuidancePrompt = self.pendingNotificationPermissionGuidancePrompt.map {
            ExecApprovalIdentifier.matches($0.approvalId, approvalID)
        } == true
        let hadApprovalSurface = hadWatchPrompt || hadPendingPrompt || hadPendingRecoveryID
        guard hadApprovalSurface || hadGuidancePrompt else {
            return true
        }

        guard let currentGatewayStableID else { return false }
        let readback = await self.fetchExecApprovalPrompt(
            approvalId: approvalID,
            sourceReason: "resolved_event",
            expectedOperatorRoute: routeContext?.route,
            shouldContinue: shouldContinue)
        guard await self.canApplyExecApprovalResolvedState(
            routeContext: routeContext,
            shouldContinue: shouldContinue)
        else { return false }

        let terminal: ExecApprovalTerminalResult
        switch readback {
        case let .terminal(result):
            guard result.kind == approvalKind else { return false }
            terminal = result
        case let .loaded(prompt):
            guard ApprovalKind(rawValue: prompt.kind ?? "") == approvalKind else { return false }
            // A delayed or duplicate resolved signal cannot override the canonical
            // pending row. Re-publish it and re-enable only after this readback.
            if let currentPrompt = self.pendingExecApprovalPrompt,
               !currentPrompt.matches(approvalID: prompt.id, gatewayStableID: prompt.gatewayStableID)
            {
                self.upsertWatchExecApprovalPrompt(prompt)
                await self.publishWatchExecApprovalPrompt(prompt, reason: "resolve_retry")
            } else {
                self.presentFetchedExecApprovalPrompt(prompt, publishReason: "resolve_retry")
            }
            return true
        case .stale:
            terminal = ExecApprovalTerminalResult(
                id: approvalID,
                kind: approvalKind,
                verdict: .resolvedUnknown,
                resolvedAtMs: Int64(Date().timeIntervalSince1970 * 1000))
        case let .failed(message):
            self.watchExecApprovalLogger.error(
                "approval terminal readback failed id=\(approvalID, privacy: .public)")
            self.watchExecApprovalLogger.error(
                "approval terminal readback error=\(message, privacy: .public)")
            return false
        }
        self.markPendingExecApprovalTerminal(
            terminal, source: .anotherReviewer, gatewayStableID: currentGatewayStableID)
        if hadApprovalSurface {
            await self.publishWatchExecApprovalTerminal(
                terminal,
                gatewayStableID: currentGatewayStableID,
                source: .anotherReviewer)
        }
        guard await self.canApplyExecApprovalResolvedState(
            routeContext: routeContext,
            shouldContinue: shouldContinue)
        else { return false }
        for push in recoveryPushes {
            await ApprovalNotificationBridge.removeNotifications(
                for: push,
                notificationCenter: self.notificationCenter)
            guard await self.canApplyExecApprovalResolvedState(
                routeContext: routeContext,
                shouldContinue: shouldContinue)
            else { return false }
            self.removePendingWatchExecApprovalRecoveryPush(push)
        }
        guard await self.canApplyExecApprovalResolvedState(
            routeContext: routeContext,
            shouldContinue: shouldContinue)
        else { return false }
        self.clearNotificationPermissionGuidancePromptIfMatches(approvalID)
        return true
    }

    private func canApplyExecApprovalResolvedState(
        routeContext: GatewaySessionRouteContext?,
        shouldContinue: @MainActor @Sendable () -> Bool) async -> Bool
    {
        guard shouldContinue() else { return false }
        guard let routeContext else { return true }
        return await self.isCurrentGatewaySessionRoute(
            routeContext,
            shouldContinue: shouldContinue)
    }

    func handleExecApprovalResolvedRemotePush(_ push: ApprovalNotificationPrompt) async {
        switch await self.validateExecApprovalPushRoute(push, sourceReason: "push_resolved") {
        case let .validated(context):
            let applied = await self.applyValidatedExecApprovalResolvedPush(push, context: context)
            if !applied {
                self.appendPendingExecApprovalResolvedPush(push)
            }
        case .unavailable:
            self.appendPendingExecApprovalResolvedPush(push)
            if GatewayStableIdentifier.exact(push.gatewayDeviceId) != nil {
                // The terminal push already identifies its notification owner. Remove that
                // exact alert now while retaining durable state for route-bound Watch cleanup.
                await ApprovalNotificationBridge.removeNotifications(
                    for: push,
                    notificationCenter: self.notificationCenter)
            }
        case .mismatchedOwner:
            // The payload names another gateway. Exact owner matching makes cleanup safe,
            // but it must not mutate approval state for the active gateway.
            await self.removeWatchExecApprovalRecoveryNotification(push)
            self.removePendingExecApprovalResolvedPush(push)
        }
    }

    @discardableResult
    private func applyValidatedExecApprovalResolvedPush(
        _ push: ApprovalNotificationPrompt,
        context: GatewaySessionRouteContext) async -> Bool
    {
        let routeIsCurrent: @MainActor @Sendable () -> Bool = { [weak self] in
            self?.isCurrentGatewayRoute(
                generation: context.routeGeneration,
                stableID: context.gatewayStableID) == true
        }
        guard await self.isCurrentGatewaySessionRoute(
            context,
            shouldContinue: routeIsCurrent)
        else { return false }
        guard await self.handleExecApprovalResolvedForCurrentGateway(
            approvalId: push.approvalId,
            approvalKind: push.kind,
            recoveryPushGatewayDeviceID: push.gatewayDeviceId,
            routeContext: context,
            shouldContinue: routeIsCurrent)
        else { return false }
        guard await self.isCurrentGatewaySessionRoute(
            context,
            shouldContinue: routeIsCurrent)
        else { return false }
        await ApprovalNotificationBridge.removeNotifications(
            for: push,
            notificationCenter: self.notificationCenter,
            includingLegacyOwnerless: true)
        guard await self.isCurrentGatewaySessionRoute(
            context,
            shouldContinue: routeIsCurrent)
        else { return false }
        self.removePendingWatchExecApprovalRecoveryPush(push)
        self.removePendingExecApprovalResolvedPush(push)
        return true
    }

    private func flushPendingExecApprovalResolvedPushes() async {
        guard !self.pendingExecApprovalResolvedPushes.isEmpty else { return }
        for push in self.pendingExecApprovalResolvedPushes {
            switch await self.validateExecApprovalPushRoute(
                push,
                sourceReason: "push_resolved")
            {
            case let .validated(context):
                guard await self.applyValidatedExecApprovalResolvedPush(push, context: context) else {
                    return
                }
            case .unavailable:
                return
            case .mismatchedOwner:
                await self.removeWatchExecApprovalRecoveryNotification(push)
                self.removePendingExecApprovalResolvedPush(push)
            }
        }
    }

    enum SilentPushWakeResult {
        case unhandled
        case noData
        case newData

        var handled: Bool {
            self != .unhandled
        }
    }

    func handleSilentPushWake(_ userInfo: [AnyHashable: Any]) async -> SilentPushWakeResult {
        let wakeStartedAt = Date()
        let wakeId = Self.makePushWakeAttemptID()
        guard Self.isSilentPushPayload(userInfo) else {
            self.pushWakeLogger.info("Ignored APNs payload wakeId=\(wakeId, privacy: .public): not silent push")
            return .unhandled
        }
        let pushKind = Self.openclawPushKind(userInfo)
        let receivedMessage =
            "Silent push received wakeId=\(wakeId) "
                + "kind=\(pushKind) "
                + "backgrounded=\(isBackgrounded) "
                + "reconnectAllowed=\(reconnectAllowed)"
        self.pushWakeLogger.info("\(receivedMessage, privacy: .public)")

        if let push = ApprovalNotificationBridge.parseResolvedPush(userInfo: userInfo) {
            await self.handleExecApprovalResolvedRemotePush(push)
            self.execApprovalNotificationLogger.info(
                "Handled exec approval cleanup push wakeId=\(wakeId, privacy: .public) handled=true")
            return .newData
        }

        if let push = ApprovalNotificationBridge.parseRequestedPush(userInfo: userInfo) {
            let handled = await handleExecApprovalRequestedRemotePush(push)
            if handled {
                let handledMessage =
                    "handled approval push wakeId=\(wakeId) "
                        + "id=\(push.approvalId)"
                self.execApprovalNotificationLogger
                    .info("\(handledMessage, privacy: .public)")
            }
            return handled ? .newData : .unhandled
        }

        let result = await performBackgroundAliveBeaconIfNeeded(
            wakeId: wakeId,
            trigger: .silentPush)
        let chat = await self.drainChatOutboxForBackgroundWake(wakeId: wakeId, startedAt: wakeStartedAt)
        // A throttled beacon mutates nothing and reports no data; delivered chat
        // sends and their history refresh are new data for that same wake.
        let disposition: SilentPushWakeResult = result.disposition == .noData && chat == .delivered
            ? .newData
            : result.disposition
        let outcomeMessage =
            "Silent push outcome wakeId=\(wakeId) "
                + "applied=\(result.applied) "
                + "handled=\(result.handled) "
                + "reason=\(result.reason) "
                + "chat=\(chat?.rawValue ?? "skipped") "
                + "disposition=\(disposition) "
                + "durationMs=\(max(0, Int(Date().timeIntervalSince(wakeStartedAt) * 1000)))"
        self.pushWakeLogger.info("\(outcomeMessage, privacy: .public)")
        return disposition
    }

    func handleBackgroundRefreshWake(trigger: String = "bg_app_refresh") async -> Bool {
        guard !Task.isCancelled else { return false }
        let wakeStartedAt = Date()
        let wakeId = Self.makePushWakeAttemptID()
        let normalizedTrigger = BackgroundAliveBeacon.normalizeTrigger(trigger)
        let receivedMessage =
            "Background refresh wake received wakeId=\(wakeId) "
                + "trigger=\(normalizedTrigger.rawValue) "
                + "backgrounded=\(self.isBackgrounded) "
                + "reconnectAllowed=\(self.reconnectAllowed)"
        self.pushWakeLogger.info("\(receivedMessage, privacy: .public)")
        let result = await performBackgroundAliveBeaconIfNeeded(
            wakeId: wakeId,
            trigger: normalizedTrigger)
        let chat = await self.drainChatOutboxForBackgroundWake(wakeId: wakeId, startedAt: wakeStartedAt)
        let outcomeMessage =
            "Background refresh wake outcome wakeId=\(wakeId) "
                + "applied=\(result.applied) "
                + "handled=\(result.handled) "
                + "reason=\(result.reason) "
                + "chat=\(chat?.rawValue ?? "skipped") "
                + "durationMs=\(max(0, Int(Date().timeIntervalSince(wakeStartedAt) * 1000)))"
        self.pushWakeLogger.info("\(outcomeMessage, privacy: .public)")
        return !Task.isCancelled && result.handled
    }

    /// The wake's own work only reconnects; queued chat sends flush from the
    /// reconnect events, so hold the wake open until they finish or time out.
    /// Nil when the wake skipped the wait.
    private func drainChatOutboxForBackgroundWake(
        wakeId: String,
        startedAt: Date) async -> OpenClawChatOutboxWakeDrain?
    {
        let elapsedMs = Int(Date().timeIntervalSince(startedAt) * 1000)
        let timeoutMs = min(Self.backgroundWakeChatOutboxDrainTimeoutMs, Self.backgroundWakeBudgetMs - elapsedMs)
        let skipReason: String? = if !self.isBackgrounded {
            "not_backgrounded"
        } else if Task.isCancelled {
            "cancelled"
        } else if timeoutMs <= 0 {
            "wake_budget_spent"
        } else if !self.chatPresentation.isCurrent(appModel: self) || self.chatPresentation.viewModel == nil {
            "no_chat_owner"
        } else {
            nil
        }
        guard skipReason == nil, let viewModel = self.chatPresentation.viewModel else {
            let reason = skipReason ?? ""
            self.pushWakeLogger.info(
                "Wake chat outbox skipped wakeId=\(wakeId, privacy: .public) reason=\(reason, privacy: .public)")
            return nil
        }
        // The beacon only waits for the node session; the operator session can lag it.
        // Without the node session the wake did not reach the Gateway, so do not wait.
        let result = await viewModel.drainOutboxForBackgroundWake(timeoutMs: timeoutMs) { [weak self] remainingMs in
            guard let self, self.gatewayConnected else { return false }
            if self.operatorConnected { return true }
            return await self.waitForGatewayConnection(timeoutMs: remainingMs, pollMs: 250, owner: .operator)
        }
        self.pushWakeLogger.info(
            "Wake chat outbox wakeId=\(wakeId, privacy: .public) result=\(result.rawValue, privacy: .public)")
        return result
    }

    func handleSignificantLocationWakeIfNeeded() async {
        let wakeId = Self.makePushWakeAttemptID()
        let now = Date()
        let throttleWindowSeconds: TimeInterval = 180

        if self.gatewayConnected {
            self.locationWakeLogger.info(
                "Location wake no-op wakeId=\(wakeId, privacy: .public): already connected")
            return
        }
        if let last = lastSignificantLocationWakeAt,
           now.timeIntervalSince(last) < throttleWindowSeconds
        {
            let throttledMessage =
                "Location wake throttled wakeId=\(wakeId) "
                    + "elapsedSec=\(now.timeIntervalSince(last))"
            self.locationWakeLogger.info("\(throttledMessage, privacy: .public)")
            return
        }
        self.lastSignificantLocationWakeAt = now

        let beginMessage =
            "Location wake begin wakeId=\(wakeId) "
                + "backgrounded=\(isBackgrounded) "
                + "reconnectAllowed=\(reconnectAllowed)"
        self.locationWakeLogger.info("\(beginMessage, privacy: .public)")
        let result = await performBackgroundAliveBeaconIfNeeded(
            wakeId: wakeId,
            trigger: .significantLocation)
        let triggerMessage =
            "Location wake trigger wakeId=\(wakeId) "
                + "applied=\(result.applied) "
                + "handled=\(result.handled) "
                + "reason=\(result.reason) "
                + "durationMs=\(result.durationMs)"
        self.locationWakeLogger.info("\(triggerMessage, privacy: .public)")

        guard result.applied else { return }
        let connected = await waitForGatewayConnection(timeoutMs: 5000, pollMs: 250)
        self.locationWakeLogger.info(
            "Location wake post-check wakeId=\(wakeId, privacy: .public) connected=\(connected, privacy: .public)")
    }

    var hasAPNsDeviceToken: Bool {
        self.apnsDeviceTokenHex?.isEmpty == false
    }

    /// Submission is not proof of delivery or Gateway acceptance.
    var hasSubmittedNotificationRegistration: Bool {
        guard self.gatewayConnected,
              let token = apnsDeviceTokenHex,
              !token.isEmpty
        else { return false }
        let stableID = self.activeGatewayConnectConfig?.effectiveStableID ?? self.connectedGatewayID ?? ""
        return !Self.shouldPublishDirectAPNsRegistration(
            token: token,
            gatewayStableID: stableID,
            lastToken: self.apnsLastRegisteredTokenHex,
            lastGatewayStableID: self.apnsLastRegisteredGatewayStableID)
    }

    func handleAgentFinishedTap(_ completion: AgentFinishedNotification) {
        guard AgentFinishedNotification.enabled else { return }
        self.pendingCompletion = completion
        Task { await self.openPendingCompletion() }
    }

    private func openPendingCompletion() async {
        guard let completion = self.pendingCompletion, self.operatorConnected,
              self.chatSessionRoutingRestoreTask == nil,
              let route = await self.operatorGateway.currentRoute(),
              self.pendingCompletion == completion
        else { return }
        let requestID = self.openChatRequestID
        let generation = self.operatorAuthorityGeneration
        defer {
            if self.pendingCompletion == completion { self.pendingCompletion = nil }
        }
        do {
            let identity = try await self.fetchPushRelayGatewayIdentity(ifCurrentRoute: route)
            guard identity.deviceId == completion.gatewayDeviceID else { return }
            let data = try await self.operatorGateway.request(
                method: "sessions.resolve",
                paramsJSON: completion.lookupJSON,
                timeoutSeconds: 8,
                ifCurrentRoute: route)
            guard let key = AgentFinishedNotification.resolvedKey(data),
                  await self.operatorGateway.currentRoute() == route,
                  self.operatorAuthorityGeneration == generation,
                  self.openChatRequestID == requestID,
                  self.pendingCompletion == completion, AgentFinishedNotification.enabled
            else { return }
            self.openChat(sessionKey: key)
        } catch {
            self.pushWakeLogger.debug("Agent finished: conversation unavailable")
        }
    }

    func retryNotificationRegistration(
        shouldContinue: @escaping @MainActor @Sendable () -> Bool) async
    {
        self.pushWakeLogger.info(
            "Notification registration retry token=\(self.hasAPNsDeviceToken, privacy: .public)")
        await self.registerAPNsTokenIfNeeded(shouldContinue: shouldContinue)
        #if DEBUG
        if NotificationDeliveryInputs.fixtureEnabled, self.hasAPNsDeviceToken {
            NotificationDeliveryInputs.fixtureSubmitted = true
        }
        #endif
        let submitted = self.hasSubmittedNotificationRegistration
        self.pushWakeLogger.info("Notification registration retry done submitted=\(submitted, privacy: .public)")
    }

    func updateAPNsDeviceToken(_ tokenData: Data) {
        let tokenHex = tokenData.map { String(format: "%02x", $0) }.joined()
        guard !tokenHex.isEmpty else { return }
        #if DEBUG
        if NotificationDeliveryInputs.dropsLaunchToken, !NotificationDeliveryInputs.tokenRequestedAgain {
            self.pushWakeLogger.info("APNs token dropped by screenshot fixture")
            return
        }
        #endif
        self.pushWakeLogger.info("APNs token received")
        self.apnsDeviceTokenHex = tokenHex
        UserDefaults.standard.set(tokenHex, forKey: Self.apnsDeviceTokenUserDefaultsKey)
        Task { [weak self] in
            await self?.registerAPNsTokenIfNeeded()
        }
    }

    private func revokeCompletionAlerts(shouldContinue: @MainActor @Sendable () -> Bool) async {
        self.apnsRegistrationReceipt = nil
        if !NotificationServingPreference.isEnabled() {
            self.apnsLastRegisteredTokenHex = nil
            self.apnsLastRegisteredGatewayStableID = nil
        }
        self.completionConfirmationPending = true
        guard self.gatewayConnected, let route = await self.nodeGateway.currentRoute(),
              await self.nodeGateway.supportsServerCapability(.iosAgentFinished, ifCurrentRoute: route) == true,
              shouldContinue(), AgentFinishedNotification.preference == false
        else { return }
        let result = try? await self.nodeGateway.requestEventResult(
            event: "push.apns.register",
            payloadJSON: PushRegistrationReceipt.revokeOnlyPayload,
            ifCurrentRoute: route)
        guard await self.nodeGateway.currentRoute() == route,
              shouldContinue(), AgentFinishedNotification.preference == false,
              let receipt = PushRegistrationReceipt.revocation(result)
        else { return }
        self.apnsRegistrationReceipt = receipt
        self.completionConfirmationPending = false
    }

    private func registerAPNsTokenIfNeeded(
        shouldContinue: @MainActor @Sendable () -> Bool = { true }) async
    {
        guard shouldContinue() else { return }
        let preference = AgentFinishedNotification.preference
        if preference == false,
           !NotificationServingPreference.isEnabled() || self.apnsRegistrationReceipt?.agentFinished != false
        {
            await self.revokeCompletionAlerts(shouldContinue: shouldContinue)
            guard shouldContinue(), NotificationServingPreference.isEnabled(),
                  AgentFinishedNotification.preference == false, !self.hasSubmittedNotificationRegistration
            else { return }
        } else if preference == true {
            self.completionConfirmationPending = self.apnsRegistrationReceipt?.agentFinished != true ||
                !self.hasSubmittedNotificationRegistration
        }
        await self.publishNotificationRegistration(agentFinished: preference == true, shouldContinue: shouldContinue)
    }

    private func publishNotificationRegistration(
        agentFinished: Bool,
        shouldContinue: @MainActor @Sendable () -> Bool) async
    {
        let generation = self.gatewayRouteGeneration
        let authority = self.operatorAuthorityGeneration
        let usesRelayTransport = await pushRegistrationManager.usesRelayTransport
        guard shouldContinue() else { return }
        guard self.gatewayConnected else {
            if usesRelayTransport {
                GatewayDiagnostics.pushRelay.skipped("gateway_offline")
            }
            return
        }
        guard let token = apnsDeviceTokenHex?.trimmingCharacters(in: .whitespacesAndNewlines),
              !token.isEmpty
        else {
            if usesRelayTransport {
                GatewayDiagnostics.pushRelay.skipped("missing_apns_token")
            }
            return
        }
        let gatewayStableID = self.activeGatewayConnectConfig?.effectiveStableID
            ?? self.connectedGatewayID
            ?? ""
        func needsSubmission() -> Bool {
            usesRelayTransport || self.apnsRegistrationReceipt?.covers(agentFinished: agentFinished) != true || Self
                .shouldPublishDirectAPNsRegistration(
                    token: token,
                    gatewayStableID: gatewayStableID,
                    lastToken: self.apnsLastRegisteredTokenHex,
                    lastGatewayStableID: self.apnsLastRegisteredGatewayStableID)
        }
        @MainActor func sameOwner() -> Bool {
            shouldContinue() && self.gatewayConnected && self.gatewayRouteGeneration == generation &&
                self.apnsDeviceTokenHex == token && NotificationServingPreference.isEnabled() &&
                AgentFinishedNotification.enabled == agentFinished &&
                (!usesRelayTransport || (self.operatorConnected && self.operatorAuthorityGeneration == authority &&
                        PushEnrollmentConsent.disclosureAccepted))
        }
        guard needsSubmission() else { return }
        guard !usesRelayTransport || self.operatorConnected else {
            GatewayDiagnostics.pushRelay.skipped("operator_offline")
            return
        }
        guard let nodeRoute = await nodeGateway.currentRoute(),
              shouldContinue(), self.gatewayRouteGeneration == generation,
              await self.canPublishAPNsRegistration(usesRelayTransport: usesRelayTransport)
        else { return }
        // The system settings read yields; stale or now-redundant attempts must not publish.
        guard shouldContinue(),
              await self.nodeGateway.currentRoute() == nodeRoute,
              sameOwner(), needsSubmission()
        else { return }
        guard let topic = Bundle.main.bundleIdentifier?.trimmingCharacters(in: .whitespacesAndNewlines),
              !topic.isEmpty
        else {
            if usesRelayTransport {
                GatewayDiagnostics.pushRelay.skipped("missing_topic")
            }
            return
        }

        let key = RelayPublicationKey(
            route: nodeRoute,
            generation: generation,
            authority: authority,
            token: token,
            agentFinished: agentFinished)
        let attemptID = UUID()
        if usesRelayTransport {
            guard self.relayPublication?.key != key else { return }
            self.relayPublication = (key, attemptID)
        }
        defer {
            if usesRelayTransport, self.relayPublication?.id == attemptID { self.relayPublication = nil }
        }
        @MainActor func current() -> Bool {
            sameOwner() && (!usesRelayTransport || self.relayPublication?.id == attemptID)
        }

        do {
            try await self.submitNotificationRegistration(
                key,
                topic: topic,
                gatewayStableID: gatewayStableID,
                usesRelayTransport: usesRelayTransport,
                current: current)
        } catch {
            guard current(), !(error is CancellationError) else { return }
            self.pushWakeLogger.error(
                "APNs registration publish failed: \(error.localizedDescription, privacy: .public)")
            if usesRelayTransport {
                GatewayDiagnostics.pushRelay.failed("registration", error: error)
            }
        }
    }

    private func submitNotificationRegistration(
        _ key: RelayPublicationKey,
        topic: String,
        gatewayStableID: String,
        usesRelayTransport: Bool,
        current: @MainActor @Sendable () -> Bool) async throws
    {
        let operatorRoute = usesRelayTransport ? await self.operatorGateway.currentRoute() : nil
        @MainActor @Sendable func admitted() async -> Bool {
            guard current() else { return false }
            guard usesRelayTransport else { return true }
            guard let operatorRoute, await self.canPublishAPNsRegistration(),
                  await self.nodeGateway.currentRoute() == key.route,
                  await self.operatorGateway.currentRoute() == operatorRoute
            else { return false }
            return current()
        }
        let gatewayIdentity: PushRelayGatewayIdentity?
        if usesRelayTransport {
            guard let operatorRoute, current() else { return }
            gatewayIdentity = try await self.fetchPushRelayGatewayIdentity(ifCurrentRoute: operatorRoute)
        } else {
            gatewayIdentity = nil
        }
        guard current() else { return }
        func makePayload(replacing rejected: String? = nil) async throws -> String {
            try await self.pushRegistrationManager.makeGatewayRegistrationPayload(
                apnsTokenHex: key.token,
                topic: topic,
                gatewayIdentity: gatewayIdentity,
                agentFinished: key.agentFinished,
                replacing: rejected,
                isCurrent: admitted)
        }
        let payload = try await makePayload()
        guard let supportsPreference = await self.nodeGateway.supportsServerCapability(
            .iosAgentFinished,
            ifCurrentRoute: key.route), current()
        else { return }
        self.apnsRegistrationReceipt = nil
        let result = try await RelayRegistrationPublication
            .publish(payload, usesRelay: usesRelayTransport) { json in
                guard await admitted() else { throw CancellationError() }
                let reply = try await self.nodeGateway.requestEventResult(
                    event: "push.apns.register",
                    payloadJSON: json,
                    ifCurrentRoute: key.route)
                guard await self.nodeGateway.currentRoute() == key.route,
                      current() else { throw CancellationError() }
                return reply
            } renew: { rejected in
                try await makePayload(replacing: rejected)
            } onStale: {
                self.apnsLastRegisteredTokenHex = nil
                self.apnsLastRegisteredGatewayStableID = nil
                self.completionConfirmationPending = key.agentFinished
            }
        guard current(), let receipt = PushRegistrationReceipt(
            result: result,
            supportsPreference: supportsPreference,
            agentFinished: key.agentFinished)
        else { return }
        self.apnsRegistrationReceipt = receipt
        self.completionConfirmationPending = false
        self.apnsLastRegisteredTokenHex = key.token
        self.apnsLastRegisteredGatewayStableID = gatewayStableID
        if usesRelayTransport {
            GatewayDiagnostics.pushRelay.stage("gateway registration event published")
        }
    }

    func canPublishAPNsRegistration(usesRelayTransport: Bool = true) async -> Bool {
        if usesRelayTransport, !PushEnrollmentConsent.disclosureAccepted {
            GatewayDiagnostics.pushRelay.skipped("enrollment_disclosure_not_accepted")
            return false
        }
        guard NotificationServingPreference.isEnabled() else {
            if usesRelayTransport {
                GatewayDiagnostics.pushRelay.skipped("notification_serving_disabled")
            }
            return false
        }
        let status = await notificationAuthorizationStatus()
        guard status.allowsNotifications else {
            if usesRelayTransport {
                GatewayDiagnostics.pushRelay.skipped("notifications_not_authorized")
            }
            return false
        }
        return true
    }

    nonisolated static func shouldPublishDirectAPNsRegistration(
        token: String,
        gatewayStableID: String,
        lastToken: String?,
        lastGatewayStableID: String?) -> Bool
    {
        token != lastToken || !GatewayStableIdentifier.matches(gatewayStableID, lastGatewayStableID)
    }

    private func fetchPushRelayGatewayIdentity(
        ifCurrentRoute expectedRoute: GatewayNodeSessionRoute? = nil) async throws -> PushRelayGatewayIdentity
    {
        let response = try await operatorGateway.request(
            method: "gateway.identity.get",
            paramsJSON: "{}",
            timeoutSeconds: 8,
            ifCurrentRoute: expectedRoute)
        if let expectedRoute,
           await self.operatorGateway.currentRoute() != expectedRoute
        {
            throw PushRelayError.relayMisconfigured("Gateway identity route changed during readback")
        }
        return try Self.decodePushRelayGatewayIdentity(response)
    }

    private nonisolated static func decodePushRelayGatewayIdentity(
        _ response: Data) throws -> PushRelayGatewayIdentity
    {
        let decoded = try JSONDecoder().decode(PushRelayGatewayIdentity.self, from: response)
        let deviceId = GatewayStableIdentifier.exact(decoded.deviceId)
        let publicKey = decoded.publicKey.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let deviceId, !publicKey.isEmpty else {
            throw PushRelayError.relayMisconfigured("Gateway identity response missing required fields")
        }
        return PushRelayGatewayIdentity(deviceId: deviceId, publicKey: publicKey)
    }

    private static func isSilentPushPayload(_ userInfo: [AnyHashable: Any]) -> Bool {
        let aps = userInfo["aps"] as? [AnyHashable: Any]
        return Self.hasContentAvailable(aps?["content-available"])
    }

    private static func hasContentAvailable(_ value: Any?) -> Bool {
        if let number = value as? NSNumber {
            return number.intValue == 1
        }
        if let text = value as? String {
            return text.trimmingCharacters(in: .whitespacesAndNewlines) == "1"
        }
        return false
    }

    private static func makePushWakeAttemptID() -> String {
        let raw = UUID().uuidString.replacingOccurrences(of: "-", with: "")
        return String(raw.prefix(8))
    }

    private static func openclawPushKind(_ userInfo: [AnyHashable: Any]) -> String {
        let payload = userInfo["openclaw"] as? [AnyHashable: Any]
        return Self.trimmedOrNil(payload?["kind"] as? String) ?? "unknown"
    }

    func presentExecApprovalNotificationPrompt(
        _ prompt: ApprovalNotificationPrompt,
        shouldContinue: @MainActor @Sendable () -> Bool = { true }) async
    {
        guard shouldContinue(), let approvalId = ExecApprovalIdentifier.exact(prompt.approvalId) else { return }
        let operatorRoute: GatewayNodeSessionRoute
        let gatewayID: String
        switch await self.validateExecApprovalPushRoute(
            prompt,
            sourceReason: "notification_action",
            shouldContinue: shouldContinue)
        {
        case let .validated(context):
            operatorRoute = context.route
            gatewayID = context.gatewayStableID
        case .unavailable:
            guard shouldContinue() else { return }
            self.appendPendingWatchExecApprovalRecoveryPush(prompt)
            return
        case .mismatchedOwner:
            await self.removeWatchExecApprovalRecoveryNotification(prompt)
            return
        }
        self.appendPendingWatchExecApprovalRecoveryPush(prompt)
        await self.presentExecApprovalPrompt(
            approvalId: approvalId,
            notificationPush: prompt,
            expectedOperatorRoute: operatorRoute,
            shouldContinue: shouldContinue)
        guard shouldContinue(),
              self.pendingExecApprovalPrompt?.matches(approvalID: approvalId, gatewayStableID: gatewayID) == true,
              let key = Self.execApprovalInboxKey(self.pendingExecApprovalPrompt)
        else { return }
        if let item = self.execApprovalInboxPromptsByKey[key],
           let source = self.currentApprovalSource(for: item),
           let sessionKey = source.sessionKey,
           ChatSessionSidebarModel.isSessionInActiveAgentScope(
               key: sessionKey, agentID: source.agentID ?? item.agentId, activeAgentID: self.chatAgentId)
        {
            self.openChat(sessionKey: sessionKey)
        } else {
            self.approvalInboxNavigationRequestID &+= 1
        }
    }

    func presentExecApprovalGatewayEventPrompt(
        approvalId: String,
        expectedOperatorRoute: GatewayNodeSessionRoute? = nil,
        shouldContinue: @MainActor @Sendable () -> Bool = { true }) async
    {
        await self.presentExecApprovalPrompt(
            approvalId: approvalId,
            notificationPush: nil,
            expectedOperatorRoute: expectedOperatorRoute,
            shouldContinue: shouldContinue)
    }

    private func presentExecApprovalPrompt(
        approvalId: String,
        notificationPush: ApprovalNotificationPrompt?,
        expectedOperatorRoute: GatewayNodeSessionRoute?,
        attentionSource: ApprovalAttentionSource? = nil,
        shouldContinue: @MainActor @Sendable () -> Bool) async
    {
        guard shouldContinue(), ExecApprovalIdentifier.exact(approvalId) != nil else { return }
        let persistedReadback = self.currentExecApprovalGatewayStableID().map {
            PersistedExecApprovalReadback(
                approvalId: approvalId,
                gatewayStableID: $0)
        }

        self.pendingExecApprovalPromptRequestGeneration &+= 1
        let requestGeneration = self.pendingExecApprovalPromptRequestGeneration
        let visiblePromptAtStart = self.pendingExecApprovalPrompt
        let surfaceGenerationAtStart = self.pendingExecApprovalPromptSurfaceGeneration
        if self.canMutatePendingExecApprovalPromptState(for: approvalId) {
            self.pendingExecApprovalPromptResolving = true
            self.pendingExecApprovalPromptErrorText = nil
            self.pendingExecApprovalPromptOutcome = nil
        }

        let fetchedPrompt = await fetchExecApprovalPrompt(
            approvalId: approvalId,
            expectedOperatorRoute: expectedOperatorRoute,
            shouldContinue: shouldContinue)
        guard shouldContinue(), self.pendingExecApprovalPromptRequestGeneration == requestGeneration else {
            if self.pendingExecApprovalPromptRequestGeneration == requestGeneration,
               self.canMutatePendingExecApprovalPromptState(for: approvalId)
            {
                self.pendingExecApprovalPromptResolving = false
            }
            return
        }
        if self.canMutatePendingExecApprovalPromptState(for: approvalId) {
            self.pendingExecApprovalPromptResolving = false
        }
        switch fetchedPrompt {
        case var .loaded(fetchedPrompt):
            fetchedPrompt.attentionSource = attentionSource
            if let notificationPush,
               ApprovalKind(rawValue: fetchedPrompt.kind ?? "") != notificationPush.kind
            {
                await self.removeWatchExecApprovalRecoveryNotification(notificationPush)
                return
            }
            if let persistedReadback {
                self.removePendingPersistedExecApprovalReadback(persistedReadback)
            }
            let visiblePromptNow = self.pendingExecApprovalPrompt
            let phoneSurfaceUnchanged = self.pendingExecApprovalPromptSurfaceGeneration == surfaceGenerationAtStart
            // A notification tap explicitly selects a review surface. Passive events may
            // warm Watch state, but must not replace another visible phone approval.
            let explicitlySelectedFromNotification = notificationPush != nil
            let canPresentLoadedPrompt = phoneSurfaceUnchanged &&
                (explicitlySelectedFromNotification ||
                    visiblePromptNow.map { ExecApprovalIdentifier.matches($0.id, approvalId) } == true ||
                    (visiblePromptAtStart == nil && visiblePromptNow == nil))
            if canPresentLoadedPrompt {
                self.presentFetchedExecApprovalPrompt(fetchedPrompt)
            } else {
                self.upsertWatchExecApprovalPrompt(fetchedPrompt)
                await self.publishWatchExecApprovalPrompt(fetchedPrompt, reason: "present_prompt")
            }
        case .terminal, .stale:
            if case let .terminal(terminal) = fetchedPrompt,
               let notificationPush, terminal.kind != notificationPush.kind
            {
                await self.removeWatchExecApprovalRecoveryNotification(notificationPush)
                return
            }
            if let persistedReadback {
                self.removePendingPersistedExecApprovalReadback(persistedReadback)
            }
            if let notificationPush {
                await self.removeWatchExecApprovalRecoveryNotification(notificationPush)
            }
            self.clearPendingExecApprovalPromptIfMatches(approvalId)
            guard let gatewayStableID = currentExecApprovalGatewayStableID() else { return }
            if case let .terminal(terminal) = fetchedPrompt {
                await self.publishWatchExecApprovalTerminal(
                    terminal,
                    gatewayStableID: gatewayStableID,
                    source: .gateway)
            } else {
                await self.publishWatchExecApprovalExpired(
                    approvalId: approvalId,
                    gatewayStableID: gatewayStableID,
                    reason: .notFound,
                    approvalKind: notificationPush?.kind ?? .exec)
            }
        case let .failed(message):
            self.execApprovalNotificationLogger
                .error("approval prompt fetch failed id=\(approvalId, privacy: .public)")
            self.execApprovalNotificationLogger.error("approval prompt fetch reason=\(message, privacy: .public)")
        }
    }

    private func canMutatePendingExecApprovalPromptState(for approvalId: String) -> Bool {
        guard let prompt = self.pendingExecApprovalPrompt else { return true }
        return ExecApprovalIdentifier.matches(prompt.id, approvalId)
    }

    private enum ExecApprovalPromptFetchOutcome {
        case loaded(ExecApprovalPrompt)
        case terminal(ExecApprovalTerminalResult)
        case stale
        case failed(message: String)
    }

    private func presentFetchedExecApprovalPrompt(
        _ prompt: ExecApprovalPrompt,
        publishReason: String = "present_prompt")
    {
        guard self.isExecApprovalPromptCurrent(prompt),
              let inboxKey = Self.execApprovalInboxKey(prompt),
              self.terminalExecApprovals[inboxKey] == nil
        else { return }
        let uncertainResolutionMessage = self.execApprovalUncertainties[inboxKey]?.message
        // Attempt presence, not writeInFlight: resolution paths settle the write before
        // awaiting readback classification, and taps stay fenced until the lease drops.
        let preserveActiveResolution = uncertainResolutionMessage != nil || self.hasActiveExecApprovalResolutionAttempt(
            approvalID: prompt.id,
            gatewayStableID: prompt.gatewayStableID)
        self.pendingExecApprovalPromptSurfaceGeneration &+= 1
        self.dismissedExecApprovalPresentationKeys.remove(inboxKey)
        self.pendingExecApprovalPrompt = prompt
        if let uncertainResolutionMessage {
            self.pendingExecApprovalPromptResolving = true
            self.pendingExecApprovalPromptErrorText = uncertainResolutionMessage
            self.pendingExecApprovalPromptOutcome = nil
        } else if preserveActiveResolution {
            // Re-presenting while the owner write fence is held (e.g. after a gateway
            // round-trip cleared the surface flags) must render as resolving, or the
            // card would look actionable while the fence rejects new attempts.
            self.pendingExecApprovalPromptResolving = true
        } else {
            self.pendingExecApprovalPromptResolving = false
            self.pendingExecApprovalPromptErrorText = nil
            self.pendingExecApprovalPromptOutcome = nil
        }
        self.upsertWatchExecApprovalPrompt(prompt)
        Task { @MainActor [weak self] in
            await self?.publishWatchExecApprovalPrompt(prompt, reason: publishReason)
        }
    }

    private static func makeExecApprovalPrompt(
        from snapshot: PendingApprovalSnapshot,
        expectedApprovalID: String,
        gatewayStableID: String) -> ExecApprovalPrompt?
    {
        guard ExecApprovalIdentifier.matches(snapshot.id, expectedApprovalID),
              !snapshot.urlpath.isEmpty,
              snapshot.createdatms >= 0,
              snapshot.expiresatms >= 0,
              self.approvalKind(from: snapshot.presentation) != nil
        else {
            return nil
        }
        var prompt = switch snapshot.presentation {
        case let .exec(presentation):
            ExecApprovalPrompt(
                id: snapshot.id,
                kind: presentation.kind,
                gatewayStableID: gatewayStableID,
                commandText: presentation.commandtext,
                commandPreview: self.approvalPresentationString(presentation.commandpreview),
                warningText: self.approvalPresentationString(presentation.warningtext),
                allowedDecisions: presentation.alloweddecisions.map(\.rawValue),
                host: self.approvalPresentationString(presentation.host),
                nodeId: self.approvalPresentationString(presentation.nodeid),
                agentId: self.approvalPresentationString(presentation.agentid),
                expiresAtMs: Int64(snapshot.expiresatms),
                scope: presentation.scope.map { ExecApprovalScope($0, execCommand: presentation.commandtext) })
        case let .plugin(presentation):
            ExecApprovalPrompt(
                id: snapshot.id,
                kind: presentation.kind,
                gatewayStableID: gatewayStableID,
                commandText: presentation.title,
                allowedDecisions: presentation.alloweddecisions.map(\.rawValue),
                agentId: self.approvalPresentationString(presentation.agentid),
                expiresAtMs: Int64(snapshot.expiresatms),
                descriptionText: presentation.description,
                detailText: presentation.detail,
                pluginId: self.approvalPresentationString(presentation.pluginid),
                toolName: self.approvalPresentationString(presentation.toolname),
                pluginSeverity: presentation.severity.rawValue,
                scope: presentation.scope.flatMap { ExecApprovalScope($0) })
        case let .systemAgent(presentation):
            ExecApprovalPrompt(
                id: snapshot.id,
                kind: presentation.kind,
                gatewayStableID: gatewayStableID,
                commandText: presentation.title,
                allowedDecisions: presentation.alloweddecisions.compactMap { $0.value as? String },
                agentId: self.approvalPresentationString(presentation.agentid),
                expiresAtMs: Int64(snapshot.expiresatms),
                descriptionText: presentation.description)
        }
        prompt.createdAtMs = Double(snapshot.createdatms)
        return self.makeExecApprovalPrompt(prompt)
    }

    private static func makeExecApprovalPrompt(
        from result: LegacyExecApprovalGetResult,
        expectedApprovalID: String,
        gatewayStableID: String) -> ExecApprovalPrompt?
    {
        guard ExecApprovalIdentifier.matches(result.id, expectedApprovalID) else { return nil }
        return self.makeExecApprovalPrompt(ExecApprovalPrompt(
            id: result.id,
            kind: ApprovalKind.exec.rawValue,
            gatewayStableID: gatewayStableID,
            commandText: result.commandText,
            commandPreview: result.commandPreview,
            warningText: result.warningText,
            allowedDecisions: result.allowedDecisions,
            host: result.host,
            nodeId: result.nodeId,
            agentId: result.agentId,
            expiresAtMs: result.expiresAtMs))
    }

    private static func makeExecApprovalPrompt(_ input: ExecApprovalPrompt) -> ExecApprovalPrompt? {
        guard ExecApprovalIdentifier.exact(input.id) != nil else { return nil }
        let approvalKind = input.kind ?? ""
        let normalizedCommandText = input.commandText.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let kind = ApprovalKind(rawValue: approvalKind),
              !normalizedCommandText.isEmpty,
              GatewayStableIdentifier.exact(input.gatewayStableID) != nil
        else {
            return nil
        }
        let decisions = input.allowedDecisions
        guard decisions.count == Set(decisions).count,
              decisions.allSatisfy({ ApprovalDecision(rawValue: $0) != nil }),
              kind == .systemAgent ? decisions == ["allow-once", "deny"] : decisions
                  .contains(ApprovalDecision.deny.rawValue)
        else {
            return nil
        }
        var prompt = input
        prompt.commandText = normalizedCommandText
        for keyPath in [
            \ExecApprovalPrompt.commandPreview, \.warningText, \.host, \.nodeId, \.agentId,
            \.descriptionText, \.pluginId, \.toolName, \.pluginSeverity,
        ] {
            prompt[keyPath: keyPath] = self.trimmedOrNil(prompt[keyPath: keyPath])
        }
        return prompt
    }

    private static func approvalPresentationString(_ value: AnyCodable?) -> String? {
        self.trimmedOrNil(value?.value as? String)
    }

    private static func isValidOptionalApprovalPresentationString(
        _ value: AnyCodable?,
        requiresNonEmpty: Bool = false) -> Bool
    {
        guard let value else { return true }
        if value.value is NSNull { return true }
        guard let text = value.value as? String else { return false }
        return !requiresNonEmpty || !text.isEmpty
    }

    private static func approvalKind(
        from presentation: ApprovalPresentation,
        terminalDecision: String? = nil) -> ApprovalKind?
    {
        let kind: ApprovalKind
        let decisions: [ApprovalDecision]
        let nonEmptyFields: [AnyCodable?]
        switch presentation {
        case let .exec(value):
            guard value.kind == ApprovalKind.exec.rawValue,
                  !value.commandtext.isEmpty,
                  [value.commandpreview, value.warningtext, value.host].allSatisfy({
                      self.isValidOptionalApprovalPresentationString($0)
                  })
            else { return nil }
            kind = .exec
            decisions = value.alloweddecisions
            nonEmptyFields = [value.nodeid, value.agentid]
        case let .plugin(value):
            guard value.kind == ApprovalKind.plugin.rawValue,
                  self.trimmedOrNil(value.title) != nil,
                  self.trimmedOrNil(value.description) != nil
            else { return nil }
            kind = .plugin
            decisions = value.alloweddecisions
            nonEmptyFields = [value.pluginid, value.toolname, value.agentid]
        case let .systemAgent(value):
            // The generated Swift tuple is [AnyCodable]; the wire contract is exactly allow-once, deny.
            guard value.kind == ApprovalKind.systemAgent.rawValue,
                  value.alloweddecisions.map({ $0.value as? String }) == ["allow-once", "deny"],
                  self.trimmedOrNil(value.title) != nil, self.trimmedOrNil(value.description) != nil,
                  self.isValidOptionalApprovalPresentationString(value.agentid),
                  terminalDecision.map({ ["allow-once", "deny"].contains($0) }) != false
            else { return nil }
            return .systemAgent
        }
        let rawDecisions = decisions.map(\.rawValue)
        guard rawDecisions.count == Set(rawDecisions).count,
              rawDecisions.contains(ApprovalDecision.deny.rawValue),
              terminalDecision.map(rawDecisions.contains) != false,
              nonEmptyFields.allSatisfy({ self.isValidOptionalApprovalPresentationString($0, requiresNonEmpty: true) })
        else { return nil }
        return kind
    }

    private static func makeExecApprovalTerminalResult(
        fields: some ExecApprovalTerminalSnapshot,
        expectedApprovalID: String,
        verdict: ExecApprovalTerminalVerdict) -> ExecApprovalTerminalResult?
    {
        guard ExecApprovalIdentifier.matches(fields.id, expectedApprovalID),
              !fields.urlpath.isEmpty,
              fields.createdatms >= 0,
              fields.expiresatms >= 0,
              fields.resolvedatms >= 0,
              let approvalKind = self.approvalKind(
                  from: fields.presentation,
                  terminalDecision: verdict.decision)
        else {
            return nil
        }
        return ExecApprovalTerminalResult(
            id: fields.id,
            kind: approvalKind,
            verdict: verdict,
            resolvedAtMs: Int64(fields.resolvedatms))
    }

    private static func makeExecApprovalTerminalResult(
        from snapshot: TerminalApprovalSnapshot,
        expectedApprovalID: String) -> ExecApprovalTerminalResult?
    {
        switch snapshot {
        case let .allowed(value):
            let verdict: ExecApprovalTerminalVerdict = switch value.decision {
            case .allowOnce: .decided(.allowOnce)
            case .allowAlways: .decided(.allowAlways)
            }
            return self.makeExecApprovalTerminalResult(
                fields: value,
                expectedApprovalID: expectedApprovalID,
                verdict: verdict)
        case let .denied(value):
            guard value.decision == ApprovalDecision.deny.rawValue else { return nil }
            return self.makeExecApprovalTerminalResult(
                fields: value,
                expectedApprovalID: expectedApprovalID,
                verdict: .decided(.deny))
        case let .expired(value):
            return self.makeExecApprovalTerminalResult(
                fields: value,
                expectedApprovalID: expectedApprovalID,
                verdict: .expired)
        case let .cancelled(value):
            return self.makeExecApprovalTerminalResult(
                fields: value,
                expectedApprovalID: expectedApprovalID,
                verdict: .cancelled)
        }
    }

    private static func makeExecApprovalTerminalResult(
        from snapshot: ApprovalSnapshot,
        expectedApprovalID: String) -> ExecApprovalTerminalResult?
    {
        switch snapshot {
        case .pending:
            nil
        case let .allowed(value):
            self.makeExecApprovalTerminalResult(
                from: TerminalApprovalSnapshot.allowed(value),
                expectedApprovalID: expectedApprovalID)
        case let .denied(value):
            self.makeExecApprovalTerminalResult(
                from: TerminalApprovalSnapshot.denied(value),
                expectedApprovalID: expectedApprovalID)
        case let .expired(value):
            self.makeExecApprovalTerminalResult(
                from: TerminalApprovalSnapshot.expired(value),
                expectedApprovalID: expectedApprovalID)
        case let .cancelled(value):
            self.makeExecApprovalTerminalResult(
                from: TerminalApprovalSnapshot.cancelled(value),
                expectedApprovalID: expectedApprovalID)
        }
    }

    private static func execApprovalTerminalText(
        _ terminal: ExecApprovalTerminalResult,
        alreadyResolved: Bool,
        decisionInProgress: Bool = true) -> String
    {
        let prefix = alreadyResolved ? "This approval was already" : "Approval"
        switch terminal.verdict {
        case .decided(.allowOnce):
            return "\(prefix) allowed once."
        case .decided(.allowAlways):
            return alreadyResolved
                ? "This approval was already set to Always Allow."
                : "Approval set to Always Allow."
        case .decided(.deny):
            return "\(prefix) denied."
        case .expired:
            return terminal.kind == .systemAgent && !decisionInProgress
                ? "This approval has expired." : "Approval expired before this decision was applied."
        case .cancelled:
            return "Approval was cancelled before this decision was applied."
        case .resolvedUnknown:
            return "Approval was resolved elsewhere."
        }
    }

    nonisolated static func shouldUseBackgroundAwareExecApprovalReconnect(
        sourceReason: String,
        isBackgrounded: Bool) -> Bool
    {
        guard isBackgrounded else { return false }
        switch sourceReason {
        case "watch_request", "push_request", "push_resolved", "watch_resolve", "notification_action":
            return true
        default:
            return false
        }
    }

    private func operatorRouteForExecApproval(
        sourceReason: String,
        expectedOperatorRoute: GatewayNodeSessionRoute? = nil,
        shouldContinue: @MainActor @Sendable () -> Bool = { true }) async -> GatewaySessionRouteContext?
    {
        guard shouldContinue(), let gatewayStableID = currentExecApprovalGatewayStableID() else {
            return nil
        }
        let routeGeneration = self.gatewayRouteGeneration
        let connected: Bool = if expectedOperatorRoute != nil {
            self.operatorConnected
        } else if Self.shouldUseBackgroundAwareExecApprovalReconnect(
            sourceReason: sourceReason,
            isBackgrounded: self.isBackgrounded)
        {
            await self.ensureOperatorConnectionForWatchInteraction(
                timeoutMs: 12000,
                reason: sourceReason,
                routeGeneration: routeGeneration,
                gatewayStableID: gatewayStableID)
        } else {
            await self.ensureOperatorApprovalConnection(timeoutMs: 12000)
        }
        guard shouldContinue(), connected,
              self.isCurrentGatewayRoute(generation: routeGeneration, stableID: gatewayStableID)
        else {
            return nil
        }
        let route: GatewayNodeSessionRoute? = if let expectedOperatorRoute {
            expectedOperatorRoute
        } else {
            await self.operatorGateway.currentRoute()
        }
        guard let route,
              shouldContinue(),
              self.isCurrentGatewayRoute(generation: routeGeneration, stableID: gatewayStableID)
        else {
            return nil
        }
        return GatewaySessionRouteContext(
            session: self.operatorGateway,
            route: route,
            gatewayStableID: gatewayStableID,
            routeGeneration: routeGeneration)
    }

    private func validateExecApprovalPushRoute(
        _ push: ApprovalNotificationPrompt,
        sourceReason: String,
        shouldContinue: @MainActor @Sendable () -> Bool = { true }) async -> ExecApprovalPushRouteValidation
    {
        guard let context = await operatorRouteForExecApproval(
            sourceReason: sourceReason,
            shouldContinue: shouldContinue)
        else {
            return .unavailable
        }
        // Gateways shipped before owner-tagged APNs payloads are still safe when the
        // approval is resolved only through the currently authenticated operator route.
        guard let rawExpectedGatewayDeviceID = push.gatewayDeviceId else {
            return .validated(context)
        }
        guard let expectedGatewayDeviceID = GatewayStableIdentifier.exact(rawExpectedGatewayDeviceID) else {
            return .mismatchedOwner
        }
        do {
            let identity = try await fetchPushRelayGatewayIdentity(ifCurrentRoute: context.route)
            guard shouldContinue(),
                  self.isCurrentGatewayRoute(
                      generation: context.routeGeneration,
                      stableID: context.gatewayStableID)
            else {
                return .unavailable
            }
            guard GatewayStableIdentifier.matches(identity.deviceId, expectedGatewayDeviceID) else {
                return .mismatchedOwner
            }
            return .validated(context)
        } catch {
            return .unavailable
        }
    }

    private func fetchExecApprovalPrompt(
        approvalId: String,
        sourceReason: String? = nil,
        expectedOperatorRoute: GatewayNodeSessionRoute? = nil,
        shouldContinue: @MainActor @Sendable () -> Bool = { true }) async -> ExecApprovalPromptFetchOutcome
    {
        guard ExecApprovalIdentifier.exact(approvalId) != nil else {
            return .failed(message: "invalid_approval_id")
        }
        let readbackFence = self.execApprovalReadbackFence(approvalID: approvalId)
        let fetchReason = Self.trimmedOrNil(sourceReason) ?? "direct"
        #if DEBUG
        if let testExecApprovalPromptFetchHandler,
           let gatewayStableID = self.currentExecApprovalGatewayStableID()
        {
            let routeGeneration = self.gatewayRouteGeneration
            let outcome = await testExecApprovalPromptFetchHandler(approvalId, gatewayStableID)
            guard shouldContinue(),
                  self.isCurrentExecApprovalReadbackRoute(
                      generation: routeGeneration,
                      stableID: gatewayStableID)
            else {
                return .failed(message: "gateway_changed")
            }
            return self.recordCanonicalExecApprovalFetchOutcome(outcome, fence: readbackFence)
        }
        #endif
        guard let context = await operatorRouteForExecApproval(
            sourceReason: fetchReason,
            expectedOperatorRoute: expectedOperatorRoute,
            shouldContinue: shouldContinue)
        else {
            GatewayDiagnostics.log(
                "watch exec approval: fetch prompt operator not connected id=\(approvalId) reason=\(fetchReason)")
            return .failed(message: "operator_not_connected")
        }

        let rpcFamily = await self.execApprovalRPCFamily(route: context.route)
        guard rpcFamily != .unavailable else {
            return .failed(message: "approval_methods_unavailable")
        }

        do {
            let payloadJSON = try rpcFamily == .legacy
                ? Self.encodePayload(ExecApprovalGetParams(id: approvalId))
                : Self.encodePayload(ApprovalGetParams(id: approvalId))
            let response = try await operatorGateway.request(
                method: rpcFamily == .legacy ? "exec.approval.get" : "approval.get",
                paramsJSON: payloadJSON,
                timeoutSeconds: 12,
                ifCurrentRoute: context.route)
            guard await self.isCurrentGatewaySessionRoute(
                context,
                shouldContinue: shouldContinue)
            else {
                return .failed(message: "route_changed")
            }
            let outcome = try rpcFamily == .legacy
                ? Self.decodeLegacyExecApprovalGet(
                    response,
                    approvalId: approvalId,
                    gatewayStableID: context.gatewayStableID)
                : Self.decodeUnifiedExecApprovalGet(
                    response,
                    approvalId: approvalId,
                    gatewayStableID: context.gatewayStableID)
            return self.recordCanonicalExecApprovalFetchOutcome(outcome, fence: readbackFence)
        } catch is CancellationError {
            return .failed(message: "route_changed")
        } catch {
            guard await self.isCurrentGatewaySessionRoute(
                context,
                shouldContinue: shouldContinue)
            else {
                return .failed(message: "route_changed")
            }
            if Self.isApprovalNotificationStaleError(error) {
                if rpcFamily == .unified {
                    GatewayDiagnostics.log(
                        "watch exec approval: fetch prompt stale id=\(approvalId) reason=\(fetchReason)")
                }
                return .stale
            }
            if rpcFamily == .unified {
                GatewayDiagnostics.log(
                    "watch exec approval: fetch prompt failed "
                        + "id=\(approvalId) reason=\(fetchReason) "
                        + "error=\(error.localizedDescription)")
            }
            return .failed(message: error.localizedDescription)
        }
    }

    private static func decodeUnifiedExecApprovalGet(
        _ response: Data,
        approvalId: String,
        gatewayStableID: String) -> ExecApprovalPromptFetchOutcome
    {
        do {
            let result = try JSONDecoder().decode(ApprovalGetResult.self, from: response)
            switch result.approval {
            case let .pending(snapshot):
                guard let prompt = Self.makeExecApprovalPrompt(
                    from: snapshot,
                    expectedApprovalID: approvalId,
                    gatewayStableID: gatewayStableID)
                else {
                    return .failed(message: "invalid_prompt_payload")
                }
                return .loaded(prompt)
            case .allowed, .denied, .expired, .cancelled:
                guard let terminal = Self.makeExecApprovalTerminalResult(
                    from: result.approval,
                    expectedApprovalID: approvalId)
                else {
                    return .failed(message: "invalid_terminal_payload")
                }
                return .terminal(terminal)
            }
        } catch {
            return .failed(message: "invalid_approval_payload")
        }
    }

    private static func decodeLegacyExecApprovalGet(
        _ response: Data,
        approvalId: String,
        gatewayStableID: String) throws -> ExecApprovalPromptFetchOutcome
    {
        let result = try JSONDecoder().decode(LegacyExecApprovalGetResult.self, from: response)
        guard let prompt = Self.makeExecApprovalPrompt(
            from: result,
            expectedApprovalID: approvalId,
            gatewayStableID: gatewayStableID)
        else {
            return .failed(message: "invalid_prompt_payload")
        }
        return .loaded(prompt)
    }

    func dismissPendingExecApprovalPrompt() {
        if let inboxKey = Self.execApprovalInboxKey(self.pendingExecApprovalPrompt),
           self.execApprovalInboxPromptsByKey[inboxKey] != nil
        {
            self.dismissedExecApprovalPresentationKeys.insert(inboxKey)
        }
        self.pendingExecApprovalPromptSurfaceGeneration &+= 1
        self.pendingExecApprovalPrompt = nil
        self.pendingExecApprovalPromptResolving = false
        self.pendingExecApprovalPromptErrorText = nil
        self.pendingExecApprovalPromptOutcome = nil
    }

    func presentPendingExecApprovalFromInbox(_ key: ExecApprovalInboxKey) {
        guard let prompt = self.execApprovalInboxPromptsByKey[key],
              self.terminalExecApprovals[key] == nil
        else { return }
        self.presentFetchedExecApprovalPrompt(prompt, publishReason: "inbox_review")
    }

    func dismissPendingExecApprovalPrompt(approvalId: String) {
        self.clearPendingExecApprovalPromptIfMatches(approvalId)
    }

    /// Any pending approval of the current operator can be reviewed; a system-agent change also needs admin.
    func approvalReviewItem(for prompt: ExecApprovalPrompt) -> ExecApprovalInboxItem? {
        if prompt.kind == ApprovalKind.systemAgent.rawValue {
            return self.systemApprovalReviewItem(for: prompt)
        }
        guard self.currentApprovalSource(for: prompt) != nil else { return nil }
        return self.pendingExecApprovalInboxItems.first { $0.prompt == prompt }
    }

    func systemApprovalReviewItem(for prompt: ExecApprovalPrompt) -> ExecApprovalInboxItem? {
        guard prompt.kind == ApprovalKind.systemAgent.rawValue, self.hasOperatorAdminScope,
              self.currentApprovalSource(for: prompt) != nil else { return nil }
        return self.pendingExecApprovalInboxItems.first { $0.prompt == prompt }
    }

    func resolveSessionApproval(_ item: ExecApprovalInboxItem, decision: ApprovalDecision) async {
        // The global review selection may change before the tap's task starts.
        guard self.currentApprovalSource(for: item.prompt) != nil,
              self.pendingExecApprovalInboxItems.contains(item)
        else { return }
        if Self.execApprovalInboxKey(self.pendingExecApprovalPrompt) != item.id {
            self.presentPendingExecApprovalFromInbox(item.id)
        }
        guard Self.execApprovalInboxKey(self.pendingExecApprovalPrompt) == item.id else { return }
        await self.resolvePendingExecApprovalPrompt(decision: decision.rawValue, reviewedPrompt: item.prompt)
    }

    func resolvePendingExecApprovalPrompt(decision: String, reviewedPrompt: ExecApprovalPrompt? = nil) async {
        guard let prompt = pendingExecApprovalPrompt else { return }
        guard self.pendingExecApprovalPromptResolvedText == nil else { return }
        guard self.isExecApprovalPromptCurrent(prompt) else {
            self.dismissPendingExecApprovalPrompt()
            return
        }
        let systemReview = prompt.kind == ApprovalKind.systemAgent.rawValue
        if systemReview {
            guard let reviewedPrompt,
                  self.systemApprovalReviewItem(for: reviewedPrompt)?.prompt == prompt else { return }
        }
        guard prompt.allowedDecisions.contains(decision) else { return }
        guard let resolutionAttempt = self.beginExecApprovalResolutionAttempt(
            approvalID: prompt.id,
            gatewayStableID: prompt.gatewayStableID)
        else { return }
        defer { self.finishExecApprovalResolutionAttempt(resolutionAttempt) }

        self.pendingExecApprovalPromptResolving = true
        self.pendingExecApprovalPromptErrorText = nil
        let outcome = await resolveExecApprovalNotificationDecision(
            approvalId: prompt.id,
            approvalKind: prompt.kind,
            decision: decision,
            expectedGatewayStableID: prompt.gatewayStableID,
            systemReviewGeneration: systemReview ? reviewedPrompt?.attentionSource?.authorityGeneration : nil,
            resolutionAttempt: resolutionAttempt)
        if case let .uncertain(message) = outcome {
            // A gateway switch invalidates this attempt mid-flight, but a lost write
            // outcome is owner-scoped durable state: record it before the attempt gate
            // or switching back would offer a fresh actionable card for a decision that
            // may already be applied. UI mutations stay keyed to the exact owner inside.
            self.markExecApprovalResolutionUncertain(
                approvalID: prompt.id,
                gatewayStableID: prompt.gatewayStableID,
                message: message)
        }
        guard self.isActiveExecApprovalResolutionAttempt(resolutionAttempt) else { return }
        guard self.pendingExecApprovalPrompt?.matches(
            approvalID: prompt.id, gatewayStableID: prompt.gatewayStableID) == true
        else {
            return
        }
        switch outcome {
        case .resolved, .stale, .uncertain:
            break
        case let .pendingRetry(message), let .failed(message):
            self.pendingExecApprovalPromptResolving = false
            self.pendingExecApprovalPromptErrorText = message
        }
    }

    private func resolveExecApprovalNotificationDecision(
        approvalId: String,
        approvalKind: String?,
        decision: String,
        expectedGatewayStableID: String,
        sourceReason: String? = nil,
        systemReviewGeneration: UInt64? = nil,
        resolutionAttempt: ExecApprovalResolutionAttempt) async -> ExecApprovalResolutionOutcome
    {
        guard let approvalID = ExecApprovalIdentifier.exact(approvalId) else {
            return .failed(message: "Invalid approval request.")
        }
        let rawApprovalKind = approvalKind ?? ""
        let resolutionReason = Self.trimmedOrNil(sourceReason) ?? "direct"
        guard let approvalKind = ApprovalKind(rawValue: rawApprovalKind),
              approvalKind != .systemAgent || systemReviewGeneration == self.operatorAuthorityGeneration,
              let approvalDecision = ApprovalDecision(rawValue: decision)
        else {
            return .failed(message: "Invalid approval request.")
        }
        guard GatewayStableIdentifier.matches(
            self.currentExecApprovalGatewayStableID(),
            expectedGatewayStableID)
        else {
            return .failed(message: "This approval belongs to a different gateway.")
        }

        #if DEBUG
        if let outcome = await self.testExecApprovalResolutionOutcome(
            approvalID: approvalID,
            approvalKind: approvalKind,
            decision: decision,
            expectedGatewayStableID: expectedGatewayStableID,
            resolutionAttempt: resolutionAttempt)
        {
            return outcome
        }
        #endif

        let sameReviewConnection: @MainActor @Sendable () -> Bool = {
            systemReviewGeneration == nil || systemReviewGeneration == self.operatorAuthorityGeneration
        }
        guard let context = await self.operatorRouteForExecApproval(
            sourceReason: resolutionReason, shouldContinue: sameReviewConnection),
            GatewayStableIdentifier.matches(context.gatewayStableID, expectedGatewayStableID)
        else {
            self.execApprovalNotificationLogger.error(
                "Exec approval action failed id=\(approvalID, privacy: .public): operator not connected")
            return .failed(message: Self.execApprovalUnreachableMessage)
        }

        let rpcFamily = await self.execApprovalRPCFamily(route: context.route)
        guard await self.isCurrentGatewaySessionRoute(
            context,
            shouldContinue: sameReviewConnection)
        else {
            return .failed(message: "The gateway operator route changed before the approval response was applied.")
        }
        guard rpcFamily == .unified || (rpcFamily == .legacy && approvalKind == .exec) else {
            return .failed(message: "This gateway does not advertise a complete approval API.")
        }

        let response: Result<Data, Error>
        do {
            let payloadJSON = try rpcFamily == .legacy
                ? Self.encodePayload(ExecApprovalResolveParams(
                    id: approvalID,
                    decision: approvalDecision.rawValue))
                : Self.encodePayload(ApprovalResolveParams(
                    id: approvalID,
                    kind: approvalKind,
                    decision: approvalDecision))
            response = try await .success(self.operatorGateway.request(
                method: rpcFamily == .legacy ? "exec.approval.resolve" : "approval.resolve",
                paramsJSON: payloadJSON,
                timeoutSeconds: 12,
                ifCurrentRoute: context.route,
                distinguishPreDispatchRouteChange: true))
        } catch {
            if let requestError = error as? GatewayNodeSessionRequestError,
               case .routeChangedBeforeDispatch = requestError
            {
                self.markExecApprovalResolutionWriteSettled(resolutionAttempt)
                return .failed(message: "The gateway operator route changed before the decision was sent.")
            }
            response = .failure(error)
        }
        guard await self.isCurrentGatewaySessionRoute(
            context,
            shouldContinue: { true })
        else {
            self.markExecApprovalResolutionWriteSettled(resolutionAttempt)
            return .uncertain(
                message: "Decision status is unknown after the gateway operator route changed.")
        }
        self.markExecApprovalResolutionWriteSettled(resolutionAttempt)
        switch response {
        case let .success(response):
            if rpcFamily == .legacy {
                struct LegacyResolveResult: Decodable { let ok: Bool }
                if (try? JSONDecoder().decode(LegacyResolveResult.self, from: response))?.ok == true {
                    let terminal = ExecApprovalTerminalResult(
                        id: approvalID,
                        kind: .exec,
                        verdict: .decided(approvalDecision),
                        resolvedAtMs: Int64(Date().timeIntervalSince1970 * 1000))
                    return await self.applyCanonicalExecApprovalTerminal(
                        terminal,
                        source: .gateway,
                        gatewayStableID: context.gatewayStableID)
                }
            } else if let result = try? JSONDecoder().decode(ApprovalResolveResult.self, from: response),
                      let terminal = Self.makeExecApprovalTerminalResult(
                          from: result.approval,
                          expectedApprovalID: approvalID),
                      terminal.kind == approvalKind,
                      Self.isValidUnifiedExecApprovalResolveAck(
                          result: result,
                          terminal: terminal,
                          attemptedDecision: approvalDecision)
            {
                return await self.applyCanonicalExecApprovalTerminal(
                    terminal,
                    source: result.applied ? .iphone : .anotherReviewer,
                    gatewayStableID: context.gatewayStableID)
            }
        case let .failure(error):
            if rpcFamily == .legacy, Self.isApprovalAlreadyResolvedError(error) {
                let terminal = ExecApprovalTerminalResult(
                    id: approvalID,
                    kind: .exec,
                    verdict: .resolvedUnknown,
                    resolvedAtMs: Int64(Date().timeIntervalSince1970 * 1000))
                return await self.applyCanonicalExecApprovalTerminal(
                    terminal,
                    source: .anotherReviewer,
                    gatewayStableID: context.gatewayStableID)
            }
            if rpcFamily == .unified {
                let logMessage =
                    "Exec approval action response unknown id=\(approvalID) "
                        + "error=\(error.localizedDescription)"
                self.execApprovalNotificationLogger.error("\(logMessage, privacy: .public)")
            }
        }
        return await self.reconcileUnknownExecApprovalResolution(
            approvalId: approvalID,
            approvalKind: approvalKind,
            gatewayStableID: context.gatewayStableID,
            operatorRoute: context.route)
    }

    #if DEBUG
    /// Stubbed resolve transport for tests; nil when no handler is installed.
    private func testExecApprovalResolutionOutcome(
        approvalID: String,
        approvalKind: ApprovalKind,
        decision: String,
        expectedGatewayStableID: String,
        resolutionAttempt: ExecApprovalResolutionAttempt) async -> ExecApprovalResolutionOutcome?
    {
        guard let testExecApprovalResolutionHandler else { return nil }
        let outcome = await testExecApprovalResolutionHandler(
            approvalID,
            approvalKind,
            decision,
            expectedGatewayStableID)
        self.markExecApprovalResolutionWriteSettled(resolutionAttempt)
        if self.testExecApprovalResolutionReconcilesUnknownAck {
            // Mirror the production unknown-ack path: the settled write's outcome is
            // classified by canonical readback while the attempt lease stays active.
            return await self.reconcileUnknownExecApprovalResolution(
                approvalId: approvalID,
                approvalKind: approvalKind,
                gatewayStableID: expectedGatewayStableID,
                operatorRoute: nil)
        }
        if case let .resolved(terminal, applied) = outcome {
            return await self.applyCanonicalExecApprovalTerminal(
                terminal,
                source: applied ? .iphone : .anotherReviewer,
                gatewayStableID: expectedGatewayStableID)
        }
        return outcome
    }
    #endif

    private func execApprovalRPCFamily(route: GatewayNodeSessionRoute) async -> ExecApprovalRPCFamily {
        let unifiedGet = await self.operatorGateway.supportsServerMethod(
            "approval.get",
            ifCurrentRoute: route)
        let unifiedResolve = await self.operatorGateway.supportsServerMethod(
            "approval.resolve",
            ifCurrentRoute: route)
        let legacyGet = await self.operatorGateway.supportsServerMethod(
            "exec.approval.get",
            ifCurrentRoute: route)
        let legacyResolve = await self.operatorGateway.supportsServerMethod(
            "exec.approval.resolve",
            ifCurrentRoute: route)
        return Self.selectExecApprovalRPCFamily(
            unifiedGet: unifiedGet,
            unifiedResolve: unifiedResolve,
            legacyGet: legacyGet,
            legacyResolve: legacyResolve)
    }

    /// Legacy exec.approval.* fallback serves shipped Gateway v4 peers; remove when the
    /// minimum supported gateway advertises approval.get/approval.resolve.
    private nonisolated static func selectExecApprovalRPCFamily(
        unifiedGet: Bool?,
        unifiedResolve: Bool?,
        legacyGet: Bool?,
        legacyResolve: Bool?) -> ExecApprovalRPCFamily
    {
        if unifiedGet == true, unifiedResolve == true {
            return .unified
        }
        if unifiedGet == false,
           unifiedResolve == false,
           legacyGet == true,
           legacyResolve == true
        {
            return .legacy
        }
        return .unavailable
    }

    /// `operatorRoute` is nil only from the DEBUG unknown-ack seam, where the stubbed
    /// fetch handler owns route admission instead of an operator session lease.
    private func reconcileUnknownExecApprovalResolution(
        approvalId: String,
        approvalKind: ApprovalKind = .exec,
        gatewayStableID: String,
        operatorRoute: GatewayNodeSessionRoute?) async -> ExecApprovalResolutionOutcome
    {
        switch await self.fetchExecApprovalPrompt(
            approvalId: approvalId,
            sourceReason: "resolve_reconcile",
            expectedOperatorRoute: operatorRoute)
        {
        case let .terminal(terminal):
            guard terminal.kind == approvalKind else {
                return .failed(message: "The approval kind changed during resolution.")
            }
            return await self.applyCanonicalExecApprovalTerminal(
                terminal,
                source: .anotherReviewer,
                gatewayStableID: gatewayStableID)
        case let .loaded(prompt):
            guard ApprovalKind(rawValue: prompt.kind ?? "") == approvalKind else {
                return .failed(message: "The approval kind changed during resolution.")
            }
            if self.pendingExecApprovalPrompt?.matches(approvalID: approvalId, gatewayStableID: gatewayStableID) == true
            {
                self.presentFetchedExecApprovalPrompt(prompt, publishReason: "resolve_retry")
            } else {
                self.upsertWatchExecApprovalPrompt(prompt)
                await self.publishWatchExecApprovalPrompt(prompt, reason: "resolve_retry")
            }
            return .pendingRetry(message: "The previous decision was not recorded. Review and try again.")
        case .stale, .failed:
            // This readback follows a dispatched write whose response was lost or malformed.
            // Legacy get removes committed rows, so not-found cannot distinguish success from
            // expiry. Keep every surface frozen until an explicit terminal event/reconnect.
            return .uncertain(
                message: "Decision status is unknown. Actions remain locked until OpenClaw reconnects.")
        }
    }

    private func applyCanonicalExecApprovalTerminal(
        _ terminal: ExecApprovalTerminalResult,
        source: ExecApprovalTerminalSource,
        gatewayStableID: String,
        syncSnapshots: Bool = true) async -> ExecApprovalResolutionOutcome
    {
        guard GatewayStableIdentifier.matches(
            self.currentExecApprovalGatewayStableID(),
            gatewayStableID)
        else {
            return .failed(message: "This approval belongs to a different gateway.")
        }
        // Record the owner tombstone before any suspension point. A concurrent pending
        // readback must not resurrect this exact approval after canonical terminal truth.
        self.markExecApprovalOwnerTerminal(
            approvalId: terminal.id,
            gatewayStableID: gatewayStableID,
            appliedResult: source == .iphone ? terminal : nil)
        self.markPendingExecApprovalTerminal(
            terminal,
            source: source,
            gatewayStableID: gatewayStableID)
        await self.removeCurrentGatewayExecApprovalNotifications(
            approvalId: terminal.id,
            approvalKind: terminal.kind)
        await self.publishWatchExecApprovalTerminal(
            terminal,
            gatewayStableID: gatewayStableID,
            source: source,
            syncSnapshots: syncSnapshots)
        // Legacy {ok:true} proves terminal acceptance, but not which surface won.
        return .resolved(terminal, applied: source == .iphone)
    }

    private func execApprovalTerminalPresentation(
        _ terminal: ExecApprovalTerminalResult,
        source: ExecApprovalTerminalSource,
        gatewayStableID: String) -> (ExecApprovalTerminalResult, ExecApprovalTerminalSource)
    {
        // A broadcast or reconnect readback can arrive after the reply that identified this device as the winner.
        if let key = Self.execApprovalInboxKey(approvalID: terminal.id, gatewayStableID: gatewayStableID),
           case let .appliedHere(confirmed) = self.terminalExecApprovals[key], confirmed.kind == terminal.kind
        {
            return (confirmed, .iphone)
        }
        return (terminal, source)
    }

    private func markPendingExecApprovalTerminal(
        _ result: ExecApprovalTerminalResult,
        source: ExecApprovalTerminalSource,
        gatewayStableID: String)
    {
        let (terminal, source) = self.execApprovalTerminalPresentation(
            result, source: source, gatewayStableID: gatewayStableID)
        let tone: ExecApprovalOutcomeTone = switch terminal.verdict {
        case .decided(.allowOnce), .decided(.allowAlways):
            .success
        case .decided(.deny):
            .danger
        case .expired, .cancelled:
            .warning
        case .resolvedUnknown:
            .neutral
        }
        self.markPendingExecApprovalTerminal(
            approvalId: terminal.id,
            outcome: ExecApprovalOutcome(
                text: Self.execApprovalTerminalText(
                    terminal,
                    alreadyResolved: source == .anotherReviewer,
                    decisionInProgress: self.pendingExecApprovalPromptResolving),
                tone: tone))
    }

    private func markPendingExecApprovalTerminal(
        approvalId: String,
        outcome: ExecApprovalOutcome)
    {
        self.clearNotificationPermissionGuidancePromptIfMatches(approvalId)
        guard self.pendingExecApprovalPrompt.map({ ExecApprovalIdentifier.matches($0.id, approvalId) }) == true else {
            return
        }
        self.pendingExecApprovalPromptSurfaceGeneration &+= 1
        self.pendingExecApprovalPromptResolving = false
        self.pendingExecApprovalPromptErrorText = nil
        self.pendingExecApprovalPromptOutcome = outcome
    }

    private static func isValidUnifiedExecApprovalResolveAck(
        result: ApprovalResolveResult,
        terminal: ExecApprovalTerminalResult,
        attemptedDecision: ApprovalDecision) -> Bool
    {
        !result.applied || terminal.verdict.decision == attemptedDecision.rawValue
    }

    private func clearPendingExecApprovalPromptIfMatches(_ approvalId: String) {
        guard let approvalID = ExecApprovalIdentifier.exact(approvalId) else { return }
        self.clearNotificationPermissionGuidancePromptIfMatches(approvalID)
        guard self.pendingExecApprovalPrompt.map({ ExecApprovalIdentifier.matches($0.id, approvalID) }) == true else {
            return
        }
        self.dismissPendingExecApprovalPrompt()
    }

    private func removeCurrentGatewayExecApprovalNotifications(
        approvalId: String,
        approvalKind: ApprovalKind) async
    {
        let delivered = await notificationCenter.deliveredNotifications()
        var seen = Set<ExecApprovalPushKey>()
        for snapshot in delivered {
            guard let push = ApprovalNotificationBridge.parseRequestedPush(userInfo: snapshot.userInfo),
                  let pushKey = Self.execApprovalPushKey(push),
                  ExecApprovalIdentifier.matches(push.approvalId, approvalId),
                  push.kind == approvalKind,
                  seen.insert(pushKey).inserted,
                  case .validated = await self.validateExecApprovalPushRoute(
                      push,
                      sourceReason: "notification_action")
            else {
                continue
            }
            await ApprovalNotificationBridge.removeNotifications(
                for: push,
                notificationCenter: self.notificationCenter)
        }
    }

    private func clearNotificationPermissionGuidancePromptIfMatches(_ approvalId: String) {
        guard let approvalID = ExecApprovalIdentifier.exact(approvalId) else { return }
        guard self.pendingNotificationPermissionGuidancePrompt.map({
            ExecApprovalIdentifier.matches($0.approvalId, approvalID)
        }) == true else { return }
        self.pendingNotificationPermissionGuidancePrompt = nil
    }

    nonisolated static func isApprovalNotificationStaleError(_ error: Error) -> Bool {
        guard let gatewayError = error as? GatewayResponseError else { return false }
        if gatewayError.code != "INVALID_REQUEST" {
            return false
        }
        if gatewayError.detailsReason == "APPROVAL_NOT_FOUND" {
            return true
        }
        return gatewayError.message.lowercased().contains("unknown or expired approval id")
    }

    private nonisolated static func isApprovalAlreadyResolvedError(_ error: Error) -> Bool {
        guard let gatewayError = error as? GatewayResponseError else { return false }
        return gatewayError.code == "INVALID_REQUEST" &&
            gatewayError.detailsReason == "APPROVAL_ALREADY_RESOLVED"
    }

    private struct BackgroundAliveWakeAttemptResult {
        var applied: Bool
        var disposition: SilentPushWakeResult
        var reason: String
        var durationMs: Int

        var handled: Bool {
            self.disposition.handled
        }
    }

    private func isGatewayConnected(_ owner: GatewaySessionRole) -> Bool {
        switch owner {
        case .node: self.gatewayConnected
        case .operator: self.operatorConnected
        }
    }

    private func waitForGatewayConnection(
        timeoutMs: Int,
        pollMs: Int,
        owner: GatewaySessionRole = .node) async -> Bool
    {
        let clampedTimeoutMs = max(0, timeoutMs)
        let pollIntervalNs = UInt64(max(50, pollMs)) * 1_000_000
        let deadline = Date().addingTimeInterval(Double(clampedTimeoutMs) / 1000.0)
        while Date() < deadline {
            if Task.isCancelled { return false }
            if self.isGatewayConnected(owner) { return true }
            do {
                try await Task.sleep(nanoseconds: pollIntervalNs)
            } catch {
                return false
            }
        }
        return self.isGatewayConnected(owner)
    }

    private func ensureOperatorReconnectLoopIfNeeded() {
        guard let cfg = activeGatewayConnectConfig else {
            return
        }
        guard self.operatorGatewayTask == nil else {
            return
        }
        let sessionBox = cfg.webSocketSessionBox()
        self.startOperatorGatewayLoop(
            config: cfg,
            sessionBox: sessionBox)
    }

    private func ensureOperatorConnectionForWatchInteraction(
        timeoutMs: Int,
        reason: String,
        routeGeneration: UInt64,
        gatewayStableID: String) async -> Bool
    {
        guard self.isCurrentGatewayRoute(
            generation: routeGeneration,
            stableID: gatewayStableID)
        else { return false }
        let reconnectReason = Self.trimmedOrNil(reason) ?? "watch_request"
        if self.operatorConnected {
            return true
        }

        guard self.isBackgrounded else {
            let connected = await ensureOperatorApprovalConnection(timeoutMs: timeoutMs)
            guard self.isCurrentGatewayRoute(
                generation: routeGeneration,
                stableID: gatewayStableID)
            else { return false }
            GatewayDiagnostics.log(
                "watch exec approval: watch_request_reconnect_\(connected ? "connected" : "timeout") "
                    + "reason=\(reconnectReason) phase=foreground_delegate")
            return connected
        }

        guard self.canAutoReconnect else {
            GatewayDiagnostics.log(
                "watch exec approval: watch_request_reconnect_timeout "
                    + "reason=\(reconnectReason) phase=auto_reconnect_disabled")
            return false
        }

        guard let cfg = activeGatewayConnectConfig else {
            GatewayDiagnostics.log(
                "watch exec approval: watch_request_reconnect_timeout "
                    + "reason=\(reconnectReason) phase=no_active_gateway_config")
            return false
        }

        let leaseSeconds = min(45.0, max(15.0, Double(max(timeoutMs, 1000)) / 1000.0 + 8.0))
        self.grantBackgroundReconnectLease(seconds: leaseSeconds, reason: "watch_review_\(reconnectReason)")

        let hadReconnectLoop = self.operatorGatewayTask != nil
        let canStartReconnectLoop = hadReconnectLoop || self.shouldStartOperatorGatewayLoop(
            token: cfg.operatorCredentials.token,
            bootstrapToken: cfg.bootstrapToken,
            password: cfg.operatorCredentials.password,
            deviceAuthGatewayID: cfg.nodeOptions.deviceAuthGatewayID ?? cfg.effectiveStableID,
            allowStoredDeviceAuth: cfg.nodeOptions.allowStoredDeviceAuth,
            ingressPrincipal: cfg.ingressAuthorization?.principal,
            hasBasicProxyLogin: cfg.ingressAuthorization?.basicLogin != nil,
            personalTailscaleAuthentication: cfg.personalTailscaleAuthentication,
            deviceIdentityProfile: cfg.nodeOptions.deviceIdentityProfile)
        guard canStartReconnectLoop else {
            GatewayDiagnostics.log(
                "watch exec approval: watch_request_reconnect_timeout "
                    + "reason=\(reconnectReason) phase=no_operator_reconnect_auth")
            return false
        }

        self.ensureOperatorReconnectLoopIfNeeded()

        let initialWaitMs = min(2500, max(750, timeoutMs / 4))
        if await self.waitForGatewayConnection(
            timeoutMs: initialWaitMs,
            pollMs: 200,
            owner: .operator)
        {
            guard self.isCurrentGatewayRoute(
                generation: routeGeneration,
                stableID: gatewayStableID)
            else { return false }
            return true
        }

        guard self.isCurrentGatewayRoute(
            generation: routeGeneration,
            stableID: gatewayStableID)
        else { return false }
        self.operatorGatewayTask?.cancel()
        self.operatorGatewayTask = nil
        await self.operatorGateway.disconnect()
        guard self.isCurrentGatewayRoute(
            generation: routeGeneration,
            stableID: gatewayStableID)
        else { return false }
        self.apply(.dropped, to: .operator, route: (routeGeneration, gatewayStableID))
        self.talkMode.updateGatewayConnected(false)

        let sessionBox = cfg.webSocketSessionBox()
        self.startOperatorGatewayLoop(
            config: cfg,
            sessionBox: sessionBox)

        let remainingWaitMs = max(250, timeoutMs - initialWaitMs)
        let connected = await self.waitForGatewayConnection(
            timeoutMs: remainingWaitMs,
            pollMs: 200,
            owner: .operator)
        guard self.isCurrentGatewayRoute(
            generation: routeGeneration,
            stableID: gatewayStableID)
        else { return false }
        GatewayDiagnostics.log(
            "watch exec approval: watch_request_reconnect_\(connected ? "connected" : "timeout") "
                + "reason=\(reconnectReason) phase=restart")
        return connected
    }

    private func ensureOperatorApprovalConnection(timeoutMs: Int) async -> Bool {
        if self.operatorConnected {
            return true
        }
        self.ensureOperatorReconnectLoopIfNeeded()
        return await self.waitForGatewayConnection(
            timeoutMs: timeoutMs,
            pollMs: 250,
            owner: .operator)
    }

    private func performBackgroundAliveBeaconIfNeeded(
        wakeId: String,
        trigger: BackgroundAliveBeacon.Trigger) async -> BackgroundAliveWakeAttemptResult
    {
        let startedAt = Date()
        let makeResult = { (applied: Bool, disposition: SilentPushWakeResult, reason: String) in
            let durationMs = Int(Date().timeIntervalSince(startedAt) * 1000)
            return BackgroundAliveWakeAttemptResult(
                applied: applied,
                disposition: disposition,
                reason: reason,
                durationMs: max(0, durationMs))
        }

        guard self.isBackgrounded else {
            self.pushWakeLogger.info("Wake no-op wakeId=\(wakeId, privacy: .public): app not backgrounded")
            return makeResult(false, .unhandled, "not_backgrounded")
        }
        guard self.canAutoReconnect else {
            self.pushWakeLogger.info("Wake no-op wakeId=\(wakeId, privacy: .public): auto reconnect disabled")
            return makeResult(false, .unhandled, "auto_reconnect_disabled")
        }
        let now = Date()
        let gatewayConnected = self.gatewayConnected
        guard !Task.isCancelled else {
            return makeResult(false, .unhandled, "cancelled")
        }

        var appliedReconnect = false
        if !gatewayConnected {
            guard let cfg = activeGatewayConnectConfig else {
                self.pushWakeLogger.info("Wake no-op wakeId=\(wakeId, privacy: .public): no active gateway config")
                return makeResult(false, .unhandled, "no_active_gateway_config")
            }
            let generation = self.gatewayConnectGeneration
            self.pushWakeLogger.info(
                "Wake reconnect begin wakeId=\(wakeId, privacy: .public) stableID=\(cfg.stableID, privacy: .public)")
            self.grantBackgroundReconnectLease(seconds: 30, reason: "wake_\(wakeId)")
            await self.resetGatewaySessionsForForcedReconnect()
            guard !Task.isCancelled,
                  generation == self.gatewayConnectGeneration,
                  self.canAutoReconnect,
                  self.activeGatewayConnectConfig?.hasSameConnectionInputs(as: cfg) == true
            else {
                return makeResult(false, .unhandled, "reconnect_superseded")
            }
            self.talkMode.updateGatewayConnected(false)
            self.applyGatewayConnectConfig(cfg, expectedGeneration: generation)
            appliedReconnect = true
            self.pushWakeLogger.info("Wake reconnect trigger applied wakeId=\(wakeId, privacy: .public)")

            let connected = await waitForGatewayConnection(timeoutMs: 12000, pollMs: 250)
            guard !Task.isCancelled, connected else {
                return makeResult(appliedReconnect, .unhandled, "connect_timeout")
            }
            guard generation == self.gatewayConnectGeneration else {
                return makeResult(appliedReconnect, .unhandled, "reconnect_superseded")
            }
        } else if BackgroundAliveBeacon.shouldSkipRecentSuccess(
            isGatewayConnected: true,
            now: now,
            lastSuccessAtMs: UserDefaults.standard.object(forKey: Self.backgroundAliveLastSuccessAtMsKey) as? Double)
        {
            return makeResult(false, .noData, "recent_success")
        }

        let beacon = await publishBackgroundAliveBeacon(trigger: trigger)
        guard !Task.isCancelled else {
            return makeResult(appliedReconnect, .unhandled, "cancelled")
        }
        if beacon.handled {
            let successAtMs = Date().timeIntervalSince1970 * 1000
            UserDefaults.standard.set(successAtMs, forKey: Self.backgroundAliveLastSuccessAtMsKey)
            UserDefaults.standard.set(trigger.rawValue, forKey: Self.backgroundAliveLastTriggerKey)
            return makeResult(appliedReconnect, .newData, beacon.reason)
        }
        return makeResult(appliedReconnect, .unhandled, beacon.reason)
    }

    private func publishBackgroundAliveBeacon(
        trigger: BackgroundAliveBeacon.Trigger) async -> (handled: Bool, reason: String)
    {
        do {
            let pushTransport = await pushRegistrationManager.usesRelayTransport ? "relay" : "direct"
            let displayName = NodeDisplayName.resolve(
                existing: UserDefaults.standard.string(forKey: "node.displayName"),
                deviceName: UIDevice.current.name,
                interfaceIdiom: UIDevice.current.userInterfaceIdiom)
            let payload = BackgroundAliveBeacon.makePayload(
                trigger: trigger,
                displayName: displayName,
                pushTransport: pushTransport)
            let paramsJSON = try BackgroundAliveBeacon.makeNodeEventRequestPayloadJSON(payload: payload)
            let response = try await nodeGateway.request(
                method: "node.event",
                paramsJSON: paramsJSON,
                timeoutSeconds: 8)
            guard let decoded = BackgroundAliveBeacon.decodeResponse(response) else {
                return (false, "invalid_response")
            }
            if decoded.handled == true {
                return (true, decoded.reason ?? "beacon_persisted")
            }
            return (false, decoded.reason ?? "unsupported")
        } catch {
            return (false, "beacon_failed")
        }
    }
}

extension NodeAppModel {
    private func refreshWakeWordsFromGateway(
        shouldApply: @escaping @MainActor @Sendable () -> Bool = { true }) async
    {
        guard shouldApply() else { return }
        do {
            let data = try await operatorGateway.request(
                method: "voicewake.get",
                paramsJSON: "{}",
                timeoutSeconds: 8)
            guard let triggers = VoiceWakePreferences.decodeGatewayTriggers(from: data) else { return }
            guard shouldApply() else { return }
            VoiceWakePreferences.saveTriggerWords(triggers)
        } catch {
            // Best-effort only.
        }
    }

    func sendVoiceTranscript(text: String, sessionKey: String?) async throws {
        try Task.checkCancellation()
        let routeGeneration = self.gatewayRouteGeneration
        let gatewayStableID = self.connectedGatewayID
        if !self.gatewayConnected {
            throw NSError(domain: "Gateway", code: 10, userInfo: [
                NSLocalizedDescriptionKey: "Gateway not connected",
            ])
        }
        try Task.checkCancellation()
        guard let gatewayStableID,
              let nodeRoute = await self.nodeGateway.currentRoute(),
              self.isCurrentGatewayRoute(
                  generation: routeGeneration,
                  stableID: gatewayStableID)
        else { throw CancellationError() }
        if let sessionKey, sessionKey != self.mainSessionKey {
            throw CancellationError()
        }
        try Task.checkCancellation()
        struct Payload: Codable {
            var text: String
            var sessionKey: String?
        }
        let payload = Payload(text: text, sessionKey: sessionKey)
        let json = try Self.encodePayload(payload)
        // Voice Wake suppression cancels the owning command task. Check at the
        // dispatch boundary so a PTT/background takeover cannot send stale audio intent.
        try Task.checkCancellation()
        let sent = await self.nodeGateway.sendEvent(
            event: "voice.transcript",
            payloadJSON: json,
            ifCurrentRoute: nodeRoute)
        guard sent else { throw CancellationError() }
    }

    func handleDeepLink(url: URL) async {
        guard let route = DeepLinkParser.parse(url) else { return }

        switch route {
        case let .agent(link):
            await self.handleAgentDeepLink(link, originalURL: url)
        case let .gateway(link):
            self.stageGatewaySetupLink(link)
        case .dashboard:
            self.dashboardNavigationRequestID &+= 1
        case .gatewayAdd:
            self.recordShareEvent(
                "This browser sign-in link is for the OpenClaw Mac app. Use a device pairing link on iOS.")
        }
    }

    func stageGatewaySetupLink(_ link: GatewayConnectDeepLink) {
        self.pendingGatewaySetupLink = link
        self.gatewaySetupRequestID &+= 1
    }

    func consumePendingGatewaySetupLink() -> GatewayConnectDeepLink? {
        defer { self.pendingGatewaySetupLink = nil }
        return self.pendingGatewaySetupLink
    }

    private func handleAgentDeepLink(_ link: AgentDeepLink, originalURL: URL) async {
        let message = link.message.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !message.isEmpty else { return }
        self.deepLinkLogger.info("agent deep link messageChars=\(message.count, privacy: .public)")

        if message.count > IOSDeepLinkAgentPolicy.maxMessageChars {
            self.recordShareEvent("Rejected: message too large (\(message.count) chars).")
            return
        }

        guard self.gatewayConnected else {
            self.recordShareEvent("Failed: gateway not connected.")
            self.deepLinkLogger.error("agent deep link rejected: gateway not connected")
            return
        }

        if message.count > IOSDeepLinkAgentPolicy.maxConfirmChars {
            self.recordShareEvent("Rejected: deep link over \(IOSDeepLinkAgentPolicy.maxConfirmChars) chars.")
            self.deepLinkLogger.error(
                "agent deep link rejected: message too long chars=\(message.count, privacy: .public)")
            return
        }
        let urlText = originalURL.absoluteString
        let prompt = AgentDeepLinkPrompt(
            id: UUID().uuidString,
            messagePreview: message,
            urlPreview: urlText.count > 500 ? "\(urlText.prefix(500))…" : urlText,
            request: self.effectiveAgentDeepLinkForPrompt(link))

        let promptIntervalSeconds = 5.0
        let elapsed = Date().timeIntervalSince(self.lastAgentDeepLinkPromptAt)
        if elapsed < promptIntervalSeconds {
            if self.pendingAgentDeepLinkPrompt != nil {
                self.pendingAgentDeepLinkPrompt = prompt
                self.recordShareEvent("Updated local confirmation request (\(message.count) chars).")
                self.deepLinkLogger.debug("agent deep link prompt coalesced into active confirmation")
                return
            }

            let remaining = max(0, promptIntervalSeconds - elapsed)
            self.queueAgentDeepLinkPrompt(prompt, initialDelaySeconds: remaining)
            self.recordShareEvent("Queued local confirmation (\(message.count) chars).")
            self.deepLinkLogger.debug("agent deep link prompt queued due to rate limit")
            return
        }

        self.presentAgentDeepLinkPrompt(prompt)
        self.recordShareEvent("Awaiting local confirmation (\(message.count) chars).")
        self.deepLinkLogger.info("agent deep link requires local confirmation")
    }

    private func sendAgentRequest(link: AgentDeepLink) async throws {
        #if DEBUG
        if let testAgentRequestHandler {
            try await testAgentRequestHandler(link)
            return
        }
        #endif

        let json = try Self.encodePayload(link)
        let requestJSON = try Self.encodePayload(NodeEventParams(event: "agent.request", payloadjson: json))
        _ = try await self.nodeGateway.request(
            method: "node.event",
            paramsJSON: requestJSON,
            timeoutSeconds: Self.agentRequestNodeEventTimeoutSeconds)
    }

    func applyMainSessionKey(_ key: String?) {
        let trimmed = (key ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        let current = self.mainSessionBaseKey.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed == current { return }
        self.mainSessionBaseKey = trimmed
        self.synchronizeTalkSessionKey()
    }

    func approvePendingAgentDeepLinkPrompt() async {
        guard let prompt = pendingAgentDeepLinkPrompt else { return }
        self.pendingAgentDeepLinkPrompt = nil
        guard self.gatewayConnected else {
            self.recordShareEvent("Failed: gateway not connected.")
            self.deepLinkLogger.error("agent deep link approval failed: gateway not connected")
            return
        }
        await self.submitAgentDeepLink(prompt.request, messageCharCount: prompt.messagePreview.count)
    }

    func declinePendingAgentDeepLinkPrompt() {
        guard self.pendingAgentDeepLinkPrompt != nil else { return }
        self.pendingAgentDeepLinkPrompt = nil
        self.recordShareEvent("Cancelled: deep link confirmation declined.")
        self.deepLinkLogger.info("agent deep link cancelled by local user")
    }

    private func presentAgentDeepLinkPrompt(_ prompt: AgentDeepLinkPrompt) {
        self.lastAgentDeepLinkPromptAt = Date()
        self.pendingAgentDeepLinkPrompt = prompt
    }

    private func queueAgentDeepLinkPrompt(_ prompt: AgentDeepLinkPrompt, initialDelaySeconds: TimeInterval) {
        self.queuedAgentDeepLinkPrompt = prompt
        guard self.queuedAgentDeepLinkPromptTask == nil else { return }

        self.queuedAgentDeepLinkPromptTask = Task { [weak self] in
            guard let self else { return }
            let delayNs = UInt64(max(0, initialDelaySeconds) * 1_000_000_000)
            if delayNs > 0 {
                do {
                    try await Task.sleep(nanoseconds: delayNs)
                } catch {
                    return
                }
            }
            await self.deliverQueuedAgentDeepLinkPrompt()
        }
    }

    private func deliverQueuedAgentDeepLinkPrompt() async {
        defer { self.queuedAgentDeepLinkPromptTask = nil }
        let promptIntervalSeconds = 5.0
        while let prompt = queuedAgentDeepLinkPrompt {
            if self.pendingAgentDeepLinkPrompt != nil {
                do {
                    try await Task.sleep(nanoseconds: 200_000_000)
                } catch {
                    return
                }
                continue
            }

            let elapsed = Date().timeIntervalSince(self.lastAgentDeepLinkPromptAt)
            if elapsed < promptIntervalSeconds {
                let remaining = max(0, promptIntervalSeconds - elapsed)
                do {
                    try await Task.sleep(nanoseconds: UInt64(remaining * 1_000_000_000))
                } catch {
                    return
                }
                continue
            }

            self.queuedAgentDeepLinkPrompt = nil
            self.presentAgentDeepLinkPrompt(prompt)
            self.recordShareEvent("Awaiting local confirmation (\(prompt.messagePreview.count) chars).")
            self.deepLinkLogger.info("agent deep link queued prompt delivered")
        }
    }

    private func submitAgentDeepLink(_ link: AgentDeepLink, messageCharCount: Int) async {
        do {
            try await self.sendAgentRequest(link: link)
            self.recordShareEvent("Sent to gateway (\(messageCharCount) chars).")
            self.deepLinkLogger.info("agent deep link forwarded to gateway")
            self.openChatRequestID &+= 1
        } catch {
            self.recordShareEvent("Failed: \(error.localizedDescription)")
            self.deepLinkLogger.error("agent deep link send failed: \(error.localizedDescription, privacy: .public)")
        }
    }

    private func effectiveAgentDeepLinkForPrompt(_ link: AgentDeepLink) -> AgentDeepLink {
        // Links are untrusted until confirmed; strip delivery/routing knobs to reduce exfiltration risk.
        AgentDeepLink(
            message: link.message,
            sessionKey: link.sessionKey,
            thinking: link.thinking,
            deliver: false,
            to: nil,
            channel: nil,
            timeoutSeconds: link.timeoutSeconds,
            key: link.key)
    }
}

#if DEBUG
extension NodeAppModel {
    func _test_pttVoiceWakeLeaseCaptureIds() -> Set<String> {
        self.pttVoiceWakeLeaseCaptureId.map { [$0] } ?? []
    }

    func _test_forceTalkPermissionUpgradeRequest() -> Bool {
        self.forceOperatorTalkPermissionUpgradeRequest
    }

    /// Runs one Talk approval poll now, after any in-flight Talk reconnect, instead of after the
    /// timer and its 6 s throttle.
    func _test_pollTalkPermissionUpgradeNow() async {
        await self.talkPermissionUpgradeReconnectTask?.value
        self.lastTalkPermissionReconnectAttemptAt = nil
        await self.pollTalkPermissionUpgrade()
    }

    func _test_admitTalkAfterSessionHydration() async {
        if let chatSessionRoutingRestoreTask {
            await chatSessionRoutingRestoreTask.value
        }
        self.chatSessionRoutingRestoreTask = nil
        self.admitTalkAfterSessionHydration()
    }

    func _test_makeOperatorConnectOptions(
        clientId: String,
        displayName: String?,
        includeAdminScope: Bool = false,
        includeApprovalScope: Bool,
        forceExplicitScopes: Bool = false) -> GatewayConnectOptions
    {
        self.makeOperatorConnectOptions(
            clientId: clientId,
            displayName: displayName,
            includeAdminScope: includeAdminScope,
            includeApprovalScope: includeApprovalScope,
            forceExplicitScopes: forceExplicitScopes)
    }

    func _test_presentExecApprovalPrompt(_ prompt: ExecApprovalPrompt) {
        if self.currentExecApprovalGatewayStableID() == nil {
            self.connectedGatewayID = prompt.gatewayStableID
        }
        self.presentFetchedExecApprovalPrompt(prompt)
    }

    func _test_applyNodeGatewayConnectionError(_ error: Error) -> GatewayConnectionProblem {
        self.recordNodeGatewayConnectionError(error, route: nil)
    }

    func _test_pendingExecApprovalInboxItems() -> [(id: String, gatewayStableID: String)] {
        self.pendingExecApprovalInboxItems.map {
            (id: $0.prompt.id, gatewayStableID: $0.prompt.gatewayStableID)
        }
    }

    func _test_presentPendingExecApprovalFromInbox(
        approvalID: String,
        gatewayStableID: String)
    {
        guard let key = Self.execApprovalInboxKey(
            approvalID: approvalID,
            gatewayStableID: gatewayStableID)
        else { return }
        self.presentPendingExecApprovalFromInbox(key)
    }

    struct PendingExecApprovalStateSnapshot {
        let resolving: Bool
        let canDismiss: Bool
        let error: String?
        let resolved: String?
        let tone: ExecApprovalOutcomeTone?
    }

    func _test_pendingExecApprovalState() -> PendingExecApprovalStateSnapshot {
        PendingExecApprovalStateSnapshot(
            resolving: self.pendingExecApprovalPromptResolving,
            canDismiss: self.pendingExecApprovalPromptCanDismiss,
            error: self.pendingExecApprovalPromptErrorText,
            resolved: self.pendingExecApprovalPromptResolvedText,
            tone: self.pendingExecApprovalPromptOutcome?.tone)
    }

    nonisolated static func _test_decodePushRelayGatewayIdentity(_ json: String) throws -> PushRelayGatewayIdentity {
        try self.decodePushRelayGatewayIdentity(Data(json.utf8))
    }

    func _test_setPendingExecApprovalPromptUncertain(_ message: String) {
        guard let prompt = self.pendingExecApprovalPrompt else { return }
        self.markExecApprovalResolutionUncertain(
            approvalID: prompt.id,
            gatewayStableID: prompt.gatewayStableID,
            message: message)
    }

    /// The rejection a Gateway sends when its operator role policy needs a verified user, as the app maps it.
    func _debug_presentGatewayProblemForScreenshot() {
        self.lastGatewayProblem = GatewayConnectionProblemMapper.map(error: GatewayConnectAuthError(
            message: "operator role policies require a verified user identity for this authentication method; "
                + "reconnect through the trusted proxy or Tailscale, or use the shared gateway token/password",
            detailCode: GatewayConnectAuthDetailCode.authVerifiedUserRequired.rawValue,
            canRetryWithDeviceToken: false))
    }

    func _debug_presentNotificationPermissionGuidancePromptForScreenshot() {
        self.resetExecApprovalNotificationGuidanceSuppression()
        self.pendingNotificationPermissionGuidancePrompt =
            NotificationPermissionGuidancePrompt(approvalId: "screenshot-exec-approval")
    }

    func _test_recordPendingWatchExecApprovalRecoveryID(
        _ approvalId: String,
        gatewayDeviceId: String = "test-gateway-device")
    {
        self.appendPendingWatchExecApprovalRecoveryPush(ApprovalNotificationPrompt(
            approvalId: approvalId,
            gatewayDeviceId: gatewayDeviceId))
    }

    func _test_pendingWatchExecApprovalRecoveryIDs() -> [String] {
        self.pendingWatchExecApprovalRecoveryPushes.map(\.approvalId)
    }

    func _test_pendingPersistedExecApprovalReadbacks()
        -> [(approvalId: String, gatewayStableID: String)]
    {
        self.pendingPersistedExecApprovalReadbacks.map {
            (approvalId: $0.approvalId, gatewayStableID: $0.gatewayStableID)
        }
    }

    func _test_watchExecApprovalCacheIDs() -> [String] {
        self.watchExecApprovalPromptsByID.keys
            .map(\.rawValue)
            .sorted(by: ExecApprovalIdentifier.sortsBefore)
    }

    func _test_handleExecApprovalResolvedForCurrentGateway(
        approvalId: String,
        recoveryPushGatewayDeviceID: String?) async
    {
        await self.handleExecApprovalResolvedForCurrentGateway(
            approvalId: approvalId,
            recoveryPushGatewayDeviceID: recoveryPushGatewayDeviceID)
    }

    func _test_refreshWatchExecApprovalSnapshotOnDemand(
        _ event: WatchExecApprovalSnapshotRequestEvent) async
    {
        await self.refreshWatchExecApprovalSnapshotOnDemand(
            reason: "watch_request",
            requestId: event.requestId,
            requestGatewayStableID: event.gatewayStableID,
            heldApprovals: event.heldApprovals)
    }

    func _test_setUnifiedExecApprovalGetResponse(
        _ json: String?,
        beforeResponse: (@Sendable () async -> Void)? = nil)
    {
        guard let json else {
            self.testExecApprovalPromptFetchHandler = nil
            return
        }
        let response = Data(json.utf8)
        self.testExecApprovalPromptFetchHandler = { approvalID, gatewayStableID in
            await beforeResponse?()
            return Self.decodeUnifiedExecApprovalGet(
                response,
                approvalId: approvalID,
                gatewayStableID: gatewayStableID)
        }
    }

    func _test_setExecApprovalPromptFetchStale() {
        self.testExecApprovalPromptFetchHandler = { _, _ in .stale }
    }

    func _test_setExecApprovalPromptFetchFailure(_ message: String) {
        self.testExecApprovalPromptFetchHandler = { _, _ in .failed(message: message) }
    }

    func _test_setExecApprovalResolutionFailureHandler(
        _ handler: @escaping @Sendable (String, String, String) async -> String)
    {
        self.testExecApprovalResolutionHandler = { approvalID, _, decision, gatewayStableID in
            let message = await handler(approvalID, decision, gatewayStableID)
            return .failed(message: message)
        }
    }

    func _test_setExecApprovalResolutionUncertainHandler(
        _ handler: @escaping @Sendable (String, String, String) async -> String)
    {
        self.testExecApprovalResolutionHandler = { approvalID, _, decision, gatewayStableID in
            let message = await handler(approvalID, decision, gatewayStableID)
            return .uncertain(message: message)
        }
    }

    func _test_setExecApprovalResolutionSuccessHandler(
        _ handler: @escaping @Sendable (String, ApprovalKind, String, String) async -> Void)
    {
        self.testExecApprovalResolutionHandler = { approvalID, kind, decision, gatewayStableID in
            await handler(approvalID, kind, decision, gatewayStableID)
            guard let approvalDecision = ApprovalDecision(rawValue: decision) else {
                return .failed(message: "invalid_test_decision")
            }
            return .resolved(
                ExecApprovalTerminalResult(
                    id: approvalID,
                    kind: kind,
                    verdict: .decided(approvalDecision),
                    resolvedAtMs: 1),
                applied: true)
        }
    }

    /// Routes DEBUG resolves through the production unknown-ack path: the write settles
    /// immediately, then canonical readback (the DEBUG fetch handler) classifies the
    /// outcome while the attempt lease is still active.
    func _test_setExecApprovalResolutionUnknownAck() {
        self.testExecApprovalResolutionReconcilesUnknownAck = true
        self.testExecApprovalResolutionHandler = { _, _, _, _ in
            .failed(message: "unknown_ack_outcome_replaced_by_readback")
        }
    }

    func _test_setUnifiedExecApprovalGetResponses(
        _ responses: [(approvalID: String, json: String)],
        beforeResponse: (@Sendable (String) async -> Void)? = nil,
        listResponses: [String: String] = [:],
        beforeListResponse: (@Sendable (String) async -> Void)? = nil)
    {
        self.testApprovalInboxListHandler = listResponses.isEmpty ? nil : { method in
            await beforeListResponse?(method)
            guard let json = listResponses[method] else { throw URLError(.unsupportedURL) }
            return Data(json.utf8)
        }
        let keyedResponses = responses.compactMap { response -> (ExecApprovalIdentifier.Key, Data)? in
            guard let approvalID = ExecApprovalIdentifier.key(response.approvalID) else { return nil }
            return (approvalID, Data(response.json.utf8))
        }
        self.testExecApprovalPromptFetchHandler = { approvalID, gatewayStableID in
            await beforeResponse?(approvalID)
            guard let approvalKey = ExecApprovalIdentifier.key(approvalID),
                  let response = keyedResponses.first(where: { $0.0 == approvalKey })?.1
            else {
                return .failed(message: "missing_test_response")
            }
            return Self.decodeUnifiedExecApprovalGet(
                response,
                approvalId: approvalID,
                gatewayStableID: gatewayStableID)
        }
    }

    func _test_presentExecApprovalNotificationPrompt(_ push: ApprovalNotificationPrompt) async {
        await self.presentExecApprovalPrompt(
            approvalId: push.approvalId,
            notificationPush: push,
            expectedOperatorRoute: nil,
            shouldContinue: { true })
    }

    @discardableResult
    func _test_applyLegacyExecApprovalTerminal(
        approvalID: String,
        decision: ApprovalDecision,
        expectedGatewayStableID: String? = nil) async -> Bool
    {
        guard let gatewayStableID = expectedGatewayStableID ?? self.currentExecApprovalGatewayStableID() else {
            return false
        }
        let terminal = ExecApprovalTerminalResult(
            id: approvalID,
            kind: .exec,
            verdict: .decided(decision),
            resolvedAtMs: 1)
        let outcome = await self.applyCanonicalExecApprovalTerminal(
            terminal,
            source: .gateway,
            gatewayStableID: gatewayStableID)
        if case .resolved = outcome {
            return true
        }
        return false
    }

    func _test_pendingExecApprovalIDsForWatchRecovery() async -> [String] {
        await self.pendingExecApprovalPushesForWatchRecovery().map(\.approvalId)
    }

    static func _test_makeExecApprovalPrompt(
        id: String,
        gatewayStableID: String = "test-gateway",
        kind: ApprovalKind = .exec,
        commandText: String,
        warningText: String? = nil,
        allowedDecisions: [String] = ["allow-once", "deny"],
        host: String? = "gateway",
        nodeId: String? = nil,
        agentId: String? = "main",
        descriptionText: String? = nil,
        pluginId: String? = nil,
        toolName: String? = nil,
        pluginSeverity: String? = nil,
        expiresAtMs: Int64?) -> ExecApprovalPrompt?
    {
        self.makeExecApprovalPrompt(ExecApprovalPrompt(
            id: id,
            kind: kind.rawValue,
            gatewayStableID: gatewayStableID,
            commandText: commandText,
            commandPreview: nil,
            warningText: warningText,
            allowedDecisions: allowedDecisions,
            host: host,
            nodeId: nodeId,
            agentId: agentId,
            expiresAtMs: expiresAtMs,
            descriptionText: descriptionText,
            pluginId: pluginId,
            toolName: toolName,
            pluginSeverity: pluginSeverity))
    }

    static func _test_decodeUnifiedExecApprovalPrompt(
        _ json: String,
        approvalID: String,
        gatewayStableID: String = "test-gateway") throws -> ExecApprovalPrompt?
    {
        let result = try JSONDecoder().decode(ApprovalGetResult.self, from: Data(json.utf8))
        guard case let .pending(snapshot) = result.approval else { return nil }
        return self.makeExecApprovalPrompt(
            from: snapshot,
            expectedApprovalID: approvalID,
            gatewayStableID: gatewayStableID)
    }

    static func _test_decodeUnifiedExecApprovalResolution(
        _ json: String,
        approvalID: String) throws
        -> (applied: Bool, status: String, decision: String?, text: String)?
    {
        let result = try JSONDecoder().decode(ApprovalResolveResult.self, from: Data(json.utf8))
        guard let terminal = self.makeExecApprovalTerminalResult(
            from: result.approval,
            expectedApprovalID: approvalID)
        else {
            return nil
        }
        return (
            applied: result.applied,
            status: terminal.verdict.status,
            decision: terminal.verdict.decision,
            text: self.execApprovalTerminalText(terminal, alreadyResolved: !result.applied))
    }

    static func _test_isValidUnifiedExecApprovalResolveAck(
        _ json: String,
        approvalID: String,
        attemptedDecision: ApprovalDecision) throws -> Bool
    {
        let result = try JSONDecoder().decode(ApprovalResolveResult.self, from: Data(json.utf8))
        guard let terminal = self.makeExecApprovalTerminalResult(
            from: result.approval,
            expectedApprovalID: approvalID)
        else { return false }
        return self.isValidUnifiedExecApprovalResolveAck(
            result: result,
            terminal: terminal,
            attemptedDecision: attemptedDecision)
    }

    func _test_applyUnifiedExecApprovalResolveResult(
        _ json: String,
        approvalID: String,
        attemptedDecision: ApprovalDecision) async throws -> Bool
    {
        let result = try JSONDecoder().decode(ApprovalResolveResult.self, from: Data(json.utf8))
        guard let terminal = Self.makeExecApprovalTerminalResult(
            from: result.approval,
            expectedApprovalID: approvalID)
        else { return false }
        guard Self.isValidUnifiedExecApprovalResolveAck(
            result: result,
            terminal: terminal,
            attemptedDecision: attemptedDecision)
        else { return false }
        guard let gatewayStableID = self.currentExecApprovalGatewayStableID() else { return false }
        _ = await self.applyCanonicalExecApprovalTerminal(
            terminal,
            source: result.applied ? .iphone : .anotherReviewer,
            gatewayStableID: gatewayStableID)
        return true
    }

    nonisolated static func _test_execApprovalRPCFamily(
        unifiedGet: Bool?,
        unifiedResolve: Bool?,
        legacyGet: Bool?,
        legacyResolve: Bool?) -> String
    {
        switch self.selectExecApprovalRPCFamily(
            unifiedGet: unifiedGet,
            unifiedResolve: unifiedResolve,
            legacyGet: legacyGet,
            legacyResolve: legacyResolve)
        {
        case .unified:
            "unified"
        case .legacy:
            "legacy"
        case .unavailable:
            "unavailable"
        }
    }

    static func _test_resetPersistedWatchExecApprovalBridgeState() {
        UserDefaults.standard.removeObject(forKey: self.watchExecApprovalBridgeStateKey)
    }

    static func _test_setPersistedWatchExecApprovalBridgeStateJSON(_ json: String) {
        UserDefaults.standard.set(
            Data(json.utf8),
            forKey: self.watchExecApprovalBridgeStateKey)
    }

    func _test_shouldRequestStoredOperatorApprovalScope(
        gatewayID: String,
        forceTalkPermissionUpgradeRequest: Bool = false) -> Bool
    {
        self.shouldRequestOperatorApprovalScope(
            gatewayID: gatewayID,
            token: nil,
            password: nil,
            forceTalkPermissionUpgradeRequest: forceTalkPermissionUpgradeRequest)
    }

    func _test_shouldRequestStoredOperatorAdminScope(gatewayID: String) -> Bool {
        self.shouldRequestOperatorAdminScope(gatewayID: gatewayID, token: nil, password: nil)
    }

    func _test_completeSuccessfulGatewayAuthHandoff(
        authRoles: (received: Set<String>, persisted: Set<String>),
        nodeOptions: GatewayConnectOptions) async -> GatewayConnectOptions?
    {
        guard let stableID = activeGatewayConnectConfig?.effectiveStableID else { return nil }
        return await self.completeSuccessfulGatewayAuthHandoff(
            stableID: stableID,
            routeGeneration: self.gatewayRouteGeneration,
            authRoles: authRoles,
            nodeOptions: nodeOptions)
    }

    func _test_replaceNodeSocket() async {
        await self.nodeGateway.recoverAfterSuspension(replacing: self.nodeGateway.currentRoute())
    }

    func _test_hasGatewayLoopTasks() -> (node: Bool, operator: Bool) {
        (self.nodeGatewayTask != nil, self.operatorGatewayTask != nil)
    }

    func _test_setGatewayLoopTasks(
        node: Task<Void, Never>?,
        operator: Task<Void, Never>? = nil)
    {
        self.nodeGatewayTask = node
        self.operatorGatewayTask = `operator`
    }

    func _test_setGatewaySessionResetTask(_ task: Task<Void, Never>?) {
        self.gatewaySessionResetGeneration &+= 1
        let resetGeneration = self.gatewaySessionResetGeneration
        guard let task else {
            self.gatewaySessionResetTask = nil
            return
        }
        self.gatewaySessionResetTask = Task {
            await task.value
            if self.gatewaySessionResetGeneration == resetGeneration {
                self.gatewaySessionResetTask = nil
            }
        }
    }
}
#endif
