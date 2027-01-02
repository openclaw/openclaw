import CoreGraphics
import Foundation
import OpenClawKit
import OpenClawProtocol
import OSLog

@MainActor
final class ExecApprovalsGatewayPrompter {
    static let shared = ExecApprovalsGatewayPrompter()

    private let logger = Logger(subsystem: "ai.openclaw", category: "exec-approvals.gateway")
    private let gateway: GatewayConnection
    private var task: Task<Void, Never>?
    private var promptTasks: [PromptKey: PromptTask] = [:]
    /// Advances on every approval event and gap, so a list read that raced one is read again.
    private var approvalEventGeneration: UInt64 = 0
    private var reconcileTask: Task<Void, Never>?

    private struct PromptKey: Hashable {
        let id: String
        let kind: ExecApprovalQueueItem.ApprovalKind
        let serverLease: GatewayConnection.ServerLease
    }

    private struct PromptTask {
        let token: UUID
        let task: Task<Void, Never>
        var phase: PromptPhase
    }

    private enum PromptPhase {
        case presenting
        case resolving
    }

    init(gateway: GatewayConnection = .shared) {
        self.gateway = gateway
    }

    struct GatewayApprovalRequest: Codable {
        var id: String
        var request: ExecApprovalPromptRequest
        var createdAtMs: Int
        var expiresAtMs: Int
        /// Present in list reads; false marks a request this client can see but not decide.
        var canDecide: Bool?
    }

    func start() {
        let gateway = self.gateway
        SimpleTaskSupport.start(task: &self.task) { @MainActor [weak self, gateway] in
            await GatewayPushSubscription.consume(connection: gateway, bufferingNewest: 200) { [weak self] delivery in
                self?.handle(delivery: delivery)
            }
        }
    }

    func stop() {
        SimpleTaskSupport.stop(task: &self.task)
        self.reconcileTask?.cancel()
        self.reconcileTask = nil
        self.cancelAllPrompts()
    }

    private func handle(delivery: GatewayConnection.PushDelivery) {
        guard let push = delivery.push else {
            self.cancelPrompts(serverLease: delivery.serverLease)
            return
        }
        if case .seqGap = push, delivery.isCurrent {
            self.reconcilePrompts(serverLease: delivery.serverLease)
            return
        }
        guard delivery.isCurrent, case let .event(evt) = push, let payload = evt.payload else { return }
        let kind: ExecApprovalQueueItem.ApprovalKind
        switch evt.event {
        case "exec.approval.requested", "exec.approval.resolved":
            kind = .exec
        case "openclaw.approval.requested", "openclaw.approval.resolved":
            kind = .systemAgent
        default:
            return
        }
        self.approvalEventGeneration &+= 1

        if evt.event.hasSuffix(".resolved") {
            guard let resolved = try? GatewayPayloadDecoding.decode(payload, as: ResolvedApproval.self) else {
                return
            }
            // The Gateway echoes our own successful resolution before its RPC response.
            // Dismiss pending UI, but let an in-flight decision observe that response.
            self.cancelPrompt(
                PromptKey(id: resolved.id, kind: kind, serverLease: delivery.serverLease),
                ifPresentingOnly: true)
            return
        }

        do {
            let request = try GatewayPayloadDecoding.decode(payload, as: GatewayApprovalRequest.self)
            self.startPrompt(request: request, kind: kind, serverLease: delivery.serverLease)
        } catch {
            self.logger.error("exec approval handling failed \(error.localizedDescription, privacy: .public)")
        }
    }

    private func startPrompt(
        request: GatewayApprovalRequest,
        kind: ExecApprovalQueueItem.ApprovalKind,
        serverLease: GatewayConnection.ServerLease)
    {
        // The Gateway emitted this request because its own policy requires a
        // decision. If this Mac cannot present UI, leave the request
        // unresolved so the Gateway applies its current timeout fallback.
        guard self.shouldPresent(request: request) else { return }
        let nowMs = Int(Date().timeIntervalSince1970 * 1000)
        let (remainingMs, overflow) = request.expiresAtMs.subtractingReportingOverflow(nowMs)
        guard !overflow, remainingMs > 0 else { return }
        let key = PromptKey(id: request.id, kind: kind, serverLease: serverLease)
        guard self.promptTasks[key] == nil else { return }
        let token = UUID()
        let gateway = self.gateway
        let task = Task { [weak self, gateway] in
            guard let self else { return }
            defer { self.finishPrompt(key: key, token: token) }
            await self.present(
                request: request,
                kind: kind,
                key: key,
                token: token,
                gateway: gateway)
        }
        self.promptTasks[key] = PromptTask(token: token, task: task, phase: .presenting)
    }

    private func present(
        request: GatewayApprovalRequest,
        kind: ExecApprovalQueueItem.ApprovalKind,
        key: PromptKey,
        token: UUID,
        gateway: GatewayConnection) async
    {
        var hasLocalDecision = false
        do {
            let nowMs = Int(Date().timeIntervalSince1970 * 1000)
            let (remainingMs, overflow) = request.expiresAtMs.subtractingReportingOverflow(nowMs)
            guard !overflow, remainingMs > 0 else { return }
            guard let decision = await ExecApprovalsPromptPresenter.prompt(
                request.request,
                timeoutMs: remainingMs,
                isStillEligible: { self.shouldPresent(request: request) })
            else {
                return
            }
            guard gateway.serverLeaseMatchesCurrentState(key.serverLease) else {
                self.logger.info("exec approval decision discarded after the Gateway connection changed")
                return
            }
            var params = ["id": AnyCodable(request.id), "decision": AnyCodable(decision.rawValue)]
            if kind == .exec, decision != .deny,
               request.request.loginDetails != nil
            {
                if request.request.loginInput == "terminal" {
                    params["loginGrant"] = AnyCodable("terminal")
                } else if decision == .allowAlways {
                    params["loginGrant"] = AnyCodable("startup")
                }
            }
            if kind == .systemAgent { params["kind"] = AnyCodable("system-agent") }
            let method: GatewayConnection.Method = kind == .systemAgent ? .approvalResolve : .execApprovalResolve
            hasLocalDecision = true
            self.markResolving(key: key, token: token)
            _ = try await gateway.request(
                method: method.rawValue,
                params: params,
                timeoutMs: 10000,
                ifCurrentServerLease: key.serverLease)
        } catch is CancellationError {
            // Cancellation before a local decision means another owner won. Once the user
            // decides, retain a diagnostic if ownership changes before the RPC completes.
            if hasLocalDecision {
                self.logger.info("exec approval decision discarded after approval ownership changed")
            }
        } catch {
            self.logger.error("exec approval handling failed \(error.localizedDescription, privacy: .public)")
        }
    }

    /// Lost events may include requests or resolutions. Reread the pending lists: open panels
    /// at the gap that are no longer pending close, and pending requests without a panel open
    /// through the normal path. A failed read changes nothing; decisions in flight stay.
    private func reconcilePrompts(serverLease: GatewayConnection.ServerLease) {
        // One reconcile at a time: a newer gap replaces an older read that may predate its losses.
        self.approvalEventGeneration &+= 1
        self.reconcileTask?.cancel()
        let open = self.promptTasks.filter { $0.key.serverLease == serverLease }.mapValues(\.token)
        let gateway = self.gateway
        self.reconcileTask = Task { [weak self, gateway] in
            for kind in [ExecApprovalQueueItem.ApprovalKind.exec, .systemAgent] {
                let method = kind.listMethod
                if kind != .exec,
                   await gateway.supportsServerMethod(method, ifCurrentServerLease: serverLease) != true
                {
                    continue
                }
                var pending: [GatewayApprovalRequest]?
                while pending == nil, let generation = self?.approvalEventGeneration {
                    guard let data = try? await gateway.request(
                        method: method, params: nil, timeoutMs: 10000, ifCurrentServerLease: serverLease),
                        let listed = try? JSONDecoder().decode([GatewayApprovalRequest].self, from: data)
                    else { break }
                    // An approval event during the read may already have changed this list.
                    if generation == self?.approvalEventGeneration { pending = listed }
                }
                guard !Task.isCancelled else { return }
                guard let pending, let self, gateway.serverLeaseMatchesCurrentState(serverLease) else { continue }
                let pendingIDs = Set(pending.map(\.id))
                for (key, token) in open where key.kind == kind && !pendingIDs.contains(key.id) {
                    guard self.promptTasks[key]?.token == token else { continue }
                    self.cancelPrompt(key, ifPresentingOnly: true)
                }
                for request in pending where request.canDecide != false {
                    self.startPrompt(request: request, kind: kind, serverLease: serverLease)
                }
            }
        }
    }

    private func cancelPrompt(_ key: PromptKey, ifPresentingOnly: Bool = false) {
        guard let promptTask = self.promptTasks[key], !ifPresentingOnly || promptTask.phase == .presenting else {
            return
        }
        self.promptTasks.removeValue(forKey: key)
        promptTask.task.cancel()
    }

    private func cancelPrompts(serverLease: GatewayConnection.ServerLease) {
        let keys = self.promptTasks.keys.filter { $0.serverLease == serverLease }
        for key in keys {
            self.cancelPrompt(key)
        }
    }

    private func cancelAllPrompts() {
        let tasks = self.promptTasks.values.map(\.task)
        self.promptTasks.removeAll()
        for task in tasks {
            task.cancel()
        }
    }

    private func finishPrompt(key: PromptKey, token: UUID) {
        guard self.promptTasks[key]?.token == token else { return }
        self.promptTasks.removeValue(forKey: key)
    }

    private func markResolving(key: PromptKey, token: UUID) {
        guard self.promptTasks[key]?.token == token else { return }
        self.promptTasks[key]?.phase = .resolving
    }

    private struct ResolvedApproval: Decodable {
        let id: String
    }

    private func shouldPresent(request: GatewayApprovalRequest) -> Bool {
        let mode = AppStateStore.shared.connectionMode
        let activeSession = WebChatManager.shared.activeSessionKey
        let requestSession = request.request.sessionKey
        return Self.shouldPresent(
            mode: mode,
            activeSession: activeSession,
            requestSession: requestSession,
            lastInputSeconds: Self.lastInputSeconds(),
            thresholdSeconds: 120)
    }

    static func shouldPresent(
        mode: AppState.ConnectionMode,
        activeSession: String?,
        requestSession: String?,
        lastInputSeconds: Int?,
        thresholdSeconds: Int = 120) -> Bool
    {
        let active = activeSession?.nonEmpty
        let requested = requestSession?.nonEmpty
        let recentlyActive = lastInputSeconds.map { $0 <= thresholdSeconds } ?? (mode == .local)

        if let requested {
            return active.map { $0 == requested } ?? recentlyActive
        }
        return active != nil || mode == .local
    }

    private static func lastInputSeconds() -> Int? {
        let anyEvent = CGEventType(rawValue: UInt32.max) ?? .null
        let seconds = CGEventSource.secondsSinceLastEventType(.combinedSessionState, eventType: anyEvent)
        if seconds.isNaN || seconds.isInfinite || seconds < 0 {
            return nil
        }
        return Int(seconds.rounded())
    }
}

#if DEBUG
extension ExecApprovalsGatewayPrompter {
    func _testHandle(deliveries: [GatewayConnection.PushDelivery]) {
        for delivery in deliveries {
            self.handle(delivery: delivery)
        }
    }
}
#endif
