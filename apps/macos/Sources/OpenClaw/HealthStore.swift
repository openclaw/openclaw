import Foundation
import Network
import Observation
import OpenClawKit
import SwiftUI

struct HealthSnapshot: Codable {
    struct ChannelSummary: Codable {
        struct Probe: Codable {
            struct Bot: Codable {
                let username: String?
            }

            struct Webhook: Codable {
                let url: String?
            }

            let ok: Bool?
            let status: Int?
            let error: String?
            let elapsedMs: Double?
            let bot: Bot?
            let webhook: Webhook?
        }

        let enabled: Bool?
        let configured: Bool?
        let linked: Bool?
        let authAgeMs: Double?
        let probe: Probe?
        let lastProbeAt: Double?
        let running: Bool?
        let connected: Bool?
        let lifecycle: String?
        let healthState: String?
        let lastError: String?
    }

    struct SessionInfo: Codable {
        let key: String
        let updatedAt: Double?
        let age: Double?
    }

    struct Sessions: Codable {
        let path: String
        let count: Int
        let recent: [SessionInfo]
    }

    let ok: Bool?
    let coreReady: Bool?
    let ts: Double
    let durationMs: Double
    let channels: [String: ChannelSummary]
    let channelOrder: [String]?
    let channelLabels: [String: String]?
    let heartbeatSeconds: Int?
    let sessions: Sessions
}

enum HealthState: Equatable {
    case unknown
    case ok
    case linkingNeeded
    case degraded(String)

    var tint: Color {
        switch self {
        case .ok: .green
        case .linkingNeeded: .red
        case .degraded: .orange
        case .unknown: .secondary
        }
    }
}

@MainActor
@Observable
final class HealthStore {
    private enum ChannelFailure: String {
        case notRunning = "not-running"
        case terminalDisconnect = "terminal-disconnect"
        case blocked
        case stuck
        case disconnected
        case staleSocket = "stale-socket"
        case ingressUnavailable = "ingress-unavailable"
    }

    static let shared = HealthStore()

    private static let logger = Logger(subsystem: "ai.openclaw", category: "health")

    private struct Output {
        let revision: UInt64?
        var lease: GatewayConnection.ServerLease?
        var snapshot: HealthSnapshot?
        var snapshotLease: GatewayConnection.ServerLease?
        var lastError: String?
    }

    private var output: Output
    private var activeRefresh: GatewayStoreRefresh?
    var snapshot: HealthSnapshot? {
        self.sourceIsCurrent ? self.output.snapshot : nil
    }

    var coreReady: Bool? {
        // Channel details can survive a reconnect. Readiness belongs to the server that answered.
        guard self.output.lastError == nil, let lease = self.output.snapshotLease,
              self.gateway.serverLeaseMatchesCurrentState(lease) else { return nil }
        return self.output.snapshot?.coreReady
    }

    var lastError: String? {
        self.sourceIsCurrent ? self.output.lastError : nil
    }

    var isRefreshing: Bool {
        self.activeRefresh.map(self.refreshIsCurrent) == true
    }

    private let control: ControlChannel
    private var gateway: GatewayConnection {
        self.control.gateway
    }

    private var loopTask: Task<Void, Never>?
    private var eventTask: Task<Void, Never>?
    private let refreshInterval: TimeInterval = 60

    init(control: ControlChannel = .shared) {
        self.control = control
        self.output = Output(revision: control.gateway.selectedEndpointRevision)
        // Avoid background health polling in SwiftUI previews and tests.
        if !ProcessInfo.processInfo.isPreview, !ProcessInfo.processInfo.isRunningTests {
            self.start()
        }
    }

    isolated deinit {
        self.loopTask?.cancel()
        self.eventTask?.cancel()
        self.activeRefresh?.task?.cancel()
    }

    /// Test-only escape hatch: the HealthStore is a process-wide singleton but
    /// state derivation is pure from `snapshot` + `lastError`.
    func __setSnapshotForTest(_ snapshot: HealthSnapshot?, lastError: String? = nil) {
        self.output.snapshot = snapshot
        self.output.lastError = lastError
    }

    func start() {
        guard self.loopTask == nil else { return }
        GatewayPushSubscription.restartTask(task: &self.eventTask, connection: self.gateway) { [weak self] delivery in
            self?.handle(delivery)
        }
        let interval = self.refreshInterval
        self.loopTask = Task { [weak self] in
            repeat {
                guard let self else { return }
                await self.refresh()
            } while await SimpleTaskSupport.waitForNextOperation(interval: interval)
        }
    }

    enum RefreshReason {
        case background
        case onDemand
        case retryNow
    }

    func refresh(onDemand: Bool = false) async {
        await self.refresh(onDemand ? .onDemand : .background)
    }

    func refresh(_ reason: RefreshReason) async {
        guard !Task.isCancelled, let task = self.beginRefresh(reason) else { return }
        await withTaskCancellationHandler { await task.value } onCancel: { task.cancel() }
    }

    private func beginRefresh(_ reason: RefreshReason = .background) -> Task<Void, Never>? {
        self.clearReplacedSource()
        if let refresh = self.activeRefresh, self.refreshIsCurrent(refresh) { return nil }
        self.cancelRefresh()
        let refresh = GatewayStoreRefresh(revision: self.gateway.selectedEndpointRevision)
        self.activeRefresh = refresh
        let task = Task<Void, Never> { [weak self] in
            await self?.performRefresh(reason: reason, refresh: refresh)
        }
        refresh.task = task
        return task
    }

    private func cancelRefresh() {
        self.activeRefresh?.task?.cancel()
        self.activeRefresh = nil
    }

    private func refreshIsCurrent(_ refresh: GatewayStoreRefresh) -> Bool {
        self.activeRefresh === refresh && refresh.isCurrent(on: self.gateway)
    }

    private func ownsRefresh(_ refresh: GatewayStoreRefresh) -> Bool {
        self.activeRefresh === refresh && refresh.task?.isCancelled != true &&
            refresh.revision == self.gateway.selectedEndpointRevision
    }

    private var sourceIsCurrent: Bool {
        self.output.revision == self.gateway.selectedEndpointRevision &&
            self.output.lease.map(self.gateway.serverLeaseMatchesCurrentRoute) != false
    }

    private func clearReplacedSource() {
        if !self.sourceIsCurrent {
            self.output = Output(revision: self.gateway.selectedEndpointRevision)
        }
    }

    private func handle(_ delivery: GatewayConnection.PushDelivery) {
        self.clearReplacedSource()
        switch delivery.event {
        case let .disconnected(reason):
            // The transport finishes pending RPCs. Let that read apply its cache
            // policy; only the current terminal receipt may report transport failure.
            if delivery.isCurrent { self.output.lastError = reason }
        case .push(.snapshot):
            guard delivery.isCurrent, self.output.lease != delivery.serverLease else { return }
            self.output.lease = delivery.serverLease
            // The first hello belongs to an in-flight acquisition; let that read finish.
            if let refresh = self.activeRefresh, refresh.lease == nil,
               refresh.revision == self.output.revision
            {
                refresh.lease = delivery.serverLease
                return
            }
            _ = self.beginRefresh()
        case .push(.seqGap):
            self.cancelRefresh()
            _ = self.beginRefresh()
        default: break
        }
    }

    private func performRefresh(reason: RefreshReason, refresh: GatewayStoreRefresh) async {
        defer {
            if self.activeRefresh === refresh { self.activeRefresh = nil }
        }
        guard self.refreshIsCurrent(refresh) else { return }
        let previousError = self.lastError

        do {
            let lease = try await self.control.acquireServerLease(retryRejectedConnection: reason == .retryNow)
            guard self.refreshIsCurrent(refresh), self.gateway.serverLeaseMatchesCurrentState(lease) else { return }
            refresh.lease = lease
            self.output.lease = lease
            let data = try await self.control.health(
                timeout: AppTimeouts.seconds("macos.gateway.health", default: 15),
                ifCurrentServerLease: lease)
            guard self.refreshIsCurrent(refresh) else { return }
            if let decoded = decodeHealthSnapshot(from: data) {
                self.output.snapshot = decoded
                self.output.snapshotLease = lease
                self.output.lastError = nil
                if previousError != nil {
                    Self.logger.info("health refresh recovered")
                }
            } else {
                self.output.lastError = "health output not JSON"
                if reason != .background { self.output.snapshot = nil }
                if previousError != self.lastError {
                    Self.logger.warning("health refresh failed: output not JSON")
                }
            }
        } catch is GatewayConnection.BrowserOnly {
            if self.ownsRefresh(refresh) { self.output = Output(revision: refresh.revision) }
        } catch {
            guard self.ownsRefresh(refresh) else { return }
            if reason != .background { self.output.snapshot = nil }
            guard !(error is CancellationError), self.refreshIsCurrent(refresh) else { return }
            let desc = MacOpenClawIDConnectionIssue.current(error)?.message ?? error.localizedDescription
            self.output.lastError = desc
            if previousError != desc {
                Self.logger.error("health refresh failed \(desc, privacy: .public)")
            }
        }
    }

    private static func currentChannelFailure(_ summary: HealthSnapshot.ChannelSummary) -> String? {
        if let error = summary.lastError, !error.isEmpty { return error }
        if let probe = summary.probe, probe.ok == false { return self.describeProbeFailure(probe) }
        // Gateway owns grace windows; other producer health strings remain informational while healthy.
        // Blocked lifecycles retain their channel-authored terminal detail instead of a shared reason.
        if summary.lifecycle == "blocked" { return summary.healthState ?? ChannelFailure.blocked.rawValue }
        return summary.healthState.flatMap(ChannelFailure.init(rawValue:))?.rawValue
    }

    private static func describeProbeFailure(_ probe: HealthSnapshot.ChannelSummary.Probe) -> String {
        let elapsed = probe.elapsedMs.map { "\(Int($0))ms" }
        if let error = probe.error, error.lowercased().contains("timeout") {
            if let elapsed { return "Health check timed out (\(elapsed))" }
            return "Health check timed out"
        }
        let code = probe.status.map { "status \($0)" } ?? "status unknown"
        let reason = probe.error?.isEmpty == false ? probe.error! : "health check failed"
        if let elapsed { return "\(reason) (\(code), \(elapsed))" }
        return "\(reason) (\(code))"
    }

    private func resolveHealthChannel(
        _ snap: HealthSnapshot) -> (id: String, summary: HealthSnapshot.ChannelSummary)?
    {
        let order = snap.channelOrder ?? Array(snap.channels.keys)
        let channels = order.compactMap { id in snap.channels[id].map { (id: id, summary: $0) } }
        return channels.first { $0.summary.linked == true }
            ?? channels.first { $0.summary.linked != nil }
            ?? channels.first { $0.summary.configured == true }
            ?? channels.first {
                $0.summary.configured != nil || $0.summary.running != nil || $0.summary.connected != nil ||
                    $0.summary.lifecycle != nil
            }
    }

    private func resolveFallbackChannel(
        _ snap: HealthSnapshot,
        excluding id: String?) -> (id: String, summary: HealthSnapshot.ChannelSummary)?
    {
        let order = snap.channelOrder ?? Array(snap.channels.keys)
        for channelId in order {
            if channelId == id { continue }
            guard let summary = snap.channels[channelId], summary.enabled != false else { continue }
            if summary.configured == true, summary.linked != false, Self.currentChannelFailure(summary) == nil {
                return (id: channelId, summary: summary)
            }
        }
        return nil
    }

    private var presentation: (state: HealthState, summary: String) {
        if let error = self.lastError, !error.isEmpty {
            return (.degraded(error), "Health check failed: \(error)")
        }
        let snapshot = self.snapshot
        if let snap = snapshot, snap.ok == true, snap.ts > 0, snap.channels.isEmpty {
            return (.ok, "No channels configured")
        }
        guard let snap = snapshot, let link = self.resolveHealthChannel(snap) else {
            return (.unknown, "Health check pending")
        }
        let label = snap.channelLabels?[link.id] ?? link.id.capitalized
        if link.summary.enabled == false { return (.unknown, "\(label) disabled") }
        if link.summary.linked == false {
            // Linking is optional if another channel is healthy; keep the state and label in agreement.
            if let fallback = self.resolveFallbackChannel(snap, excluding: link.id) {
                let label = snap.channelLabels?[fallback.id] ?? fallback.id.capitalized
                return (.degraded("Not linked"), "\(label) ok · Not linked — run openclaw login")
            }
            return (.linkingNeeded, "Not linked — run openclaw login")
        }
        if link.summary.linked == nil, link.summary.configured != true {
            return (.unknown, "\(label) not configured")
        }
        let failure = Self.currentChannelFailure(link.summary)
        let state = failure.map(HealthState.degraded) ?? .ok
        if link.summary.linked == nil {
            if let failure { return (state, "\(label) degraded · \(failure)") }
            if link.summary.lifecycle == "ready" { return (state, "\(label) ready") }
            let summary = link.summary.running == true || link.summary.connected == true
                ? "\(label) running"
                : "\(label) configured"
            return (state, summary)
        }
        let auth = link.summary.authAgeMs.map { msToAge($0) } ?? "unknown"
        if let probe = link.summary.probe, probe.ok == false {
            let status = probe.status.map(String.init) ?? "?"
            let suffix = probe.status == nil ? "check degraded" : "check degraded · status \(status)"
            return (state, "linked · auth \(auth) · \(suffix)")
        }
        return (state, "linked · auth \(auth)" + (failure.map { " · \($0)" } ?? ""))
    }

    var state: HealthState {
        self.presentation.state
    }

    var summaryLine: String {
        if self.isRefreshing { return "Health check running…" }
        return self.presentation.summary
    }

    /// Short, human-friendly detail for the last failure, used in the UI.
    var detailLine: String? {
        if let error = self.lastError, !error.isEmpty {
            let lower = error.lowercased()
            if lower.contains("connection refused") {
                let port = GatewayEnvironment.gatewayPort()
                let host = GatewayConnectivityCoordinator.shared.localEndpointHostLabel ?? "127.0.0.1:\(port)"
                return "The gateway control port (\(host)) isn’t listening — restart OpenClaw to bring it back."
            }
            if lower.contains("timeout") {
                return "Timed out waiting for the control server; the gateway may be crashed or still starting."
            }
            return error
        }
        return nil
    }

    func describeFailure(from snap: HealthSnapshot, fallback: String?) -> String {
        if let link = self.resolveHealthChannel(snap) {
            if link.summary.linked == false { return "Not linked — run openclaw login" }
            if let failure = Self.currentChannelFailure(link.summary) { return failure }
        }
        if let fallback, !fallback.isEmpty {
            return fallback
        }
        return "health check failed"
    }

    var degradedSummary: String? {
        guard case let .degraded(reason) = self.state else { return nil }
        if reason == "[object Object]" || reason.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
           let snap = self.snapshot
        {
            return self.describeFailure(from: snap, fallback: reason)
        }
        return reason
    }
}

func msToAge(_ ms: Double) -> String {
    let minutes = Int(round(ms / 60000))
    if minutes < 1 { return "just now" }
    if minutes < 60 { return "\(minutes)m" }
    let hours = Int(round(Double(minutes) / 60))
    if hours < 48 { return "\(hours)h" }
    let days = Int(round(Double(hours) / 24))
    return "\(days)d"
}

func decodeHealthSnapshot(from data: Data) -> HealthSnapshot? {
    try? JSONDecoder().decode(HealthSnapshot.self, from: data)
}
