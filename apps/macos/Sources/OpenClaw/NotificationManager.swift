import AppKit
import Foundation
import OpenClawKit
import Security
import UserNotifications

@MainActor
protocol NotificationSendCenter {
    func authorizationStatus() async -> UNAuthorizationStatus
    func requestAuthorization(options: UNAuthorizationOptions) async throws -> Bool
    func enqueue(_ request: sending UNNotificationRequest) async throws
}

extension UNUserNotificationCenter: NotificationSendCenter {
    func authorizationStatus() async -> UNAuthorizationStatus {
        await self.notificationSettings().authorizationStatus
    }

    func enqueue(_ request: sending UNNotificationRequest) async throws {
        try await LiveNotificationCenter(center: self).add(request)
    }
}

@MainActor
struct NotificationManager {
    enum SendResult: Sendable, Equatable {
        case sent
        case permissionDenied
        case failed
    }

    private let logger = Logger(subsystem: "ai.openclaw", category: "notifications")
    private let makeCenter: () -> (any NotificationSendCenter)?

    init(makeCenter: @escaping () -> (any NotificationSendCenter)? = {
        PermissionManager.notificationCenterAvailable ? UNUserNotificationCenter.current() : nil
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
        isCurrent: () -> Bool = { true }) async -> SendResult
    {
        guard let center = self.makeCenter() else {
            self.logger.warning("notification skipped: process has no bundle identity")
            return .failed
        }
        let status = await center.authorizationStatus()
        guard !Task.isCancelled else { return .failed }
        if status == .notDetermined {
            guard requestPermission else { return .failed }
            guard AppLaunchRuntimePlan.current.allowsActivation else {
                self.logger.warning(
                    "Notification permission deferred by --no-activate; relaunch without the flag and retry.")
                return .failed
            }
            let granted = try? await center.requestAuthorization(options: [.alert, .sound, .badge])
            guard !Task.isCancelled else { return .failed }
            if granted != true {
                self.logger.warning("notification permission not granted (request)")
                return granted == false ? .permissionDenied : .failed
            }
        } else if !PermissionManager.isNotificationAuthorized(status: status) {
            self.logger.warning("notification permission denied status=\(status.rawValue)")
            return status == .denied ? .permissionDenied : .failed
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

        guard isCurrent() else { return .failed }
        let req = UNNotificationRequest(identifier: identifier, content: content, trigger: nil)
        do {
            try await center.enqueue(req)
            return .sent
        } catch {
            self.logger.error("notification send failed: \(error.localizedDescription)")
            return .failed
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
        self.remove(self.actions.finish(
            identifier: admission.identifier,
            sent: result == .sent,
            sourceIsCurrent: isCurrent()))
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
    case error(Failure)

    enum Failure: Equatable {
        case permissionDenied
        case failed

        var message: String {
            switch self {
            case .permissionDenied:
                String(localized:
                    "Notifications are blocked. Allow OpenClaw in System Settings > Notifications, then try again.")
            case .failed:
                String(localized: "Couldn’t send the test notification. Try again.")
            }
        }
    }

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
        case let .error(failure):
            try container.encode("error", forKey: .state)
            try container.encode(failure.message, forKey: .message)
        }
    }
}

@MainActor
enum TestNotificationAction {
    static func send(using manager: NotificationManager = NotificationManager()) async -> TestNotificationOutcome {
        let result = await manager.send(
            title: "OpenClaw",
            body: "Test notification",
            sound: nil)
        switch result {
        case .sent:
            return .sent
        case .permissionDenied:
            return .error(.permissionDenied)
        case .failed:
            return .error(.failed)
        }
    }
}
