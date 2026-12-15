// swiftformat:options --test-case-name-format standard-identifiers
import Foundation
import OpenClawKit
import Testing
import UIKit
@preconcurrency import UserNotifications
@testable import OpenClaw

#if targetEnvironment(simulator)
@Suite(
    .enabled(
        if: ProcessInfo.processInfo.environment["OPENCLAW_SIMULATOR_FIDELITY"] == "1",
        "Requires a fresh task-owned simulator and the fidelity harness."),
    .serialized)
@MainActor
struct SimulatorCapabilityFidelityTests {
    @Test func networkPathAndLoopback() async throws {
        let rawURL = try #require(ProcessInfo.processInfo.environment["OPENCLAW_FIDELITY_LOOPBACK_URL"])
        let url = try #require(URL(string: rawURL))
        try #require(url.scheme == "http" && url.host == "127.0.0.1" && url.path == "/health")
        let status = try await NetworkStatusService().currentStatus()
        #expect(status.status == .satisfied)

        let configuration = URLSessionConfiguration.ephemeral
        configuration.timeoutIntervalForRequest = 5
        configuration.timeoutIntervalForResource = 5
        let session = URLSession(configuration: configuration)
        defer { session.invalidateAndCancel() }
        let (data, response) = try await session.data(from: url)
        let http = try #require(response as? HTTPURLResponse)
        #expect(http.statusCode == 200)
        let payload = try JSONDecoder().decode(HealthResponse.self, from: data)
        #expect(payload.ok)
    }

    @Test func notificationCenterDeliveryAndRemoval() async throws {
        let hostState = try await self.waitForActiveHost()
        let center = UNUserNotificationCenter.current()
        let adapter = LiveNotificationCenter(center: center)
        let authorization = await NotificationOperationRunner.run(timeoutSeconds: 10) {
            await PermissionRequestBridge.awaitRequest { completion in
                center.requestAuthorization(
                    options: [.provisional, .alert, .badge, .sound],
                    completionHandler: { @Sendable granted, _ in completion(granted) })
            }
        }
        let granted: Bool
        do {
            granted = try authorization.get()
        } catch {
            Issue.record("Notification authorization failed; \(hostState); current \(self.hostState())")
            throw error
        }
        try #require(granted)
        let status = await adapter.authorizationStatus()
        guard case .provisional = status else {
            Issue.record("Expected provisional authorization on the fresh simulator; received \(status)")
            return
        }

        let deliveredID = "openclaw-fidelity-delivered-\(UUID().uuidString)"
        let pendingID = "openclaw-fidelity-pending-\(UUID().uuidString)"
        let identifiers = [deliveredID, pendingID]
        defer {
            center.removePendingNotificationRequests(withIdentifiers: identifiers)
            center.removeDeliveredNotifications(withIdentifiers: identifiers)
        }
        try await self.schedule(
            self.request(identifier: pendingID, delay: 3600),
            stage: "pending control",
            adapter: adapter,
            center: center)
        try await self.schedule(
            self.request(identifier: deliveredID, delay: 1),
            stage: "delivery probe",
            adapter: adapter,
            center: center)
        try await waitForCapability {
            await adapter.deliveredNotifications().contains { $0.identifier == deliveredID }
        }
        await adapter.removePendingNotificationRequests(withIdentifiers: [deliveredID])
        await adapter.removeDeliveredNotifications(withIdentifiers: [deliveredID])
        try await waitForCapability {
            let delivered = await adapter.deliveredNotifications()
            let pending = await center.pendingNotificationRequests()
            return !delivered.contains { $0.identifier == deliveredID }
                && !pending.contains { $0.identifier == deliveredID }
                && pending.contains { $0.identifier == pendingID }
        }
        await adapter.removePendingNotificationRequests(withIdentifiers: [pendingID])
        try await waitForCapability {
            await center.pendingNotificationRequests().allSatisfy { !identifiers.contains($0.identifier) }
        }
    }

    private struct HealthResponse: Decodable {
        let ok: Bool
    }

    private func waitForActiveHost() async throws -> String {
        let initial = self.hostState()
        do {
            try await waitForCapability {
                await MainActor.run { UIApplication.shared.applicationState == .active }
            }
        } catch {
            Issue.record("Capability host did not become active; initial \(initial); current \(self.hostState())")
            throw error
        }
        return "host initial \(initial); admitted \(self.hostState())"
    }

    private func hostState() -> String {
        let application = UIApplication.shared
        let scenes = application.connectedScenes.map(\.activationState.rawValue).sorted()
        return "application=\(application.applicationState.rawValue) scenes=\(scenes)"
    }

    private func schedule(
        _ request: UNNotificationRequest,
        stage: String,
        adapter: LiveNotificationCenter,
        center: UNUserNotificationCenter) async throws
    {
        do {
            try await adapter.add(request)
        } catch {
            let settings = await NotificationOperationRunner.run(timeoutSeconds: 5) {
                let value = await center.notificationSettings()
                return "authorization=\(value.authorizationStatus.rawValue) "
                    + "notificationCenter=\(value.notificationCenterSetting.rawValue) "
                    + "alerts=\(value.alertSetting.rawValue) sounds=\(value.soundSetting.rawValue) "
                    + "badges=\(value.badgeSetting.rawValue)"
            }
            let details = (try? settings.get()) ?? "settings unavailable"
            Issue.record("Notification scheduling failed for \(stage): \(details)")
            throw error
        }
    }

    private func request(identifier: String, delay: TimeInterval) -> UNNotificationRequest {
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

private func waitForCapability(_ condition: @escaping @Sendable () async -> Bool) async throws {
    try await AsyncTimeout.withTimeout(
        seconds: 10,
        onTimeout: { URLError(.timedOut) },
        operation: {
            while await !condition() {
                try await Task.sleep(for: .milliseconds(100))
            }
        })
}
#endif
