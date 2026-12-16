import Foundation
import OpenClawKit
import SwiftUI
@preconcurrency import UserNotifications

#if DEBUG && targetEnvironment(simulator)
@MainActor
struct SimulatorCapabilityProbeView: View {
    @Environment(\.scenePhase) private var scenePhase
    @State private var started = false
    @State private var outcome = "waiting"

    var body: some View {
        if let mode = Self.selectedMode {
            Color.clear
                .frame(width: 1, height: 1)
                .allowsHitTesting(false)
                .accessibilityElement(children: .ignore)
                .accessibilityIdentifier("OpenClaw.CapabilityProbe")
                .accessibilityLabel(Text(verbatim: "Simulator capability probe"))
                .accessibilityValue(self.outcome)
                .task(id: self.scenePhase) {
                    guard self.scenePhase == .active, !self.started else { return }
                    self.started = true
                    self.outcome = "running"
                    do {
                        try await SimulatorCapabilityProbe.run(mode)
                        self.outcome = "passed"
                    } catch let failure as SimulatorCapabilityProbe.Failure {
                        self.outcome = "failed:\(failure.phase)"
                    } catch is CancellationError {
                        self.outcome = "failed:cancelled"
                    } catch {
                        self.outcome = "failed:probe"
                    }
                }
        }
    }

    private static var selectedMode: SimulatorCapabilityProbe.Mode? {
        let process = ProcessInfo.processInfo
        let arguments = process.arguments
        guard process.environment["OPENCLAW_SIMULATOR_FIDELITY"] == "1",
              let index = arguments.firstIndex(of: "--openclaw-simulator-capability"),
              arguments.indices.contains(index + 1)
        else { return nil }
        return SimulatorCapabilityProbe.Mode(rawValue: arguments[index + 1])
    }
}

@MainActor
private enum SimulatorCapabilityProbe {
    enum Mode: String {
        case network
        case notifications
    }

    struct Failure: Error {
        let phase: String
    }

    static func run(_ mode: Mode) async throws {
        switch mode {
        case .network: try await self.network()
        case .notifications: try await self.notifications()
        }
        try Task.checkCancellation()
    }

    private struct HealthResponse: Decodable {
        let ok: Bool
    }

    private static func network() async throws {
        guard let rawURL = ProcessInfo.processInfo.environment["OPENCLAW_FIDELITY_LOOPBACK_URL"],
              let url = URL(string: rawURL),
              url.scheme == "http", url.host == "127.0.0.1", url.path == "/health"
        else { throw Failure(phase: "loopback-input") }
        let status = try await NetworkStatusService().currentStatus()
        guard status.status == .satisfied else { throw Failure(phase: "network-path") }
        let configuration = URLSessionConfiguration.ephemeral
        configuration.timeoutIntervalForRequest = 5
        configuration.timeoutIntervalForResource = 5
        let session = URLSession(configuration: configuration)
        defer { session.invalidateAndCancel() }
        let (data, response) = try await session.data(from: url)
        guard (response as? HTTPURLResponse)?.statusCode == 200,
              try JSONDecoder().decode(HealthResponse.self, from: data).ok
        else { throw Failure(phase: "loopback-response") }
    }

    private static func notifications() async throws {
        let center = UNUserNotificationCenter.current()
        let adapter = LiveNotificationCenter(center: center)
        let initialStatus = try await self.perform("initial-settings", timeoutSeconds: 60) {
            await adapter.authorizationStatus()
        }
        guard case .notDetermined = initialStatus else { throw Failure(phase: "initial-state-unexpected") }
        let granted = try await self.perform("authorization") {
            await PermissionRequestBridge.awaitRequest { completion in
                center.requestAuthorization(
                    options: [.provisional],
                    completionHandler: { @Sendable granted, _ in completion(granted) })
            }
        }
        guard granted else { throw Failure(phase: "authorization-denied") }
        let status = try await self.perform("authorization-status") {
            await adapter.authorizationStatus()
        }
        guard case .provisional = status else { throw Failure(phase: "authorization-status") }

        let deliveredID = "openclaw-fidelity-delivered-\(UUID().uuidString)"
        let deliveredControlID = "openclaw-fidelity-delivered-control-\(UUID().uuidString)"
        let pendingID = "openclaw-fidelity-pending-\(UUID().uuidString)"
        let identifiers = [deliveredID, deliveredControlID, pendingID]
        defer {
            center.removePendingNotificationRequests(withIdentifiers: identifiers)
            center.removeDeliveredNotifications(withIdentifiers: identifiers)
        }
        let pending = self.request(identifier: pendingID, delay: 3600)
        let deliveredControl = self.request(identifier: deliveredControlID, delay: 1)
        let delivery = self.request(identifier: deliveredID, delay: 1)
        try await self.schedule(pending, phase: "schedule-control", adapter: adapter)
        try await self.schedule(deliveredControl, phase: "schedule-delivered-control", adapter: adapter)
        try await self.schedule(delivery, phase: "schedule-delivery", adapter: adapter)
        try await self.wait("delivery") {
            let delivered = await adapter.deliveredNotifications()
            return delivered.contains { $0.identifier == deliveredID }
                && delivered.contains { $0.identifier == deliveredControlID }
        }
        try Task.checkCancellation()
        await adapter.removePendingNotificationRequests(withIdentifiers: [deliveredID])
        await adapter.removeDeliveredNotifications(withIdentifiers: [deliveredID])
        try await self.wait("targeted-removal") {
            let delivered = await adapter.deliveredNotifications()
            let pending = await center.pendingNotificationRequests()
            return !delivered.contains { $0.identifier == deliveredID }
                && delivered.contains { $0.identifier == deliveredControlID }
                && !pending.contains { $0.identifier == deliveredID }
                && pending.contains { $0.identifier == pendingID }
        }
        try Task.checkCancellation()
        await adapter.removePendingNotificationRequests(withIdentifiers: [pendingID, deliveredControlID])
        await adapter.removeDeliveredNotifications(withIdentifiers: [deliveredControlID])
        try await self.wait("cleanup") {
            let delivered = await adapter.deliveredNotifications()
            let pending = await center.pendingNotificationRequests()
            return delivered.allSatisfy { !identifiers.contains($0.identifier) }
                && pending.allSatisfy { !identifiers.contains($0.identifier) }
        }
    }

    private static func schedule(
        _ request: UNNotificationRequest,
        phase: String,
        adapter: LiveNotificationCenter) async throws
    {
        try Task.checkCancellation()
        try await AsyncTimeout.withTimeout(
            seconds: 10,
            onTimeout: { Failure(phase: "\(phase)-timeout") },
            operation: {
                do {
                    try Task.checkCancellation()
                    try await adapter.add(request)
                    try Task.checkCancellation()
                } catch {
                    await adapter.removePendingNotificationRequests(withIdentifiers: [request.identifier])
                    await adapter.removeDeliveredNotifications(withIdentifiers: [request.identifier])
                    if error is CancellationError { throw error }
                    throw Failure(phase: "\(phase)-rejected")
                }
            })
    }

    private static func perform<Value: Sendable>(
        _ phase: String,
        timeoutSeconds: Double = 10,
        operation: @escaping @Sendable () async throws -> Value) async throws -> Value
    {
        try Task.checkCancellation()
        let result = await NotificationOperationRunner.run(timeoutSeconds: timeoutSeconds, operation: operation)
        try Task.checkCancellation()
        guard case let .success(value) = result else { throw Failure(phase: phase) }
        return value
    }

    private static func wait(
        _ phase: String,
        condition: @escaping @Sendable () async -> Bool) async throws
    {
        try await AsyncTimeout.withTimeout(
            seconds: 10,
            onTimeout: { Failure(phase: phase) },
            operation: {
                while await !condition() {
                    try await Task.sleep(for: .milliseconds(100))
                }
            })
    }

    private static func request(identifier: String, delay: TimeInterval) -> UNNotificationRequest {
        let content = UNMutableNotificationContent()
        content.title = "OpenClaw simulator fidelity"
        content.body = "Synthetic notification delivery probe"
        content.interruptionLevel = .passive
        content.userInfo = [
            "openclaw": [
                "kind": ApprovalNotificationBridge.exec.requestedKind,
                "approvalId": UUID().uuidString,
                "gatewayDeviceId": UUID().uuidString,
            ],
        ]
        return UNNotificationRequest(
            identifier: identifier,
            content: content,
            trigger: UNTimeIntervalNotificationTrigger(timeInterval: delay, repeats: false))
    }
}
#endif
