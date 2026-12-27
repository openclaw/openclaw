import Foundation
import Observation
import OpenClawChatUI
import OpenClawKit
import OpenClawProtocol

/// Structured "Connect your AI" onboarding step.
///
/// Detects reusable AI access and hosts the Gateway's interactive activation
/// wizard. The Gateway owns capability review and only saves a model after a
/// live completion; the app preserves route ownership across delayed responses.
@MainActor
@Observable
final class OnboardingAISetupModel {
    private(set) var phase: Phase = .idle {
        didSet { OnboardingController.shared.busyReason = self.busyReason }
    }

    private(set) var candidates: [Candidate] = []
    private(set) var unavailableCandidates: [UnavailableCandidate] = []
    private(set) var manualProviders: [ManualProvider] = []
    private(set) var authOptions: [AuthOption] = []
    private(set) var recommendedInstalls: [RecommendedInstall] = []
    private(set) var detectedPrepareOptions: [PrepareOption]?
    private(set) var prepareAvailable = false
    private(set) var activeAuthOption: AuthOption?
    /// The name the user picked, such as ChatGPT, used in sign-in errors instead of the option's own label.
    private var authDisplayName: String?
    private(set) var providerWizardKind: ProviderWizardKind?
    private(set) var authStep: WizardStep?
    private(set) var authError: Failure?
    private(set) var providerAuthCancellation: ProviderAuthCancellation?
    private(set) var authBusy = false {
        didSet { OnboardingController.shared.busyReason = self.busyReason }
    }

    var authText = ""
    var authSelection = 0
    var authConfirmation = false
    private(set) var providerCatalogLoaded = false
    private(set) var providerCatalogError: String?
    private(set) var statuses: [String: CandidateStatus] = [:]
    private(set) var selectedKind: String?
    private(set) var detectError: Failure?

    /// Only a complete scan can establish that an app is absent. Connection errors also use detectError.
    enum DiscoveryState: Equatable {
        case pending
        case failed(refreshID: UUID?)
        case complete(refreshID: UUID?)
    }

    private(set) var discoveryState: DiscoveryState = .pending
    /// Known choices are usable while Gateway discovery still runs.
    private(set) var discovering = false
    private(set) var pendingActivationVerification = false
    private(set) var waitingForPendingActivationDeadline = false
    private(set) var configuredGatewayBlocker: ConfiguredGatewayBlocker?

    var manualProviderID = ""
    var manualKey: String = ""
    private(set) var manualTesting = false {
        didSet { OnboardingController.shared.busyReason = self.busyReason }
    }

    private(set) var manualError: Failure?

    /// Called when a candidate connects so the page can advance.
    var onConnected: (() -> Void)?
    /// Mutating attempts request a route-bound wakeup for uncertain results.
    /// Read-only verification leaves automatic recovery to its caller.
    var onPendingActivationDeadline: ((Date, String) -> Void)?

    private let gateway: GatewayConnection
    private var detectTimeoutMs: Int {
        NativeTimeouts.milliseconds(
            "macos.onboarding.detect", default: Self.setupDetectionRequestTimeoutMs, defaults: self.defaults)
    }

    private var leaseTimeoutMs: Int {
        NativeTimeouts.milliseconds("macos.gateway.lease", default: 5000, defaults: self.defaults)
    }

    private let defaults: UserDefaults
    private let routeIdentityProvider: @MainActor () -> String?
    private let connectionModeProvider: @MainActor () -> AppState.ConnectionMode
    var gatewayIsRemote: Bool {
        self.connectionModeProvider() == .remote
    }

    private var started = false
    private var attemptToken = UUID()
    @ObservationIgnored private var pendingVerification: PendingVerification?
    @ObservationIgnored private var pendingActivationOwner: OnboardingSystemAgentResumeStore.ActivationOwner?
    @ObservationIgnored private var pendingVerificationModelRef: String?
    @ObservationIgnored private var pendingVerificationModelTarget: ModelTarget?
    @ObservationIgnored private var completedHandoff: CompletedHandoff?
    @ObservationIgnored private var pendingActivationRequiresFreshActivation = false
    @ObservationIgnored private var serverLease: GatewayConnection.ServerLease?
    @ObservationIgnored private var lastDetectedActivationState: PersistedActivationState?
    @ObservationIgnored private var detectionID: UUID?
    @ObservationIgnored private var activationWizardCompletion: CheckedContinuation<ActivateResult, Error>?
    @ObservationIgnored private var authSessionID: String?
    @ObservationIgnored private var authAttemptID = UUID()
    @ObservationIgnored private var authRequestID: UUID?
    @ObservationIgnored private var browserInputRead: Task<Void, Never>?
    /// Only a just-completed provider flow may trust setupComplete without re-probing.
    @ObservationIgnored private var providerAuthReconciliationPending: ProviderAuthReconciliation?

    init(
        gateway: GatewayConnection = .shared,
        defaults: UserDefaults = AppDefaults.standard,
        routeIdentityProvider: @escaping @MainActor () -> String? = {
            OnboardingSystemAgentResumeStore.selectedRouteIdentity()
        },
        connectionModeProvider: @escaping @MainActor () -> AppState.ConnectionMode = {
            AppStateStore.shared.connectionMode
        })
    {
        self.gateway = gateway
        self.defaults = defaults
        self.routeIdentityProvider = routeIdentityProvider
        self.connectionModeProvider = connectionModeProvider
    }

    var automaticSetupIntent: SetupIntent {
        self.started || self.waitingForPendingActivationDeadline ? .resumePending : .startSetup
    }

    func startIfNeeded() {
        guard self.automaticSetupIntent == .startSetup || self.configuredGatewayBlocker != nil else { return }
        self.resumeSetup(intent: self.automaticSetupIntent)
    }

    /// Retry the same explicit refresh only after its own scan failed, not after a failed activation.
    func retryDiscovery() {
        if case let .failed(refreshID) = self.discoveryState {
            self.retryFromScratch(refreshID: refreshID)
        } else {
            self.retryFromScratch()
        }
    }

    func retryFromScratch(refreshID: UUID? = nil) {
        // The configured-Gateway preflight has its own read-only retry. Never
        // turn an unavailable agents.list response into setup mutation.
        guard self.configuredGatewayBlocker == nil else { return }
        guard !self.waitingForPendingActivationDeadline else { return }
        if self.pendingActivationVerification {
            self.detectError = nil
            self.phase = .detecting
            guard let context = self.captureAttemptContext() else { return }
            Task {
                let outcome = await self.verifyPendingConfiguredInference()
                guard self.isCurrentAttempt(context), !Task.isCancelled else { return }
                if case let .freshSetupAllowed(context) = outcome {
                    self.resumeSetup(ifCurrent: context)
                } else if self.waitingForPendingActivationDeadline,
                          let deadline = self.activePendingActivationDeadline(for: context.routeIdentity)
                {
                    self.onPendingActivationDeadline?(deadline, context.routeIdentity)
                }
            }
            return
        }
        self.resetForGatewayChange()
        self.scheduleDetection(refreshID: refreshID)
    }

    func waitForPendingActivationDeadline() {
        guard !self.connected,
              self.phase != .testing,
              !self.manualTesting,
              !self.pendingActivationVerification,
              let routeIdentity = routeIdentityProvider(),
              activePendingActivationDeadline(for: routeIdentity) != nil
        else { return }
        if !self.waitingForPendingActivationDeadline {
            self.resetForGatewayChange(clearPendingHandoff: false)
        }
        self.beginPendingActivationDeadlineWait()
    }

    func enterConfiguredGatewayBlocker(_ blocker: ConfiguredGatewayBlocker, failure: Failure? = nil) {
        // Retire stale route work without turning a prior attempt back into first
        // setup. Only an initial blocked probe remains eligible for automatic testing.
        let started = self.started
        self.resetForGatewayChange(clearPendingHandoff: false)
        self.started = started
        self.configuredGatewayBlocker = blocker
        self.phase = .ready
        self.detectError = failure
    }

    func beginConfiguredGatewayProbeRetry() {
        guard self.configuredGatewayBlocker != nil else { return }
        self.phase = .detecting
        self.detectError = nil
    }

    /// Restore only the pending handoff state. A configured model label is not
    /// proof that the ambiguous activation completed or that inference works.
    func resumeConfiguredInference(modelRef: String, modelTarget: ModelTarget? = nil) {
        let model = modelRef.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !model.isEmpty else { return }
        // Reconnects and page changes can discover the same pending handoff
        // repeatedly. Keep the first attempt and let every caller await it.
        guard self.waitingForPendingActivationDeadline || !self.ownsInferenceTransition else { return }
        let routeIdentity = self.routeIdentityProvider()
        let pendingState = OnboardingSystemAgentResumeStore.pendingState(
            for: routeIdentity,
            defaults: self.defaults)
        let inMemoryOwner = self.waitingForPendingActivationDeadline ? nil : self.pendingActivationOwner
        let activationOwner = inMemoryOwner ?? OnboardingSystemAgentResumeStore.activationOwner(
            for: routeIdentity,
            defaults: self.defaults)
        // A completed receipt may resume only after live inference and an exact
        // owner check. Other relaunched states must repeat activation because a
        // model label alone does not prove which attempt committed it.
        let requiresFreshActivation = inMemoryOwner != nil || pendingState != .none
        let failure = self.detectError
        self.resetForGatewayChange(clearPendingHandoff: false)
        self.detectError = failure
        // resetForGatewayChange retires the async attempt but the route-owned
        // durable receipt above must survive into this reconciliation attempt.
        self.pendingActivationOwner = activationOwner
        self.pendingVerificationModelRef = model
        self.pendingVerificationModelTarget = modelTarget
        self.pendingActivationRequiresFreshActivation = requiresFreshActivation
        self.started = true
        self.pendingActivationVerification = true
        self.phase = .detecting
    }

    /// Reconcile an ambiguous activation on the same Gateway route. A live turn
    /// is necessary, but only a matching durable completion receipt may hand off.
    /// Otherwise the caller decides whether to repeat activation on this exact attempt.
    @discardableResult
    func verifyPendingConfiguredInference() async -> PendingVerificationOutcome {
        guard self.pendingActivationVerification,
              let context = captureAttemptContext()
        else { return .superseded }
        if let pendingVerification, pendingVerification.context == context {
            let outcome = await pendingVerification.task.value
            guard isCurrentAttempt(context), !Task.isCancelled else { return .superseded }
            return outcome
        }
        let task = Task { @MainActor [weak self] in
            guard let self else { return PendingVerificationOutcome.superseded }
            return await self.performPendingConfiguredInferenceVerification(context: context)
        }
        pendingVerification = PendingVerification(context: context, task: task)
        let outcome = await task.value
        if pendingVerification?.context == context {
            pendingVerification = nil
        }
        guard isCurrentAttempt(context), !Task.isCancelled else { return .superseded }
        if case .freshSetupAllowed = outcome {
            self.waitingForPendingActivationDeadline = false
            self.phase = .ready
            if self.detectError == nil {
                self.detectError = Failure(
                    summary: "The previous AI setup result could not be confirmed. Choose a connection to test again.",
                    detail: nil)
            }
        }
        return outcome
    }

    func resumeSetup(ifCurrent context: AttemptContext? = nil, intent: SetupIntent = .resumePending) {
        guard let context = context ?? self.captureAttemptContext(),
              self.isCurrentAttempt(context), !Task.isCancelled else { return }
        if OnboardingSystemAgentResumeStore.pendingState(for: context.routeIdentity, defaults: self.defaults) != .none {
            // A new receipt can arrive after verification returned. Its owner
            // must be reconciled before this caller may start another activation.
            let deadline = self.activePendingActivationDeadline(for: context.routeIdentity) ?? Date()
            self.beginPendingActivationDeadlineWait()
            self.onPendingActivationDeadline?(deadline, context.routeIdentity)
            return
        }
        let failure = self.detectError
        self.resetForGatewayChange(clearPendingHandoff: false)
        self.detectError = failure
        self.scheduleDetection(intent: intent)
    }

    private func performPendingConfiguredInferenceVerification(
        context: AttemptContext) async -> PendingVerificationOutcome
    {
        guard self.pendingActivationVerification, isCurrentAttempt(context), !Task.isCancelled else {
            return .superseded
        }
        self.phase = .detecting
        let lease: GatewayConnection.ServerLease
        do {
            lease = try await self.gateway.acquireServerLease()
        } catch {
            guard isCurrentAttempt(context), !Task.isCancelled else { return .superseded }
            self.detectError = Self.transportFailure(
                "The selected Gateway changed before inference could be verified. Try again.")
            return self.pendingVerificationFailureOutcome(context: context)
        }
        guard await self.gateway.isCurrentServerLease(lease),
              isCurrentAttempt(context), !Task.isCancelled
        else { return .superseded }
        if let activationOwner = pendingActivationOwner {
            let currentFingerprint = await gateway.activationOwnershipFingerprint(ifCurrentServerLease: lease)
            guard isCurrentAttempt(context), !Task.isCancelled else { return .superseded }
            guard activationOwner.isUnbound || currentFingerprint != nil else {
                self.phase = .ready
                self.detectError = Self.transportFailure(
                    "Secure storage is unavailable, so OpenClaw cannot verify which Gateway completed AI setup.")
                return .notConnected
            }
            if activationOwner.isUnbound || activationOwner.routeFingerprint != currentFingerprint {
                // Missing or replaced bindings cannot authorize a handoff, but
                // their active attempts still own the full mutation lease.
                self.pendingActivationVerification = false
                if self.activePendingActivationDeadline(for: context.routeIdentity) != nil {
                    self.beginPendingActivationDeadlineWait()
                    return .notConnected
                }
                clearPendingHandoff(ifOwnedBy: context, activationOwner: activationOwner)
                self.detectError = activationOwner.isUnbound ? self.detectError : Self.transportFailure(
                    "The Gateway authentication changed while AI setup was finishing. Test it again.")
                return .freshSetupAllowed(context)
            }
        }
        do {
            let activationModel = OnboardingSystemAgentResumeStore.activationModel(
                for: context.routeIdentity,
                activationOwner: self.pendingActivationOwner,
                defaults: self.defaults)
            let hasActivationOwner = self.pendingActivationOwner != nil
            // Ownerless legacy receipts do not identify the current configured
            // inference role; only an owned activation overrides the preflight.
            let modelTarget = hasActivationOwner
                ? activationModel?.modelTarget : self.pendingVerificationModelTarget
            // A manual utility request may not know its model yet; the preflight
            // model can be an existing primary and must not become its expected ref.
            let expectedModel = hasActivationOwner && modelTarget == .utility
                ? activationModel?.utilityModel : self.pendingVerificationModelRef
            let data = try await gateway.request(
                method: "openclaw.setup.verify",
                params: modelTarget == .utility ? ["modelTarget": AnyCodable("utility")] : [:],
                timeoutMs: Double(NativeTimeouts.milliseconds(
                    "macos.onboarding.verify", default: 150_000, defaults: self.defaults)),
                ifCurrentServerLease: lease)
            guard await self.gateway.isCurrentServerLease(lease),
                  isCurrentAttempt(context),
                  !Task.isCancelled
            else { return .superseded }
            let result = try JSONDecoder().decode(ActivateResult.self, from: data)
            if result.verifies(
                modelRef: expectedModel,
                modelTarget: modelTarget),
                let modelRef = result.modelRef
            {
                let pendingState = OnboardingSystemAgentResumeStore.pendingState(
                    for: context.routeIdentity,
                    defaults: self.defaults)
                switch pendingState {
                case .activating, .verified:
                    // This proves inference works, but not that the dropped
                    // activation stopped mutating. Preserve its deadline.
                    OnboardingSystemAgentResumeStore.markVerified(
                        ifOwnedBy: context.routeIdentity,
                        activationOwner: self.pendingActivationOwner,
                        defaults: self.defaults)
                    self.pendingActivationVerification = false
                    self.detectError = nil
                    self.beginPendingActivationDeadlineWait()
                    return .notConnected
                case .activationExpired, .none:
                    if self.pendingActivationRequiresFreshActivation {
                        self.pendingActivationVerification = false
                        clearPendingHandoff(ifOwnedBy: context)
                        return .freshSetupAllowed(context)
                    }
                case .completed:
                    guard let receiptOwner = self.pendingActivationOwner, !receiptOwner.isUnbound
                    else {
                        // Ownerless and unbound receipts carry no auth binding,
                        // so they can belong to replaced credentials on this
                        // route. Never let one authorize a handoff — repeat a
                        // fresh activation instead.
                        self.pendingActivationVerification = false
                        clearPendingHandoff(ifOwnedBy: context)
                        return .freshSetupAllowed(context)
                    }
                    finishConnected(
                        kind: "existing-model",
                        activationOwner: receiptOwner,
                        handoff: Self.activationHandoff(modelTarget: result.modelTarget))
                    if self.connected {
                        return .connected
                    }
                    // The receipt owner changed while verification was in flight.
                    // Adopt it only for a fresh verification; this result cannot attest it.
                    self.retainCompletedReceiptForRetry(context: context)
                    return .notConnected
                }
                self.acceptVerifiedPendingInference(modelRef: modelRef, modelTarget: result.modelTarget)
                return self.connected ? .connected : .superseded
            }
            self.detectError = result.ok
                ? Self.transportFailure("The Gateway verified a different AI setup route. Try again.")
                : Self.failure(label: "Configured AI", status: result.status, error: result.error)
            return self.pendingVerificationFailureOutcome(context: context)
        } catch {
            guard isCurrentAttempt(context), !Task.isCancelled else { return .superseded }
            // A failed read-only verification never proves activation failed.
            // Keep the marker and let Try again repeat this same verification.
            self.detectError = Self.transportFailure(error.localizedDescription)
            return self.pendingVerificationFailureOutcome(context: context)
        }
    }

    private func pendingVerificationFailureOutcome(
        context: AttemptContext) -> PendingVerificationOutcome
    {
        self.phase = .ready
        switch OnboardingSystemAgentResumeStore.pendingState(
            for: context.routeIdentity,
            defaults: self.defaults)
        {
        case .activating, .verified:
            // The dropped activation may still be writing config or credentials.
            // Verification may repeat, but mutation stays blocked until its lease ends.
            if let activationOwner = pendingActivationOwner,
               !OnboardingSystemAgentResumeStore.isOwned(
                   by: activationOwner,
                   for: context.routeIdentity,
                   defaults: defaults)
            {
                self.pendingActivationVerification = false
                self.beginPendingActivationDeadlineWait()
                return .notConnected
            }
            self.pendingActivationVerification = true
            return .notConnected
        case .completed:
            // Completion is durable proof that activation returned success. A
            // read-only transport failure cannot authorize replacement setup.
            self.retainCompletedReceiptForRetry(context: context)
            return .notConnected
        case .activationExpired, .none:
            self.pendingActivationVerification = false
            clearPendingHandoff(ifOwnedBy: context)
            return .freshSetupAllowed(context)
        }
    }

    private func retainCompletedReceiptForRetry(context: AttemptContext) {
        self.pendingActivationOwner = OnboardingSystemAgentResumeStore.activationOwner(
            for: context.routeIdentity,
            defaults: self.defaults)
        self.pendingActivationRequiresFreshActivation = true
        self.pendingActivationVerification = true
    }

    private func activePendingActivationDeadline(for routeIdentity: String) -> Date? {
        switch OnboardingSystemAgentResumeStore.pendingState(
            for: routeIdentity,
            defaults: self.defaults)
        {
        case let .activating(deadline), let .verified(deadline):
            deadline
        case .activationExpired, .completed, .none:
            nil
        }
    }

    private func beginPendingActivationDeadlineWait() {
        self.waitingForPendingActivationDeadline = true
        self.phase = .detecting
    }

    private func retainAmbiguousActivation(
        _ failure: Failure,
        ifOwnedBy context: AttemptContext,
        activationOwner: OnboardingSystemAgentResumeStore.ActivationOwner,
        modelTarget: ModelTarget?,
        utilityModel: String?,
        activationDeadline: Date)
    {
        guard isCurrentAttempt(context) else { return }
        self.detectError = failure
        self.pendingActivationVerification = true
        let recheckDeadline: Date
        switch OnboardingSystemAgentResumeStore.pendingState(
            for: context.routeIdentity,
            defaults: self.defaults)
        {
        case let .activating(deadline), let .verified(deadline):
            // Another process can replace this lease. Our result may neither
            // complete nor clear that owner, but must still wait for its deadline.
            self.pendingActivationVerification = OnboardingSystemAgentResumeStore.isOwned(
                by: activationOwner,
                for: context.routeIdentity,
                defaults: self.defaults)
            recheckDeadline = deadline
        case .none:
            // Restore a marker cleared while the dispatched handler was still
            // returning, then probe immediately without shortening its lease.
            OnboardingSystemAgentResumeStore.restorePending(
                routeIdentity: context.routeIdentity,
                activationOwner: activationOwner,
                modelTarget: modelTarget,
                utilityModel: utilityModel,
                deadline: activationDeadline,
                defaults: self.defaults)
            recheckDeadline = Date()
        case .activationExpired, .completed:
            // A dispatched handler may still commit. Probe observed Gateway
            // state before a caller decides whether to activate again.
            recheckDeadline = Date()
        }
        self.beginPendingActivationDeadlineWait()
        self.onPendingActivationDeadline?(recheckDeadline, context.routeIdentity)
    }

    /// Live verification without an activation owner reopens pre-existing inference.
    func acceptVerifiedPendingInference(modelRef: String, modelTarget: ModelTarget? = nil) {
        let model = modelRef.trimmingCharacters(in: .whitespacesAndNewlines)
        guard self.pendingActivationVerification, !model.isEmpty else { return }
        guard self.pendingActivationOwner == nil else { return }
        finishConnected(
            kind: "existing-model",
            handoff: modelTarget == .utility ? .custodianOnboarding : .dashboard)
    }

    /// Clear only the completed receipt created by this setup attempt.
    /// A replacement activation on the same route retains its own receipt.
    func clearCompletedHandoffIfOwned() {
        guard let completedHandoff else { return }
        OnboardingSystemAgentResumeStore.clear(
            ifOwnedBy: completedHandoff.routeIdentity,
            activationOwner: completedHandoff.activationOwner,
            defaults: self.defaults)
        self.completedHandoff = nil
    }

    /// Cancel route-bound work and discard results that belong to the previous Gateway.
    func resetForGatewayChange(clearPendingHandoff: Bool = true) {
        finishActivationWizard(.failure(CancellationError()))
        let authSessionToCancel = self.authSessionID
        let authServerLease = self.serverLease
        if clearPendingHandoff, let routeIdentity = routeIdentityProvider() {
            OnboardingSystemAgentResumeStore.clear(
                ifOwnedBy: routeIdentity,
                activationOwner: self.pendingActivationOwner,
                defaults: self.defaults)
        }
        self.attemptToken = UUID()
        self.pendingVerification?.task.cancel()
        self.pendingVerification = nil
        self.pendingActivationOwner = nil
        self.pendingVerificationModelRef = nil
        self.pendingVerificationModelTarget = nil
        self.completedHandoff = nil
        self.pendingActivationRequiresFreshActivation = false
        self.lastDetectedActivationState = nil
        self.started = false
        self.phase = .idle
        self.candidates = []
        self.unavailableCandidates = []
        self.manualProviders = []
        self.authOptions = []
        self.recommendedInstalls = []
        self.detectedPrepareOptions = nil
        self.prepareAvailable = false
        self.clearProviderAuth()
        self.providerAuthReconciliationPending = nil
        self.providerCatalogLoaded = false
        self.providerCatalogError = nil
        self.statuses = [:]
        self.selectedKind = nil
        self.detectError = nil
        self.detectionID = nil
        self.discoveryState = .pending
        self.discovering = false
        self.pendingActivationVerification = false
        self.waitingForPendingActivationDeadline = false
        self.configuredGatewayBlocker = nil
        self.serverLease = nil
        self.manualProviderID = ""
        self.manualKey = ""
        self.manualError = nil
        self.manualTesting = false
        if let authSessionToCancel, let authServerLease {
            Task {
                await self.gateway.cancelWizardSession(authSessionToCancel, on: authServerLease)
            }
        }
    }
}

extension OnboardingAISetupModel {
    func detectConnections(intent: SetupIntent = .startSetup) async {
        guard let context = captureAttemptContext() else {
            self.failDetectionForMissingRoute()
            return
        }
        await self.detectConnections(context: context, intent: intent)
    }

    private func scheduleDetection(
        intent: SetupIntent = .startSetup,
        preparedChoiceID: String? = nil,
        preparedProviderLabel: String? = nil,
        refreshID: UUID? = nil)
    {
        self.started = true
        self.phase = .detecting
        guard let context = captureAttemptContext() else {
            self.failDetectionForMissingRoute()
            return
        }
        Task {
            await self.detectConnections(
                context: context,
                intent: intent,
                preparedChoiceID: preparedChoiceID,
                preparedProviderLabel: preparedProviderLabel,
                refreshID: refreshID)
        }
    }

    private func detectConnections(
        context: AttemptContext,
        intent: SetupIntent,
        preparedChoiceID: String? = nil,
        preparedProviderLabel: String? = nil,
        refreshID: UUID? = nil) async
    {
        // Gateway awaits can yield to a route reset or cancellation. Revalidate
        // before every activation side effect so stale attempts cannot hand off.
        guard self.isCurrentAttempt(context), !Task.isCancelled else { return }
        self.phase = .detecting
        // The latest detection owns the results; an older scan may predate a
        // choice the person made while it ran.
        let detection = UUID()
        self.detectionID = detection
        self.discoveryState = .pending
        self.discovering = false
        defer { if self.detectionID == detection { self.discovering = false } }
        // Reconciliation refreshes choices, not mutation authority. Keep its
        // recorded failure until the operator explicitly starts another test.
        if intent == .startSetup { self.detectError = nil }
        self.providerCatalogError = nil
        do {
            let lease = try await gateway.acquireServerLease()
            guard self.isCurrentAttempt(context), !Task.isCancelled else { return }
            // Known sign-in and API-key choices need no probe. Offer them while
            // discovery runs; recovery flows keep waiting for the full result.
            let options: Task<Void, Never>? = if intent == .startSetup, preparedChoiceID == nil,
                                                 self.providerAuthReconciliationPending == nil,
                                                 await self.gateway.supportsServerMethod(
                                                     "openclaw.setup.options",
                                                     ifCurrentServerLease: lease) == true
            {
                Task {
                    await self.publishSetupOptions(context: context, detection: detection, lease: lease)
                }
            } else {
                nil
            }
            defer { options?.cancel() }
            let data = try await gateway.request(
                method: "openclaw.setup.detect",
                params: [:],
                timeoutMs: Double(self.detectTimeoutMs),
                ifCurrentServerLease: lease)
            let result = try JSONDecoder().decode(DetectResult.self, from: data)
            let prepareAvailable = await self.gateway.supportsServerMethod(
                "openclaw.setup.prepare.start",
                ifCurrentServerLease: lease) == true
            guard await self.gateway.isCurrentServerLease(lease),
                  self.detectionID == detection,
                  !Task.isCancelled
            else { return }
            if self.discovering, self.hasSetupAttemptInFlight || !self.isCurrentAttempt(context) {
                // A choice started during discovery owns the page; only refresh discovery data.
                self.mergeDiscoveredCandidates(result)
                self.discoveryState = .complete(refreshID: nil)
                return
            }
            guard self.isCurrentAttempt(context) else { return }
            self.applySetupOptions(result, lease: lease, prepareAvailable: prepareAvailable)
            self.recommendedInstalls = result.recommendedInstalls ?? []
            let pendingAuth = self.providerAuthReconciliationPending
            self.providerAuthReconciliationPending = nil
            if Self.canAcceptProviderAuthReconciliation(pending: pendingAuth, state: result.persistedActivationState) {
                finishConnected(
                    kind: "provider-auth",
                    handoff: Self.activationHandoff(modelTarget: pendingAuth?.modelTarget))
                return
            }
            self.candidates = result.candidates
            self.unavailableCandidates = result.unavailableCandidates ?? []
            for candidate in self.candidates {
                self.statuses[candidate.kind] = .untried
            }
            self.discoveryState = .complete(refreshID: refreshID)
            self.phase = .ready
            if let preparedChoiceID {
                // Detection kinds encode the provider-auth choice ID, while
                // PrepareOption.brandId owns the model-ref namespace.
                let preparedKind = Self.providerAutoSetupKind(choiceID: preparedChoiceID)
                if let prepared = candidates.first(where: {
                    $0.kind == preparedKind && $0.credentials != false
                }) {
                    await self.activate(kind: prepared.kind, context: context)
                } else {
                    let label = preparedProviderLabel ?? preparedChoiceID
                    self.detectError = Self.failure(
                        label: label,
                        status: "unavailable",
                        error: "\(label) did not expose a usable local model. Review setup, then retry.")
                }
                return
            }
        } catch {
            guard self.detectionID == detection else { return }
            if self.discovering, self.hasSetupAttemptInFlight || !self.isCurrentAttempt(context) {
                // Report the failed scan without interrupting the person's choice.
                self.discoveryState = .failed(refreshID: nil)
                self.detectError = Self.transportFailure(error.localizedDescription)
                return
            }
            guard self.isCurrentAttempt(context) else { return }
            if self.connectionModeProvider() == .remote, let authIssue = RemoteGatewayAuthIssue(error: error) {
                self.enterConfiguredGatewayBlocker(.authentication(authIssue))
                return
            }
            self.discoveryState = .failed(refreshID: refreshID)
            self.phase = .ready
            self.detectError = Self.transportFailure(error.localizedDescription)
        }
    }

    /// Publishes manifest-known choices while the slower discovery request runs.
    private func publishSetupOptions(
        context: AttemptContext,
        detection: UUID,
        lease: GatewayConnection.ServerLease) async
    {
        // Discovery reports its own failure; this early list only shortens the wait.
        guard let data = try? await self.gateway.request(
            method: "openclaw.setup.options",
            params: [:],
            timeoutMs: Double(self.detectTimeoutMs),
            ifCurrentServerLease: lease),
            let result = try? JSONDecoder().decode(DetectResult.self, from: data)
        else { return }
        let prepareAvailable = await self.gateway.supportsServerMethod(
            "openclaw.setup.prepare.start",
            ifCurrentServerLease: lease) == true
        guard await self.gateway.isCurrentServerLease(lease),
              self.isCurrentAttempt(context),
              self.detectionID == detection,
              self.phase == .detecting,
              !self.pendingActivationVerification,
              !self.waitingForPendingActivationDeadline,
              self.configuredGatewayBlocker == nil,
              !Task.isCancelled
        else { return }
        self.applySetupOptions(result, lease: lease, prepareAvailable: prepareAvailable)
        self.discovering = true
        self.phase = .ready
    }

    /// Choices from config and manifests, shared by early options and full detection.
    private func applySetupOptions(
        _ result: DetectResult,
        lease: GatewayConnection.ServerLease,
        prepareAvailable: Bool)
    {
        self.serverLease = lease
        self.prepareAvailable = prepareAvailable
        self.lastDetectedActivationState = result.persistedActivationState
        self.authOptions = result.authOptions ?? []
        self.detectedPrepareOptions = result.prepareOptions
        let manualProviders = result.manualProviders ?? []
        self.manualProviders = manualProviders
        self.providerCatalogLoaded = result.manualProviders != nil
        if result.manualProviders == nil {
            self.providerCatalogError = OnboardingAISetupError.providerCatalogUnavailable.localizedDescription
        }
        if !manualProviders.contains(where: { $0.id == self.manualProviderID }) {
            self.manualProviderID = manualProviders.first?.id ?? ""
        }
    }

    /// Adds late discovery results without changing selection, focus, or an in-flight attempt.
    private func mergeDiscoveredCandidates(_ result: DetectResult) {
        for candidate in result.candidates where self.statuses[candidate.kind] == nil {
            self.statuses[candidate.kind] = .untried
        }
        self.candidates = result.candidates
        self.unavailableCandidates = result.unavailableCandidates ?? []
        // Discovery can withdraw a manifest website while keeping its setup action available.
        self.detectedPrepareOptions = result.prepareOptions
        self.recommendedInstalls = result.recommendedInstalls ?? []
    }

    private func captureAttemptContext(
        supersededAttemptDeadline: Date? = nil) -> AttemptContext?
    {
        let identity = self.routeIdentityProvider()?.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let identity, !identity.isEmpty else { return nil }
        return AttemptContext(
            token: self.attemptToken,
            routeIdentity: identity,
            supersededAttemptDeadline: supersededAttemptDeadline)
    }

    private func beginAttemptContext(
        supersededAttemptDeadline: Date? = nil) -> AttemptContext?
    {
        self.attemptToken = UUID()
        return self.captureAttemptContext(supersededAttemptDeadline: supersededAttemptDeadline)
    }

    private func isCurrentAttempt(_ context: AttemptContext) -> Bool {
        context.token == self.attemptToken &&
            self.routeIdentityProvider()?.trimmingCharacters(in: .whitespacesAndNewlines) == context.routeIdentity
    }

    private func clearPendingHandoff(
        ifOwnedBy context: AttemptContext,
        activationOwner: OnboardingSystemAgentResumeStore.ActivationOwner? = nil)
    {
        guard self.isCurrentAttempt(context) else { return }
        OnboardingSystemAgentResumeStore.clear(
            ifOwnedBy: context.routeIdentity,
            activationOwner: activationOwner ?? self.pendingActivationOwner,
            defaults: self.defaults)
    }

    private func failDetectionForMissingRoute() {
        self.discoveryState = .failed(refreshID: nil)
        self.phase = .ready
        self.detectError = Self.transportFailure(
            "No Gateway is selected. Select a Gateway, then try again.")
    }

    func userSelect(kind: String) {
        guard self.canSelectCandidate(kind: kind) else { return }
        var supersededKind: String?
        var supersededAttemptDeadline: Date?
        if self.phase == .testing, let selectedKind {
            // A user pick supersedes auto-testing; the attempt token rejects every late result.
            supersededKind = selectedKind
            let routeIdentity = self.routeIdentityProvider()
            supersededAttemptDeadline = routeIdentity.flatMap {
                self.activePendingActivationDeadline(for: $0)
            }
                ?? Date().addingTimeInterval(
                    Self.activationRequestTimeoutMs(for: selectedKind) / 1000 + 5)
        }
        guard let context = beginAttemptContext(
            supersededAttemptDeadline: supersededAttemptDeadline)
        else { return }
        if let supersededKind {
            self.statuses[supersededKind] = .untried
            self.selectedKind = kind
            self.statuses[kind] = .testing
        }
        Task {
            await self.activate(kind: kind, context: context)
        }
    }

    func activate(kind: String) async {
        guard !self.pendingActivationVerification else { return }
        guard let context = captureAttemptContext() else {
            self.statuses[kind] = .failed(Self.transportFailure(
                "No Gateway is selected. Select a Gateway, then try again."))
            self.phase = .ready
            return
        }
        await self.activate(kind: kind, context: context)
    }

    private func activate(kind: String, context: AttemptContext) async {
        guard self.isCurrentAttempt(context), !Task.isCancelled else { return }
        guard let candidate = candidates.first(where: { $0.kind == kind })
        else {
            requireFreshDetection()
            return
        }
        await self.activate(
            .candidate(
                kind: kind,
                modelRef: candidate.modelRef,
                label: candidate.label,
                modelTarget: candidate.modelTarget),
            context: context)
    }

    private func activate(
        _ request: ActivationRequest,
        context: AttemptContext) async
    {
        defer {
            if request.isManual, self.isCurrentAttempt(context) { self.manualTesting = false }
        }
        let kind = request.kind
        guard self.isCurrentAttempt(context), !Task.isCancelled else { return }
        guard let lease = serverLease else {
            requireFreshDetection()
            return
        }
        let leaseIsCurrent = await gateway.isCurrentServerLease(lease)
        guard self.isCurrentAttempt(context), !Task.isCancelled else { return }
        guard leaseIsCurrent else {
            requireFreshDetection()
            return
        }
        self.detectError = nil
        let persistedStateBeforeActivation = self.lastDetectedActivationState
        var supportsExactModel = false
        if !request.isManual {
            self.selectedKind = kind
            self.phase = .testing
            self.statuses[kind] = .testing
            let supported = await gateway.supportsServerCapability(
                .systemAgentSetupModelRef,
                ifCurrentServerLease: lease)
            guard self.isCurrentAttempt(context), !Task.isCancelled else { return }
            guard let supported else {
                requireFreshDetection()
                return
            }
            supportsExactModel = supported
        }
        let routeFingerprint = await gateway.activationOwnershipFingerprint(ifCurrentServerLease: lease)
        let requestTimeoutMs = await Self.activationRequestTimeoutMs(
            for: kind,
            gateway: self.gateway,
            serverLease: lease)
        guard self.isCurrentAttempt(context), !Task.isCancelled else { return }
        let params = request.params(supportsExactModel: supportsExactModel)
        // Keychain-unavailable degrades to an unbound per-attempt lease instead
        // of refusing setup: live matching stays attempt-exact, and relaunch
        // repeats activation rather than trusting the receipt, so a broken
        // login keychain cannot dead-end onboarding.
        let activationOwner = routeFingerprint.map { fingerprint in
            OnboardingSystemAgentResumeStore.ActivationOwner(
                id: UUID().uuidString,
                routeFingerprint: fingerprint)
        } ?? .unbound()
        self.pendingActivationOwner = activationOwner
        self.pendingVerificationModelRef = request.modelRef
        self.pendingActivationRequiresFreshActivation = true
        let supersededWaitMs = max(
            0,
            (context.supersededAttemptDeadline?.timeIntervalSinceNow ?? 0) * 1000)
        // Activation can persist before the response reaches the app. Cover the
        // whole ambiguous window so relaunch can inspect the actual Gateway state.
        guard let activationDeadline = OnboardingSystemAgentResumeStore.markPending(
            routeIdentity: context.routeIdentity,
            activationOwner: activationOwner,
            modelTarget: request.modelTarget,
            utilityModel: request.modelTarget == .utility ? request.modelRef : nil,
            activationTimeoutMs: requestTimeoutMs + supersededWaitMs,
            defaults: defaults)
        else {
            let failure = Self.transportFailure(
                "No Gateway is selected. Select a Gateway, then try again.")
            self.exposeActivationFailure(failure, for: request)
            self.phase = .ready
            return
        }
        guard !Task.isCancelled else {
            self.clearPendingHandoff(ifOwnedBy: context, activationOwner: activationOwner)
            self.phase = .ready
            return
        }
        do {
            let result = try await requestActivation(
                option: self.activationAuthOption(for: request),
                params: params,
                timeoutMs: requestTimeoutMs,
                serverLease: lease,
                context: context)
            guard self.isCurrentAttempt(context), !Task.isCancelled else { return }
            if result.ok {
                guard result.verifies(modelRef: nil, modelTarget: request.modelTarget) else {
                    throw OnboardingAISetupError.activationOutcomeUnavailable
                }
                await self.finishSuccessfulActivation(
                    request: request,
                    result: result,
                    context: context,
                    activationOwner: activationOwner,
                    before: persistedStateBeforeActivation,
                    originalServerLease: lease)
            } else {
                let failure = Self.failure(
                    label: request.label,
                    status: result.status,
                    error: result.error,
                    kind: request.kind,
                    recovery: result.activationRecovery)
                await self.settleFailedActivation(
                    failure, request: request, context: context, activationOwner: activationOwner, serverLease: lease)
            }
        } catch {
            guard self.isCurrentAttempt(context) else { return }
            // Confirmed wizard cancellation is an operator outcome; only other
            // errors need transport diagnostics and may require reconciliation.
            let failure = Self.activationFailure(error, label: request.label, kind: request.kind)
            if Self.activationFailureIsDefinitive(error) {
                await self.settleFailedActivation(
                    failure, request: request, context: context, activationOwner: activationOwner, serverLease: lease)
            } else {
                self.exposeActivationFailure(failure, for: request)
                // A managed Gateway can restart after persisting fresh-Mac Codex setup.
                // The retired process cannot mutate further, so accept only the same
                // route/auth owner, an exact persisted transition, and a fresh live turn.
                // Unbound (keychain-unavailable) leases cannot prove ownership;
                // reconciliation's fingerprint guard rejects them and setup
                // falls through to the deadline probe instead.
                if let modelRef = request.modelRef, !Task.isCancelled,
                   await !(self.gateway.isCurrentServerLease(lease)),
                   await self.reconcileActivationAfterGatewayRestart(
                       kind: kind,
                       expectedModel: modelRef,
                       modelTarget: request.modelTarget,
                       context: context,
                       activationOwner: activationOwner,
                       before: persistedStateBeforeActivation,
                       originalServerLease: lease)
                {
                    return
                }
                // Do not start another provider while the request can still commit.
                // The route-bound deadline probe decides whether setup may resume.
                self.retainAmbiguousActivation(
                    failure,
                    ifOwnedBy: context,
                    activationOwner: activationOwner,
                    modelTarget: request.modelTarget,
                    utilityModel: request.modelTarget == .utility ? request.modelRef : nil,
                    activationDeadline: activationDeadline)
            }
        }
    }

    private func settleFailedActivation(
        _ failure: Failure,
        request: ActivationRequest,
        context: AttemptContext,
        activationOwner: OnboardingSystemAgentResumeStore.ActivationOwner,
        serverLease: GatewayConnection.ServerLease) async
    {
        let leaseIsCurrent = await self.gateway.isCurrentServerLease(serverLease)
        // Lease validation can yield to a new UI attempt. Retire only the exact
        // failed owner, and never let its late continuation reset replacement state.
        guard self.isCurrentAttempt(context) else { return }
        self.exposeActivationFailure(failure, for: request)
        self.pendingActivationVerification = false
        self.clearPendingHandoff(ifOwnedBy: context, activationOwner: activationOwner)
        if let deadline = activePendingActivationDeadline(for: context.routeIdentity) {
            self.detectError = failure
            self.beginPendingActivationDeadlineWait()
            self.onPendingActivationDeadline?(deadline, context.routeIdentity)
            return
        }
        guard leaseIsCurrent else {
            requireFreshDetection(after: failure)
            return
        }
        self.phase = .ready
    }

    private func requestActivation(
        option: AuthOption,
        params: [String: AnyCodable],
        timeoutMs: Double,
        serverLease: GatewayConnection.ServerLease,
        context: AttemptContext) async throws -> ActivateResult
    {
        var retryDelayMs: UInt64 = 250
        while true {
            guard self.isCurrentAttempt(context), !Task.isCancelled else {
                throw CancellationError()
            }
            do {
                let supportsActivationWizard = await self.gateway.supportsServerMethod(
                    "openclaw.setup.activate.start",
                    ifCurrentServerLease: serverLease) == true
                guard self.isCurrentAttempt(context), !Task.isCancelled else {
                    throw CancellationError()
                }
                if supportsActivationWizard {
                    guard self.activationWizardCompletion == nil else {
                        throw OnboardingAISetupError.activationOutcomeUnavailable
                    }
                    return try await withCheckedThrowingContinuation { continuation in
                        self.activationWizardCompletion = continuation
                        self.startSetupWizard(option, kind: .activation, params: params, serverLease: serverLease)
                    }
                }
                let data = try await gateway.request(
                    method: "openclaw.setup.activate",
                    params: params,
                    timeoutMs: timeoutMs,
                    ifCurrentServerLease: serverLease)
                return try JSONDecoder().decode(ActivateResult.self, from: data)
            } catch {
                guard let supersededAttemptDeadline = context.supersededAttemptDeadline,
                      Date() < supersededAttemptDeadline,
                      Self.setupAdmissionIsBusy(error)
                else { throw error }
                try await Task.sleep(nanoseconds: retryDelayMs * 1_000_000)
                retryDelayMs = min(retryDelayMs * 2, 5000)
            }
        }
    }

    private func finishActivationWizard(_ result: Result<ActivateResult, Error>) {
        let continuation = self.activationWizardCompletion
        self.activationWizardCompletion = nil
        continuation?.resume(with: result)
    }

    private func exposeActivationFailure(_ failure: Failure, for request: ActivationRequest) {
        if request.isManual {
            self.manualError = failure
        } else {
            self.statuses[request.kind] = .failed(failure)
            self.detectError = failure
        }
    }

    private func reconcileActivationAfterGatewayRestart(
        kind: String,
        expectedModel: String,
        modelTarget: ModelTarget?,
        context: AttemptContext,
        activationOwner: OnboardingSystemAgentResumeStore.ActivationOwner,
        before: PersistedActivationState?,
        originalServerLease: GatewayConnection.ServerLease) async -> Bool
    {
        let seconds = NativeTimeouts.seconds("macos.onboarding.reconcile", default: 45, defaults: self.defaults)
        let deadline = ReconciliationDeadline(timeout: .seconds(seconds))
        @MainActor
        func verifyPersistedActivation(serverLease: GatewayConnection.ServerLease) async -> Bool {
            let detectTimeoutMs = deadline.remainingMilliseconds(
                cappedAt: self.detectTimeoutMs)
            guard detectTimeoutMs > 0,
                  self.isCurrentAttempt(context),
                  !Task.isCancelled,
                  OnboardingSystemAgentResumeStore.isOwned(
                      by: activationOwner,
                      for: context.routeIdentity,
                      defaults: self.defaults),
                  await self.gateway.activationOwnershipFingerprint(ifCurrentServerLease: serverLease) ==
                  activationOwner.routeFingerprint
            else { return false }
            guard let detectData = try? await self.gateway.request(
                method: "openclaw.setup.detect",
                params: [:],
                timeoutMs: Double(detectTimeoutMs),
                ifCurrentServerLease: serverLease),
                await self.gateway.isCurrentServerLease(serverLease),
                self.isCurrentAttempt(context),
                !Task.isCancelled,
                let detection = try? JSONDecoder().decode(DetectResult.self, from: detectData),
                Self.activationTransitionWasPersisted(
                    expectedModel: expectedModel,
                    modelTarget: modelTarget,
                    before: before,
                    after: detection.persistedActivationState)
            else { return false }
            let verifyTimeoutMs = deadline.remainingMilliseconds(
                cappedAt: self.detectTimeoutMs)
            guard verifyTimeoutMs > 0 else { return false }
            guard let verifyData = try? await self.gateway.request(
                method: "openclaw.setup.verify",
                params: modelTarget == .utility ? ["modelTarget": AnyCodable("utility")] : [:],
                timeoutMs: Double(verifyTimeoutMs),
                ifCurrentServerLease: serverLease),
                await self.gateway.isCurrentServerLease(serverLease),
                self.isCurrentAttempt(context),
                !Task.isCancelled,
                let result = try? JSONDecoder().decode(ActivateResult.self, from: verifyData),
                result.verifies(modelRef: expectedModel, modelTarget: modelTarget)
            else { return false }
            self.finishConnected(
                kind: kind,
                activationOwner: activationOwner,
                handoff: result.handoff(for: kind))
            return self.connected
        }
        var delayMs = 250
        while deadline.hasTimeRemaining {
            guard self.isCurrentAttempt(context), !Task.isCancelled else { return false }
            let leaseTimeoutMs = deadline.remainingMilliseconds(
                cappedAt: NativeTimeouts.milliseconds("macos.gateway.lease", default: 3000, defaults: self.defaults))
            guard leaseTimeoutMs > 0 else { return false }
            // A successful activation reply can precede its deferred restart.
            // Never verify or hand off on the physical socket that scheduled it.
            if await !(self.gateway.isCurrentServerLease(originalServerLease)),
               let replacementLease = try? await self.gateway.acquireServerLease(
                   ifSameRouteAs: originalServerLease,
                   timeoutMs: Double(leaseTimeoutMs)),
               await verifyPersistedActivation(serverLease: replacementLease)
            {
                guard self.isCurrentAttempt(context), !Task.isCancelled else { return false }
                self.serverLease = replacementLease
                return true
            }
            let sleepMs = deadline.remainingMilliseconds(cappedAt: delayMs)
            guard sleepMs > 0 else { return false }
            do {
                try await Task.sleep(nanoseconds: UInt64(sleepMs) * 1_000_000)
            } catch {
                return false
            }
            delayMs = min(delayMs * 2, 2000)
        }
        return false
    }

    private func finishSuccessfulActivation(
        request: ActivationRequest,
        result: ActivateResult,
        context: AttemptContext,
        activationOwner: OnboardingSystemAgentResumeStore.ActivationOwner,
        before: PersistedActivationState?,
        originalServerLease: GatewayConnection.ServerLease) async
    {
        let kind = request.kind
        let expectedModel = request.modelRef ?? result.modelRef ?? ""
        let originalLeaseWasReplaced = await !(self.gateway.isCurrentServerLease(originalServerLease))
        let restartRequired = result.gatewayRestartRequired == true || originalLeaseWasReplaced
        guard self.isCurrentAttempt(context), !Task.isCancelled else { return }
        if result.modelTarget == .utility, let modelRef = result.modelRef {
            OnboardingSystemAgentResumeStore.recordUtilityModel(
                modelRef,
                ifOwnedBy: context.routeIdentity,
                activationOwner: activationOwner,
                defaults: self.defaults)
        }
        self.pendingVerificationModelRef = expectedModel
        if request.isManual { self.manualKey = "" }
        guard restartRequired else {
            self.finishConnected(
                kind: kind,
                activationOwner: activationOwner,
                handoff: result.handoff(for: kind))
            return
        }
        self.pendingActivationVerification = true
        self.phase = .detecting
        if await self.reconcileActivationAfterGatewayRestart(
            kind: kind,
            expectedModel: expectedModel,
            modelTarget: result.modelTarget,
            context: context,
            activationOwner: activationOwner,
            before: before,
            originalServerLease: originalServerLease)
        {
            return
        }
        guard self.isCurrentAttempt(context), !Task.isCancelled else { return }
        self.phase = .ready
        let failure = Self.transportFailure(
            "The Gateway did not finish restarting after AI setup. Try again once it is available.")
        self.exposeActivationFailure(failure, for: request)
    }
}

extension OnboardingAISetupModel {
    /// Provider wizard actions return the task that settles their reply, including stale-reply handling.
    @discardableResult
    func startProviderWizard(
        _ option: AuthOption,
        kind: ProviderWizardKind,
        displayName: String? = nil) -> Task<Void, Never>?
    {
        guard !isBusy, self.activeAuthOption == nil else { return nil }
        if kind == .auth, option.kind == "custom", self.connectionModeProvider() == .remote {
            self.clearProviderAuth()
            self.activeAuthOption = option
            self.providerWizardKind = kind
            self.authError = Failure(
                summary: "Set up this endpoint on the Gateway host.",
                detail: """
                Custom endpoint setup is available here only for a local Gateway. \
                On the Gateway host, run `openclaw onboard --auth-choice custom-api-key`, \
                finish the endpoint wizard there, then return here and choose Try again.
                """)
            return nil
        }
        guard let serverLease else { return nil }
        let task = self.startSetupWizard(
            option,
            kind: kind,
            params: ["authChoice": AnyCodable(option.id)],
            serverLease: serverLease)
        self.authDisplayName = displayName
        return task
    }

    @discardableResult
    private func startSetupWizard(
        _ option: AuthOption,
        kind: ProviderWizardKind,
        params: [String: AnyCodable],
        serverLease: GatewayConnection.ServerLease) -> Task<Void, Never>
    {
        self.clearProviderAuth()
        self.activeAuthOption = option
        self.providerWizardKind = kind
        self.authBusy = true
        self.providerAuthReconciliationPending = nil
        var requestParams = params
        if let modelTarget = option.modelTarget {
            requestParams["modelTarget"] = AnyCodable(modelTarget.rawValue)
        }
        let token = self.attemptToken
        let authAttemptID = self.authAttemptID
        let authSessionID = UUID().uuidString
        self.authSessionID = authSessionID
        requestParams["sessionId"] = AnyCodable(authSessionID)
        let requestID = UUID()
        self.authRequestID = requestID
        return Task {
            defer {
                if self.authRequestID == requestID { self.authRequestID = nil }
            }
            do {
                let data = try await self.gateway.request(
                    method: kind.startMethod,
                    params: requestParams,
                    timeoutMs: AppTimeouts.rpc("macos.wizard.start", default: 600_000),
                    ifCurrentServerLease: serverLease)
                let result = try JSONDecoder().decode(WizardStartResult.self, from: data)
                guard token == self.attemptToken, authAttemptID == self.authAttemptID else {
                    // A route reset can race the start response. Cancel the
                    // decoded server session so the discarded flow cannot commit.
                    await self.gateway.cancelWizardSession(result.sessionid, on: serverLease)
                    return
                }
                if self.providerAuthCancellation != nil {
                    // Cancel can race admission before the Gateway registers the requested id.
                    // Redeem the late response only to release its exact admitted session.
                    self.authSessionID = result.sessionid
                    self.cancelProviderAuth()
                    return
                }
                if let cancellationSessionID = Self.providerAuthCancellationSessionID(
                    requested: authSessionID,
                    returned: result.sessionid)
                {
                    // The returned id owns the live server session. Cancel that
                    // session even when the Gateway violated the echo contract.
                    self.authSessionID = cancellationSessionID
                    self.cancelProviderAuth()
                    return
                }
                if !result.done, result.step == nil, wizardStatusString(result.status) == "running" {
                    self.advanceProviderAuth(stepID: nil, value: nil)
                    return
                }
                self.applyAuthWizardResult(
                    done: result.done,
                    step: result.step,
                    status: wizardStatusString(result.status),
                    error: result.error,
                    reason: result.reason,
                    preparedModelRef: result.preparedmodelref,
                    modelActivation: result.modelactivation,
                    activationRejection: result.activationrejection,
                    activationRecovery: result.activationrecovery)
            } catch {
                if Self.setupAdmissionIsBusy(error) {
                    guard token == self.attemptToken, authAttemptID == self.authAttemptID else { return }
                    if self.activationWizardCompletion != nil {
                        self.finishActivationWizard(.failure(error))
                        self.clearProviderAuth()
                    } else {
                        // No session was admitted; cancelling or reconciling could adopt another operation.
                        self.applyAuthWizardResult(
                            done: true,
                            step: nil,
                            status: "error",
                            error: error.localizedDescription,
                            preparedModelRef: nil)
                    }
                    return
                }
                await self.failProviderAuthRequest(
                    error,
                    token: token,
                    authAttemptID: authAttemptID,
                    sessionID: authSessionID,
                    serverLease: serverLease)
            }
        }
    }

    var llamaSetupActions: LlamaSetupActions? {
        guard self.isPreparingLlama, let step = self.authStep,
              wizardStepExecutor(step) == "client", wizardStepType(step) == "select",
              step.devicecode == nil, step.externalurl == nil, step.sensitive != true
        else { return nil }
        let options = self.authWizardOptions
        guard options.count == 2,
              let primary = options.first(where: { $0.value?.value as? String != "cancel" }),
              let value = primary.value?.value as? String, value == "retry" || value == "use",
              let cancel = options.first(where: { $0.value?.value as? String == "cancel" }),
              !primary.label.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
              !cancel.label.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        else { return nil }
        return LlamaSetupActions(
            attempt: self.authAttemptID, stepID: step.id, value: value, title: primary.label, cancelTitle: cancel.label)
    }

    @discardableResult
    func answerLlamaSetup(_ actions: LlamaSetupActions, cancel: Bool = false) -> Task<Void, Never>? {
        guard !self.authBusy, self.providerAuthCancellation == nil,
              self.llamaSetupActions == actions
        else { return nil }
        return self.advanceProviderAuth(stepID: actions.stepID, value: AnyCodable(cancel ? "cancel" : actions.value))
    }

    var failedLlamaAttempt: UUID? {
        guard self.isPreparingLlama, self.authError != nil, self.authSessionID == nil,
              self.authRequestID == nil, self.providerAuthCancellation == nil, !self.isBusy,
              self.serverLease != nil
        else { return nil }
        return self.authAttemptID
    }

    @discardableResult
    func retryLlamaSetup(_ attempt: UUID) -> Task<Void, Never>? {
        guard self.failedLlamaAttempt == attempt, let option = self.activeAuthOption,
              let previous = self.serverLease, let context = self.captureAttemptContext()
        else { return nil }
        let displayName = self.authDisplayName
        let failure = self.authError
        self.authBusy = true
        self.authError = nil
        return Task {
            let lease = try? await self.gateway.acquireServerLease(
                ifSameRouteAs: previous,
                timeoutMs: Double(self.leaseTimeoutMs))
            guard self.authAttemptID == attempt else { return }
            self.authBusy = false
            self.authError = failure
            guard self.isCurrentAttempt(context), !Task.isCancelled, self.failedLlamaAttempt == attempt else { return }
            guard let lease else {
                self.retireProviderAuthSession()
                self.authError = Failure(
                    summary: String(localized: "Check the connection to your Gateway, then try again."),
                    detail: nil)
                return
            }
            self.serverLease = lease
            self.clearProviderAuth()
            await self.startProviderWizard(option, kind: .prepare, displayName: displayName)?.value
        }
    }

    @discardableResult
    func cancelProviderAuth() -> Task<Void, Never>? {
        guard let sessionID = self.authSessionID, let authServerLease = self.serverLease else {
            self.providerAuthReconciliationPending = nil
            self.clearProviderAuth()
            return nil
        }
        let context = (token: self.attemptToken, state: self.lastDetectedActivationState, authID: self.authAttemptID)
        self.providerAuthCancellation = .requesting
        self.authError = nil
        self.authBusy = true
        return Task {
            let cancellation = await self.gateway.cancelWizardSession(
                sessionID,
                on: authServerLease)
            // A stale cancellation reply must not close or hand off a replacement wizard.
            guard context.token == self.attemptToken, context.authID == self.authAttemptID else { return }
            // Absence can precede admission or follow a purged terminal result.
            // Keep the exact pending request alive; absence alone cannot settle it.
            let awaitingResult = cancellation == .absent && self.authRequestID != nil
            if cancellation == .unresolved || awaitingResult {
                if self.authRequestID == nil, self.authStep == nil {
                    self.advanceProviderAuth(stepID: nil, value: nil)
                }
                self.providerAuthCancellation = .unconfirmed
                self.authError = Self.providerAuthCancellationUnconfirmed()
                return
            }
            if self.activationWizardCompletion != nil {
                self.finishActivationWizard(.failure(cancellation == .cancelled
                        ? OnboardingAISetupError.activationCancelled
                        : OnboardingAISetupError.activationOutcomeUnavailable))
                self.clearProviderAuth()
                return
            }
            if cancellation == .absent,
               await self.reconcileProviderAuthAfterUnknownOutcome(
                   token: context.token,
                   authAttemptID: context.authID,
                   before: context.state,
                   originalServerLease: authServerLease)
            {
                return
            }
            guard context.authID == self.authAttemptID else { return }
            self.clearProviderAuth()
        }
    }

    @discardableResult
    func advanceProviderAuth(
        stepID: String?, value: AnyCodable?, observingInput: String? = nil) -> Task<Void, Never>?
    {
        guard let sessionID = authSessionID, let serverLease else { return nil }
        if let stepID, let read = self.browserInputRead {
            guard !self.authBusy else { return nil }
            self.authBusy = true
            return Task {
                await read.value
                guard self.authStep?.id == stepID, self.providerAuthCancellation == nil else { return }
                await self.advanceProviderAuth(stepID: stepID, value: value)?.value
            }
        }
        if observingInput == nil {
            self.authBusy = true
            self.authError = nil
        }
        var params: [String: AnyCodable] = ["sessionId": AnyCodable(sessionID)]
        if let stepID {
            var answer: [String: AnyCodable] = ["stepId": AnyCodable(stepID)]
            if let value {
                answer["value"] = value
            }
            params["answer"] = AnyCodable(answer)
        }
        let token = self.attemptToken
        let authAttemptID = self.authAttemptID
        let requestID = UUID()
        self.authRequestID = requestID
        return Task {
            var requestLease = serverLease
            defer {
                if self.authRequestID == requestID {
                    self.authRequestID = nil
                    if observingInput != nil { self.browserInputRead = nil }
                }
            }
            do {
                let data: Data
                do {
                    data = try await self.gateway.request(
                        method: "wizard.next",
                        params: params,
                        timeoutMs: Self.providerAuthRequestTimeoutMs,
                        ifCurrentServerLease: requestLease)
                } catch OpenClawChatTransportSendError.notDispatched {
                    guard token == self.attemptToken, authAttemptID == self.authAttemptID else { return }
                    // Only this error proves the callback never reached the Gateway.
                    // Keep the wizard identity and retry once on the same route.
                    let replacementLease = try await self.gateway.acquireServerLease(
                        ifSameRouteAs: requestLease,
                        timeoutMs: Double(self.leaseTimeoutMs))
                    guard token == self.attemptToken, authAttemptID == self.authAttemptID else { return }
                    requestLease = replacementLease
                    self.serverLease = requestLease
                    data = try await self.gateway.request(
                        method: "wizard.next",
                        params: params,
                        timeoutMs: Self.providerAuthRequestTimeoutMs,
                        ifCurrentServerLease: requestLease)
                }
                guard token == self.attemptToken, authAttemptID == self.authAttemptID else { return }
                let result = try JSONDecoder().decode(WizardNextResult.self, from: data)
                if let observingInput {
                    self.browserInputRead = nil
                    if !result.done, result.step?.id == observingInput { return }
                }
                self.applyAuthWizardResult(
                    done: result.done,
                    step: result.step,
                    status: wizardStatusString(result.status),
                    error: result.error,
                    reason: result.reason,
                    preparedModelRef: result.preparedmodelref,
                    modelActivation: result.modelactivation,
                    activationRejection: result.activationrejection,
                    activationRecovery: result.activationrecovery)
            } catch {
                // Admission already succeeded. A later callback's non-dispatch,
                // auth, or TLS error cannot prove the original activation never started.
                let failure: Error = self.activationWizardCompletion == nil
                    ? error : OnboardingAISetupError.activationFailed(error.localizedDescription)
                await self.failProviderAuthRequest(
                    failure,
                    token: token,
                    authAttemptID: authAttemptID,
                    sessionID: sessionID,
                    serverLease: requestLease)
            }
        }
    }

    private func failProviderAuthRequest(
        _ error: Error,
        token: UUID,
        authAttemptID: UUID,
        sessionID: String,
        serverLease: GatewayConnection.ServerLease) async
    {
        // Socket loss does not retire the server session. Cancel its exact lease
        // before reconciling or presenting a failure for this wizard generation.
        let cancellation = await self.gateway.cancelWizardSession(sessionID, on: serverLease)
        guard token == self.attemptToken, authAttemptID == self.authAttemptID else { return }
        if self.activationWizardCompletion != nil {
            let failure = cancellation == .cancelled ? OnboardingAISetupError.activationCancelled : error
            self.finishActivationWizard(.failure(failure))
            self.clearProviderAuth()
            return
        }
        if cancellation != .cancelled,
           await self.reconcileProviderAuthAfterUnknownOutcome(
               token: token,
               authAttemptID: authAttemptID,
               before: self.lastDetectedActivationState,
               originalServerLease: serverLease)
        {
            return
        }
        // Reconciliation also returns false when a replacement retires this flow.
        guard token == self.attemptToken, authAttemptID == self.authAttemptID else { return }
        if self.isPreparingLlama {
            self.authError = Failure(
                summary: cancellation == .unresolved
                    ? Self.providerAuthCancellationUnconfirmed().summary
                    : String(localized: "Check the connection to your Gateway, then try again."),
                detail: self.llamaSetupDetail(error.localizedDescription))
        } else {
            self.authError = Self.transportFailure(error.localizedDescription)
        }
        if cancellation != .unresolved {
            self.retireProviderAuthSession()
        } else if self.isPreparingLlama {
            self.providerAuthCancellation = .unconfirmed
        }
        self.authBusy = false
    }

    private func applyAuthWizardResult(
        done: Bool,
        step: WizardStep?,
        status: String?,
        error: String?,
        reason: String? = nil,
        preparedModelRef: String?,
        modelActivation: [String: AnyCodable]? = nil,
        activationRejection: [String: AnyCodable]? = nil,
        activationRecovery: String? = nil)
    {
        guard let option = self.activeAuthOption,
              let kind = self.providerWizardKind else { return }
        self.authBusy = false
        if self.activationWizardCompletion != nil,
           done || status == "done" || status == "cancelled" || status == "error"
        {
            let result = Self.activationWizardResult(
                done: done,
                status: status,
                error: error,
                preparedModelRef: preparedModelRef,
                modelActivation: modelActivation,
                activationRejection: activationRejection,
                activationRecovery: activationRecovery)
            self.finishActivationWizard(result)
            self.clearProviderAuth()
            return
        }
        if status == "cancelled" {
            self.clearProviderAuth()
            return
        }
        let validationError = !done && status == "running" && error?.isEmpty == false
        let preserveEnteredValue = validationError && self.authStep?.id == step?.id
        if status == "error" || (done && error != nil) {
            if self.isPreparingLlama {
                self.authError = Failure(
                    summary: Self.llamaSetupSummary(reason: reason),
                    detail: self.llamaSetupDetail(error))
            } else {
                self.authError = Self.failure(
                    label: self.authDisplayName ?? option.label,
                    status: "unavailable",
                    error: error)
            }
            self.retireProviderAuthSession()
            return
        }
        if done || status == "done" {
            let preparedProvider = kind == .prepare
                ? (id: option.id, label: option.label, modelTarget: option.modelTarget)
                : nil
            let preparedModel = preparedModelRef?.trimmingCharacters(in: .whitespacesAndNewlines)
            self.providerAuthReconciliationPending = kind == .auth
                ? ProviderAuthReconciliation(modelTarget: option.modelTarget) : nil
            self.clearProviderAuth()
            if let preparedProvider, let preparedModel, !preparedModel.isEmpty {
                guard let context = self.captureAttemptContext() else {
                    self.failDetectionForMissingRoute()
                    return
                }
                let kind = Self.providerAutoSetupKind(choiceID: preparedProvider.id)
                self.statuses[kind] = .untried
                Task {
                    await self.activate(
                        .candidate(
                            kind: kind,
                            modelRef: preparedModel,
                            label: preparedProvider.label,
                            modelTarget: preparedProvider.modelTarget),
                        context: context)
                }
                return
            }
            self.scheduleDetection(
                preparedChoiceID: preparedProvider?.id,
                preparedProviderLabel: preparedProvider?.label)
            return
        }
        self.authStep = step
        if validationError {
            self.authError = Self.failure(
                label: self.authDisplayName ?? option.label,
                status: "format",
                error: error)
        }
        if !preserveEnteredValue {
            self.authText = anyCodableString(step?.initialvalue)
        }
        self.authConfirmation = anyCodableBool(step?.initialvalue)
        let options = parseWizardOptions(step?.options)
        self.authSelection = options.firstIndex {
            anyCodableEqual($0.value, step?.initialvalue)
        } ?? 0
        // Gateway-executed steps render progress and expose no input control, so
        // no user action would ever ask for the next frame. Keep polling; the
        // session long-polls until the next update or the terminal result, so a
        // download reports live instead of freezing on its first frame.
        if let step, wizardStepExecutor(step) == "gateway" {
            self.advanceProviderAuth(stepID: nil, value: nil)
        }
    }

    func followBrowserSignInStep(_ step: WizardStep) async {
        guard self.providerWizardKind == .auth,
              let kind = self.activeAuthOption?.kind, ["oauth", "device-code"].contains(kind),
              self.authStep?.id == step.id, wizardStepExecutor(step) == "client",
              self.providerAuthCancellation == nil,
              OnboardingProviderAuthLink.safeURL(step.externalurl) != nil
        else { return }
        switch wizardStepType(step) {
        case "note":
            guard !self.authBusy else { return }
            await self.advanceProviderAuth(stepID: step.id, value: nil)?.value
        case "text":
            while !Task.isCancelled, self.authStep?.id == step.id, self.providerAuthCancellation == nil {
                if !self.authBusy, self.authRequestID == nil {
                    let read = self.advanceProviderAuth(stepID: nil, value: nil, observingInput: step.id)
                    self.browserInputRead = read
                    await read?.value
                }
                guard self.authStep?.id == step.id else { return }
                do { try await Task.sleep(for: .seconds(1)) } catch { return }
            }
        default:
            break
        }
    }

    private func reconcileProviderAuthAfterUnknownOutcome(
        token: UUID,
        authAttemptID: UUID,
        before: PersistedActivationState?,
        originalServerLease: GatewayConnection.ServerLease) async -> Bool
    {
        guard authAttemptID == self.authAttemptID, let before else { return false }
        let modelTarget = self.activeAuthOption?.modelTarget
        let lease: GatewayConnection.ServerLease
        if await self.gateway.isCurrentServerLease(originalServerLease) {
            lease = originalServerLease
        } else {
            guard let replacement = try? await gateway.acquireServerLease(
                ifSameRouteAs: originalServerLease,
                timeoutMs: Double(self.leaseTimeoutMs))
            else { return false }
            lease = replacement
        }
        guard let data = try? await gateway.request(
            method: "openclaw.setup.detect",
            params: [:],
            timeoutMs: Double(self.detectTimeoutMs),
            ifCurrentServerLease: lease),
            token == attemptToken,
            authAttemptID == self.authAttemptID,
            let result = try? JSONDecoder().decode(DetectResult.self, from: data),
            let configuredModel = modelTarget == .utility
            ? (result.utilityModel ?? result.setupModel) : result.configuredModel,
            Self.activationTransitionWasPersisted(
                expectedModel: configuredModel,
                modelTarget: modelTarget,
                before: before,
                after: result.persistedActivationState)
        else { return false }
        self.serverLease = lease
        self.clearProviderAuth()
        finishConnected(kind: "provider-auth", handoff: Self.activationHandoff(modelTarget: modelTarget))
        return true
    }

    private func retireProviderAuthSession() {
        self.browserInputRead = nil
        // Settled sessions revoke outstanding replies even while their terminal
        // error remains visible for inspection and dismissal.
        self.authAttemptID = UUID()
        self.authRequestID = nil
        self.authSessionID = nil
        self.providerAuthCancellation = nil
        self.authStep = nil
    }

    private func clearProviderAuth() {
        self.retireProviderAuthSession()
        self.activeAuthOption = nil
        self.authDisplayName = nil
        self.providerWizardKind = nil
        self.authError = nil
        self.authBusy = false
        self.authText = ""
    }

    #if DEBUG
    var _test_authSessionID: String? {
        self.authSessionID
    }
    #endif
}

extension OnboardingAISetupModel {
    /// Captures submission synchronously; the task settles only after activation recovery finishes.
    @discardableResult
    func submitManualKey(providerID: String? = nil) -> Task<Void, Never>? {
        let key = self.manualKey.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let provider = self.manualProvider(id: providerID), !key.isEmpty, !self.isBusy else { return nil }
        guard let context = beginAttemptContext() else {
            self.manualError = Self.transportFailure(
                "No Gateway is selected. Select a Gateway, then try again.")
            return nil
        }
        self.manualError = nil
        self.manualTesting = true
        return Task { await self.activate(.manual(key: key, provider: provider), context: context) }
    }

    /// A retired socket invalidates every candidate and provider record learned
    /// from that server generation. Preserve the error, but require a fresh
    /// detection lease before the user can dispatch another setup mutation.
    func requireFreshDetection(
        after failure: Failure = OnboardingAISetupModel.transportFailure(
            "The Gateway connection changed. Check for AI accounts again."))
    {
        self.resetForGatewayChange()
        self.phase = .ready
        self.detectError = failure
    }

    private func finishConnected(
        kind: String,
        activationOwner: OnboardingSystemAgentResumeStore.ActivationOwner? = nil,
        handoff: OnboardingDashboardHandoff)
    {
        let routeIdentity = self.routeIdentityProvider()?.trimmingCharacters(in: .whitespacesAndNewlines)
        let completedReceipt = OnboardingSystemAgentResumeStore.markCompleted(
            ifOwnedBy: routeIdentity,
            activationOwner: activationOwner,
            defaults: self.defaults)
        if activationOwner != nil, !completedReceipt {
            self.pendingActivationVerification = false
            self.statuses[kind] = .failed(Self.transportFailure(
                "Another AI setup attempt replaced this activation. Waiting for its result."))
            self.phase = .ready
            return
        }
        self.pendingActivationVerification = false
        self.waitingForPendingActivationDeadline = false
        self.selectedKind = kind
        // Verification labels and completion receipts do not encode setup intent.
        // Keep the destination in the completion itself, including after receipt cleanup.
        self.phase = .connected(handoff)
        self.pendingActivationOwner = activationOwner
        self.completedHandoff = completedReceipt ? routeIdentity.map { routeIdentity in
            CompletedHandoff(
                routeIdentity: routeIdentity,
                activationOwner: activationOwner)
        } : nil
        self.pendingActivationRequiresFreshActivation = false
        self.onConnected?()
    }
}
