import AppKit
import Foundation
import OpenClawKit
import Security
import UserNotifications

@MainActor
struct NotificationManager {
    enum SendFailure: Error {
        case permissionMissing(OpenClawPermissionState)
        case unavailable
        case skipped
    }

    struct Center {
        var authorizationStatus: @MainActor () async -> UNAuthorizationStatus
        var requestAuthorization: @MainActor () async throws -> Bool
        var add: @MainActor (sending UNNotificationRequest) async throws -> Void
    }

    private let logger = Logger(subsystem: "ai.openclaw", category: "notifications")
    private let makeCenter: @MainActor () -> Center?

    init(makeCenter: @escaping @MainActor () -> Center? = {
        guard PermissionManager.notificationCenterAvailable else { return nil }
        let center = UNUserNotificationCenter.current()
        return Center(
            authorizationStatus: { await center.notificationSettings().authorizationStatus },
            requestAuthorization: { try await center.requestAuthorization(options: [.alert, .sound, .badge]) },
            add: { try await LiveNotificationCenter(center: center).add($0) })
    }) {
        self.makeCenter = makeCenter
    }

    private static let hasTimeSensitiveEntitlement: Bool = {
        guard let task = SecTaskCreateFromSelf(nil) else { return false }
        let key = "com.apple.developer.usernotifications.time-sensitive" as CFString
        guard let val = SecTaskCopyValueForEntitlement(task, key, nil) else { return false }
        return (val as? Bool) == true
    }()

    func send(
        title: String,
        body: String,
        sound: String?,
        priority: OpenClawNotificationPriority? = nil,
        identifier: String = UUID().uuidString,
        requestPermission: Bool = true,
        isCurrent: () -> Bool = { true }) async -> Result<Void, SendFailure>
    {
        guard let center = self.makeCenter() else {
            self.logger.warning("notification skipped: process has no bundle identity")
            return .failure(.unavailable)
        }
        let status = await center.authorizationStatus()
        guard !Task.isCancelled else { return .failure(.skipped) }
        if status == .notDetermined {
            guard requestPermission else { return .failure(.permissionMissing(.notDetermined)) }
            guard AppLaunchRuntimePlan.current.allowsActivation else {
                self.logger.warning(
                    "Notification permission deferred by --no-activate; relaunch without the flag and retry.")
                return .failure(.permissionMissing(.notDetermined))
            }
            let granted = try? await center.requestAuthorization()
            guard !Task.isCancelled else { return .failure(.skipped) }
            if granted != true {
                self.logger.warning("notification permission denied (request)")
                return .failure(.permissionMissing(.denied))
            }
        } else if !PermissionManager.isNotificationAuthorized(status: status) {
            self.logger.warning("notification permission denied status=\(status.rawValue)")
            return .failure(.permissionMissing(.denied))
        }

        let content = UNMutableNotificationContent()
        content.title = title
        content.body = body
        if let soundName = sound, !soundName.isEmpty {
            content.sound = UNNotificationSound(named: UNNotificationSoundName(soundName))
        }

        if let priority {
            switch priority {
            case .passive:
                content.interruptionLevel = .passive
            case .active:
                content.interruptionLevel = .active
            case .timeSensitive:
                if Self.hasTimeSensitiveEntitlement {
                    content.interruptionLevel = .timeSensitive
                } else {
                    self.logger.debug(
                        "time-sensitive notification requested without entitlement; falling back to active")
                    content.interruptionLevel = .active
                }
            }
        }

        guard isCurrent() else { return .failure(.skipped) }
        let req = UNNotificationRequest(identifier: identifier, content: content, trigger: nil)
        do {
            try await center.add(req)
            return .success(())
        } catch {
            self.logger.error("notification send failed: \(error.localizedDescription)")
            return .failure(error is CancellationError ? .skipped : .unavailable)
        }
    }
}

@MainActor
struct BackgroundSessionNotificationActions {
    private struct Action {
        let identifier: String
        let sourceIdentifier: String
        let open: () -> Void
    }

    private var actions: [Action] = []
    private let maximumActions = 64

    mutating func begin(sourceIdentifier: String, open: @escaping () -> Void)
        -> (identifier: String, retired: [String])?
    {
        guard !self.actions.contains(where: { $0.sourceIdentifier == sourceIdentifier }) else { return nil }
        // Actions retain routes, not windows. Retire the matching OS notice when
        // bounding this process-lifetime queue so eviction leaves no dead button.
        let retired = self.actions.count >= self.maximumActions ? self.retire([self.actions[0].identifier]) : []
        let requestIdentifier = "background-session-\(UUID().uuidString)"
        self.actions.append(Action(identifier: requestIdentifier, sourceIdentifier: sourceIdentifier, open: open))
        return (requestIdentifier, retired)
    }

    func contains(_ identifier: String) -> Bool {
        self.actions.contains { $0.identifier == identifier }
    }

    func openAction(for identifier: String) -> (() -> Void)? {
        self.actions.first { $0.identifier == identifier }?.open
    }

    mutating func finish(identifier: String, sent: Bool, sourceIsCurrent: Bool) -> [String] {
        // add's completion can follow retirement. Each attempt owns a distinct
        // OS identifier, so late cleanup cannot remove a replacement notice.
        sent && self.contains(identifier) && sourceIsCurrent ? [] : self.retire([identifier])
    }

    mutating func retire(_ identifiers: [String]) -> [String] {
        let removed = Set(identifiers)
        self.actions.removeAll { removed.contains($0.identifier) }
        return identifiers
    }

    mutating func stop() -> [String] {
        self.retire(self.actions.map(\.identifier))
    }
}

@MainActor
final class BackgroundSessionNotifications: NSObject, UNUserNotificationCenterDelegate {
    static let shared = BackgroundSessionNotifications()

    private var actions = BackgroundSessionNotificationActions()
    private var isRunning = false

    func start() {
        guard PermissionManager.notificationCenterAvailable else { return }
        UNUserNotificationCenter.current().delegate = self
        self.isRunning = true
    }

    func stop() {
        self.isRunning = false
        self.remove(self.actions.stop())
    }

    func send(identifier: String, isCurrent: @escaping () -> Bool, open: @escaping () -> Void) async {
        guard self.isRunning else { return }
        guard let admission = self.actions.begin(sourceIdentifier: identifier, open: open) else { return }
        self.remove(admission.retired)
        let result = await NotificationManager().send(
            title: "OpenClaw",
            body: "A background session finished. Open it to see the result.",
            sound: nil,
            identifier: admission.identifier,
            requestPermission: false,
            isCurrent: { self.actions.contains(admission.identifier) && isCurrent() })
        let sent = switch result {
        case .success: true
        case .failure: false
        }
        self.remove(self.actions.finish(identifier: admission.identifier, sent: sent, sourceIsCurrent: isCurrent()))
    }

    private func remove(_ identifiers: [String]) {
        guard !identifiers.isEmpty else { return }
        guard PermissionManager.notificationCenterAvailable else { return }
        UNUserNotificationCenter.current().removePendingNotificationRequests(withIdentifiers: identifiers)
        UNUserNotificationCenter.current().removeDeliveredNotifications(withIdentifiers: identifiers)
    }

    nonisolated func userNotificationCenter(
        _: UNUserNotificationCenter,
        willPresent _: UNNotification,
        withCompletionHandler completionHandler: @escaping (UNNotificationPresentationOptions) -> Void)
    {
        // This delegate is app-wide: an empty result would also silence existing
        // system.notify and test notifications that previously used OS presentation.
        completionHandler([.banner, .list, .sound, .badge])
    }

    nonisolated func userNotificationCenter(
        _: UNUserNotificationCenter,
        didReceive response: UNNotificationResponse) async
    {
        let identifier = response.notification.request.identifier
        let shouldOpen = response.actionIdentifier == UNNotificationDefaultActionIdentifier
        await MainActor.run {
            if shouldOpen, identifier.hasPrefix("background-session-") {
                if let open = self.actions.openAction(for: identifier) {
                    open()
                } else {
                    let alert = NSAlert()
                    alert.messageText = "Background Session Notification Expired"
                    alert.informativeText = "Open the session from its Gateway's session list."
                    AppActivation.shared.presentAlert(alert)
                }
            }
            self.remove(self.actions.retire([identifier]))
        }
    }
}

enum TestNotificationOutcome: Encodable, Equatable {
    case pending
    case sent
    case error(String)

    private enum CodingKeys: String, CodingKey {
        case state
        case message
    }

    func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        switch self {
        case .pending:
            try container.encode("pending", forKey: .state)
        case .sent:
            try container.encode("sent", forKey: .state)
        case let .error(message):
            try container.encode("error", forKey: .state)
            try container.encode(message, forKey: .message)
        }
    }
}

@MainActor
enum TestNotificationAction {
    static func send() async -> TestNotificationOutcome {
        let result = await NotificationManager().send(
            title: "OpenClaw",
            body: "Test notification",
            sound: nil)
        if case .success = result { return .sent }
        return .error("Notification could not be sent. Check System Settings → Notifications and try again.")
    }
}
