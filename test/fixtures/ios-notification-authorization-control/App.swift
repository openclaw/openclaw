import Foundation
import UIKit
@preconcurrency import UserNotifications

private func controlArgument(_ key: String, choices: Set<String>) -> String? {
    let arguments = ProcessInfo.processInfo.arguments
    let indices = arguments.indices.filter { arguments[$0] == key }
    guard indices.count == 1, let index = indices.first, index + 1 < arguments.count else { return nil }
    let value = arguments[index + 1]
    return choices.contains(value) ? value : nil
}

private func removeControlNotification(_ identifier: String) {
    let center = UNUserNotificationCenter.current()
    center.removePendingNotificationRequests(withIdentifiers: [identifier])
    center.removeDeliveredNotifications(withIdentifiers: [identifier])
}

private final class AuthorizationCallbackArrival: @unchecked Sendable {
    private let lock = NSLock()
    private var arrived = false

    func mark() {
        self.lock.withLock { self.arrived = true }
    }

    func snapshot() -> Bool {
        self.lock.withLock { self.arrived }
    }
}

@main
@MainActor
final class ControlAppDelegate: UIResponder, UIApplicationDelegate {
    func application(
        _: UIApplication,
        configurationForConnecting session: UISceneSession,
        options _: UIScene.ConnectionOptions) -> UISceneConfiguration
    {
        let configuration = UISceneConfiguration(name: "Control", sessionRole: session.role)
        configuration.sceneClass = UIWindowScene.self
        configuration.delegateClass = ControlSceneDelegate.self
        return configuration
    }
}

@MainActor
final class ControlSceneDelegate: UIResponder, UIWindowSceneDelegate {
    var window: UIWindow?
    private var requestButton: UIButton?
    private var resultLabel: UILabel?
    private var initialSettingsCompletedAt: Double?
    private var started = false
    private var finished = false
    private var initialSettingsReceived = false
    private var initialTimerActive = false
    private var initialAuthorizationStatus: Int?
    private let initialSettingsArrival = AuthorizationCallbackArrival()
    private var authorizationStartedAt: Double?
    private var authorizationCompletedAt: Double?
    private var authorizationTimerActive = false
    private let includeAlert = ProcessInfo.processInfo.arguments.contains("--include-alert")
    private let requestPriority = controlArgument("--request-priority", choices: ["passive", "active"])
    private let requestTrigger = controlArgument(
        "--request-trigger",
        choices: ["immediate", "deferred", "calendar", "short"])
    private var requestRemoved = false
    private var resolvedTriggerDelayMs: Int?
    private var triggerDelaySeconds: Int {
        self.requestTrigger == "immediate" ? 0 : self.requestTrigger == "short" ? 60 : 3600
    }

    private let notificationIdentifier = "openclaw-notification-control"
    private var schedulingStartedAt: Double?
    private var schedulingStartEpochMs: Int?
    private var schedulingEndEpochMs: Int?
    private var schedulingCallbackReceived = false
    private var schedulingErrorCategory = "none"
    private var schedulingErrorCode: Int?
    private var pendingObserved = false
    private var pendingRemoved = false
    private var callbackReceived = false
    private let callbackArrival = AuthorizationCallbackArrival()
    private var granted: Bool?
    private var errorCategory = "none"
    private var errorCode: Int?
    private var authorizationStatus: Int?
    private var notificationCenterSetting: Int?
    private var alertSetting: Int?
    private var startedAt = 0.0

    func scene(
        _ scene: UIScene,
        willConnectTo _: UISceneSession,
        options _: UIScene.ConnectionOptions)
    {
        guard let scene = scene as? UIWindowScene else { return }
        let window = UIWindow(windowScene: scene)
        let controller = UIViewController()
        controller.view.backgroundColor = .systemBackground
        let label = UILabel()
        label.text = "waiting"
        label.isAccessibilityElement = true
        label.accessibilityIdentifier = "NotificationControl.Result"
        label.accessibilityLabel = "Notification control result"
        self.resultLabel = label
        let button = UIButton(type: .system)
        button.setTitle("Request notifications", for: .normal)
        button.accessibilityIdentifier = "NotificationControl.Request"
        button.isEnabled = false
        button.addTarget(self, action: #selector(self.requestPermission), for: .touchUpInside)
        self.requestButton = button
        let stack = UIStackView(arrangedSubviews: [label, button])
        stack.axis = .vertical
        stack.spacing = 20
        stack.translatesAutoresizingMaskIntoConstraints = false
        controller.view.addSubview(stack)
        NSLayoutConstraint.activate([
            stack.centerXAnchor.constraint(equalTo: controller.view.centerXAnchor),
            stack.centerYAnchor.constraint(equalTo: controller.view.centerYAnchor),
        ])
        window.rootViewController = controller
        window.makeKeyAndVisible()
        self.window = window
    }

    func sceneDidBecomeActive(_: UIScene) {
        guard !self.started else { return }
        self.started = true
        self.startedAt = ProcessInfo.processInfo.systemUptime
        guard self.requestPriority != nil, self.requestTrigger != nil else {
            self.finished = true
            self.write("configuration-failed")
            return
        }
        self.initialTimerActive = true
        self.write("initial-settings-started")
        DispatchQueue.main.asyncAfter(deadline: .now() + 60) {
            guard !self.finished, self.initialTimerActive else { return }
            self.initialTimerActive = false
            self.finished = true
            self.write("initial-settings-timeout")
        }
        let arrival = self.initialSettingsArrival
        UNUserNotificationCenter.current().getNotificationSettings { @Sendable [weak self, arrival] settings in
            arrival.mark()
            let status = settings.authorizationStatus.rawValue
            let fresh = settings.authorizationStatus == .notDetermined
            DispatchQueue.main.async {
                guard let self, !self.finished, self.initialTimerActive else { return }
                self.initialTimerActive = false
                self.initialSettingsReceived = true
                self.initialAuthorizationStatus = status
                guard fresh else {
                    self.finished = true
                    self.write("initial-state-unexpected")
                    return
                }
                self.initialSettingsCompletedAt = ProcessInfo.processInfo.systemUptime
                self.requestButton?.isEnabled = true
                self.write("ready-for-permission")
            }
        }
    }

    @objc private func requestPermission() {
        guard self.initialSettingsReceived, !self.finished, self.authorizationStartedAt == nil else { return }
        self.requestButton?.isEnabled = false
        self.requestAuthorization()
    }

    private func requestAuthorization() {
        self.authorizationStartedAt = ProcessInfo.processInfo.systemUptime
        self.authorizationTimerActive = true
        self.write("request-started")
        DispatchQueue.main.asyncAfter(deadline: .now() + 30) {
            guard !self.finished, self.authorizationTimerActive else { return }
            self.finished = true
            self.write(self.callbackReceived ? "final-settings-timeout" : "authorization-timeout")
        }
        let center = UNUserNotificationCenter.current()
        let arrival = self.callbackArrival
        let options: UNAuthorizationOptions = [.alert]
        center.requestAuthorization(options: options) { @Sendable [weak self, arrival] ok, error in
            arrival.mark()
            let category: String
            let code: Int?
            if let error = error as NSError? {
                category = error.domain == UNErrorDomain ? "user-notifications" : "other"
                code = (-1_000_000...1_000_000).contains(error.code) ? error.code : nil
            } else {
                category = "none"
                code = nil
            }
            DispatchQueue.main.async {
                guard let self, !self.finished else { return }
                self.callbackReceived = true
                self.granted = ok
                self.errorCategory = category
                self.errorCode = code
                self.write("callback-received")
                UNUserNotificationCenter.current().getNotificationSettings { @Sendable [weak self] settings in
                    let authorization = settings.authorizationStatus.rawValue
                    let center = settings.notificationCenterSetting.rawValue
                    let alert = settings.alertSetting.rawValue
                    let authorized = settings.authorizationStatus == .authorized
                    DispatchQueue.main.async {
                        guard let self, !self.finished else { return }
                        self.authorizationTimerActive = false
                        self.authorizationCompletedAt = ProcessInfo.processInfo.systemUptime
                        self.authorizationStatus = authorization
                        self.notificationCenterSetting = center
                        self.alertSetting = alert
                        guard ok, authorized, self.errorCategory == "none" else {
                            self.finished = true
                            self.write("failed")
                            return
                        }
                        self.scheduleNotification()
                    }
                }
            }
        }
    }

    private func scheduleNotification() {
        self.schedulingStartedAt = ProcessInfo.processInfo.systemUptime
        self.schedulingStartEpochMs = Int(Date().timeIntervalSince1970 * 1000)
        self.write("schedule-started")
        let identifier = self.notificationIdentifier
        DispatchQueue.main.asyncAfter(deadline: .now() + 10) {
            guard !self.finished else { return }
            self.finished = true
            removeControlNotification(identifier)
            self.write("schedule-timeout")
        }
        let content = UNMutableNotificationContent()
        content.title = "OpenClaw simulator fidelity"
        content.body = "Synthetic notification delivery probe"
        content.interruptionLevel = self.requestPriority == "active" ? .active : .passive
        let trigger: UNNotificationTrigger?
        let nextDate: Date?
        if self.requestTrigger == "immediate" {
            trigger = nil
            nextDate = nil
        } else if self.requestTrigger == "calendar" {
            var calendar = Calendar(identifier: .gregorian)
            calendar.timeZone = .gmt
            var components = calendar.dateComponents(
                [.year, .month, .day, .hour, .minute, .second],
                from: Date().addingTimeInterval(3600))
            components.calendar = calendar
            components.timeZone = calendar.timeZone
            let calendarTrigger = UNCalendarNotificationTrigger(dateMatching: components, repeats: false)
            trigger = calendarTrigger
            nextDate = calendarTrigger.nextTriggerDate()
        } else {
            let intervalTrigger = UNTimeIntervalNotificationTrigger(
                timeInterval: TimeInterval(self.triggerDelaySeconds), repeats: false)
            trigger = intervalTrigger
            nextDate = intervalTrigger.nextTriggerDate()
        }
        if trigger != nil {
            guard let nextDate else {
                self.finished = true
                self.write("trigger-invalid")
                return
            }
            let delay = nextDate.timeIntervalSinceNow
            self.resolvedTriggerDelayMs = Int(delay * 1000)
            guard abs(delay - Double(self.triggerDelaySeconds)) <= 2 else {
                self.finished = true
                self.write("trigger-invalid")
                return
            }
        }
        let request = UNNotificationRequest(identifier: identifier, content: content, trigger: trigger)
        UNUserNotificationCenter.current().add(request) { @Sendable [weak self] error in
            let category: String
            let code: Int?
            if let error = error as NSError? {
                category = error.domain == UNErrorDomain ? "user-notifications" : "other"
                code = (-1_000_000...1_000_000).contains(error.code) ? error.code : nil
            } else {
                category = "none"
                code = nil
            }
            DispatchQueue.main.async {
                guard let self, !self.finished else {
                    removeControlNotification(identifier)
                    return
                }
                self.schedulingEndEpochMs = Int(Date().timeIntervalSince1970 * 1000)
                self.schedulingCallbackReceived = true
                self.schedulingErrorCategory = category
                self.schedulingErrorCode = code
                guard category == "none" else {
                    self.finished = true
                    removeControlNotification(identifier)
                    self.write("schedule-failed")
                    return
                }
                UNUserNotificationCenter.current().getPendingNotificationRequests { @Sendable [weak self] requests in
                    let observed = requests.contains { $0.identifier == identifier }
                    removeControlNotification(identifier)
                    UNUserNotificationCenter.current()
                        .getPendingNotificationRequests { @Sendable [weak self] remaining in
                            let removed = !remaining.contains { $0.identifier == identifier }
                            UNUserNotificationCenter.current()
                                .getDeliveredNotifications { @Sendable [weak self] delivered in
                                    let deliveredRemoved = !delivered.contains { $0.request.identifier == identifier }
                                    DispatchQueue.main.async {
                                        guard let self, !self.finished else {
                                            removeControlNotification(identifier)
                                            return
                                        }
                                        self.pendingObserved = observed
                                        self.pendingRemoved = removed
                                        self.requestRemoved = removed && deliveredRemoved
                                        self.finished = true
                                        let immediate = self.requestTrigger == "immediate"
                                        let passed = self.requestRemoved && (immediate || observed)
                                        self.write(passed ? (immediate ? "accepted" : "passed") : "schedule-missing")
                                    }
                                }
                        }
                }
            }
        }
    }

    private func write(_ state: String) {
        self.resultLabel?.text = state
        self.resultLabel?.accessibilityValue = state
        var result: [String: Any] = [
            "schema": 1,
            "authorizationMode": "explicit-alert",
            "bundleMatches": Bundle.main.bundleIdentifier == "dev.openclaw.notification-authorization-control",
            "executableMatches": Bundle.main.executableURL?.lastPathComponent == "NotificationAuthorizationControl",
            "packageTypeMatches": Bundle.main.object(forInfoDictionaryKey: "CFBundlePackageType") as? String == "APPL",
            "state": state,
            "applicationState": UIApplication.shared.applicationState.rawValue,
            "initialSettingsReceived": self.initialSettingsReceived,
            "initialSettingsArrived": self.initialSettingsArrival.snapshot(),
            "callbackReceived": self.callbackReceived,
            "callbackArrived": self.callbackArrival.snapshot(),
            "errorCategory": self.errorCategory,
            "includeAlert": self.includeAlert,
            "schedulingCallbackReceived": self.schedulingCallbackReceived,
            "schedulingErrorCategory": self.schedulingErrorCategory,
            "pendingObserved": self.pendingObserved,
            "pendingRemoved": self.pendingRemoved,
            "requestRemoved": self.requestRemoved,
            "triggerDelaySeconds": self.triggerDelaySeconds,
            "oracle": self.requestTrigger == "immediate" ? "add-acceptance-only" : "pending-observe-remove",
            "elapsedMs": Int((ProcessInfo.processInfo.systemUptime - self.startedAt) * 1000),
        ]
        if let priority = self.requestPriority { result["requestPriority"] = priority }
        if let trigger = self.requestTrigger { result["requestTrigger"] = trigger }
        if let status = initialAuthorizationStatus {
            result["initialAuthorizationStatus"] = status
        }
        if let start = authorizationStartedAt {
            result["initialReadinessMs"] = Int(((self.initialSettingsCompletedAt ?? start) - self.startedAt) * 1000)
            result["authorizationElapsedMs"] =
                Int(((self.authorizationCompletedAt ?? ProcessInfo.processInfo.systemUptime) - start) * 1000)
        }
        if let start = schedulingStartedAt {
            result["schedulingElapsedMs"] = Int((ProcessInfo.processInfo.systemUptime - start) * 1000)
        }
        if let delay = self.resolvedTriggerDelayMs { result["resolvedTriggerDelayMs"] = delay }
        if let stamp = self.schedulingStartEpochMs { result["schedulingStartEpochMs"] = stamp }
        if let stamp = self.schedulingEndEpochMs { result["schedulingEndEpochMs"] = stamp }
        if let code = schedulingErrorCode {
            result["schedulingErrorCode"] = code
        }
        if let granted {
            result["granted"] = granted
        }
        if let code = errorCode {
            result["errorCode"] = code
        }
        if let status = authorizationStatus {
            result["authorizationStatus"] = status
        }
        if let setting = notificationCenterSetting {
            result["notificationCenterSetting"] = setting
        }
        if let setting = alertSetting { result["alertSetting"] = setting }
        do {
            let directory = FileManager.default.urls(for: .documentDirectory, in: .userDomainMask)[0]
            try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
            let data = try JSONSerialization.data(withJSONObject: result, options: [.sortedKeys])
            try data.write(to: directory.appendingPathComponent("notification-control.json"), options: .atomic)
        } catch {
            print("NOTIFICATION_CONTROL_WRITE_FAILED")
        }
    }
}
