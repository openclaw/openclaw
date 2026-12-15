import Foundation
import UIKit
@preconcurrency import UserNotifications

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
    private let notificationIdentifier = "openclaw-notification-control"
    private var schedulingStartedAt: Double?
    private var schedulingCallbackReceived = false
    private var schedulingAttemptCount = 0
    private var firstSchedulingErrorCode: Int?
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
        window.rootViewController = controller
        window.makeKeyAndVisible()
        self.window = window
    }

    func sceneDidBecomeActive(_: UIScene) {
        guard !self.started else { return }
        self.started = true
        self.startedAt = ProcessInfo.processInfo.systemUptime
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
                self.requestAuthorization()
            }
        }
    }

    private func requestAuthorization() {
        self.authorizationStartedAt = ProcessInfo.processInfo.systemUptime
        self.authorizationTimerActive = true
        self.write("request-started")
        DispatchQueue.main.asyncAfter(deadline: .now() + 10) {
            guard !self.finished, self.authorizationTimerActive else { return }
            self.finished = true
            self.write(self.callbackReceived ? "final-settings-timeout" : "authorization-timeout")
        }
        let center = UNUserNotificationCenter.current()
        let arrival = self.callbackArrival
        let options: UNAuthorizationOptions = self.includeAlert ? [.alert, .provisional] : [.provisional]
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
                    let provisional = settings.authorizationStatus == .provisional
                    DispatchQueue.main.async {
                        guard let self, !self.finished else { return }
                        self.authorizationTimerActive = false
                        self.authorizationCompletedAt = ProcessInfo.processInfo.systemUptime
                        self.authorizationStatus = authorization
                        self.notificationCenterSetting = center
                        self.alertSetting = alert
                        guard ok, provisional, self.errorCategory == "none" else {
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
        self.write("schedule-started")
        let identifier = self.notificationIdentifier
        DispatchQueue.main.asyncAfter(deadline: .now() + 10) {
            guard !self.finished else { return }
            self.finished = true
            UNUserNotificationCenter.current().removePendingNotificationRequests(withIdentifiers: [identifier])
            self.write("schedule-timeout")
        }
        self.attemptSchedule()
    }

    private func attemptSchedule() {
        guard !self.finished, let started = self.schedulingStartedAt else { return }
        guard ProcessInfo.processInfo.systemUptime - started < 10 else {
            self.finished = true
            self.write("schedule-timeout")
            return
        }
        self.schedulingAttemptCount += 1
        let identifier = self.notificationIdentifier
        let content = UNMutableNotificationContent()
        content.title = "OpenClaw simulator fidelity"
        content.body = "Synthetic notification delivery probe"
        content.interruptionLevel = .passive
        let request = UNNotificationRequest(
            identifier: identifier,
            content: content,
            trigger: UNTimeIntervalNotificationTrigger(timeInterval: 3600, repeats: false))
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
                    UNUserNotificationCenter.current().removePendingNotificationRequests(withIdentifiers: [identifier])
                    return
                }
                self.schedulingCallbackReceived = true
                self.schedulingErrorCategory = category
                self.schedulingErrorCode = code
                guard category == "none" else {
                    if category == "user-notifications", code == 2003 {
                        if self.firstSchedulingErrorCode == nil { self.firstSchedulingErrorCode = code }
                        self.write("schedule-refused")
                        DispatchQueue.main.asyncAfter(deadline: .now() + .milliseconds(250)) { [weak self] in
                            self?.attemptSchedule()
                        }
                    } else {
                        self.finished = true
                        self.write("schedule-failed")
                    }
                    return
                }
                UNUserNotificationCenter.current().getPendingNotificationRequests { @Sendable [weak self] requests in
                    let observed = requests.contains { $0.identifier == identifier }
                    UNUserNotificationCenter.current().removePendingNotificationRequests(withIdentifiers: [identifier])
                    UNUserNotificationCenter.current()
                        .getPendingNotificationRequests { @Sendable [weak self] remaining in
                            let removed = !remaining.contains { $0.identifier == identifier }
                            DispatchQueue.main.async {
                                guard let self, !self.finished else { return }
                                self.pendingObserved = observed
                                self.pendingRemoved = removed
                                self.finished = true
                                self.write(observed && removed
                                    ? (self.firstSchedulingErrorCode == nil ? "passed" : "passed-after-refusal")
                                    : "schedule-missing")
                            }
                        }
                }
            }
        }
    }

    private func write(_ state: String) {
        var result: [String: Any] = [
            "schema": 1,
            "state": state,
            "applicationState": UIApplication.shared.applicationState.rawValue,
            "initialSettingsReceived": self.initialSettingsReceived,
            "initialSettingsArrived": self.initialSettingsArrival.snapshot(),
            "callbackReceived": self.callbackReceived,
            "callbackArrived": self.callbackArrival.snapshot(),
            "errorCategory": self.errorCategory,
            "includeAlert": self.includeAlert,
            "schedulingCallbackReceived": self.schedulingCallbackReceived,
            "schedulingAttemptCount": self.schedulingAttemptCount,
            "schedulingErrorCategory": self.schedulingErrorCategory,
            "pendingObserved": self.pendingObserved,
            "pendingRemoved": self.pendingRemoved,
            "elapsedMs": Int((ProcessInfo.processInfo.systemUptime - self.startedAt) * 1000),
        ]
        if let status = initialAuthorizationStatus {
            result["initialAuthorizationStatus"] = status
        }
        if let start = authorizationStartedAt {
            result["initialReadinessMs"] = Int((start - self.startedAt) * 1000)
            result["authorizationElapsedMs"] =
                Int(((self.authorizationCompletedAt ?? ProcessInfo.processInfo.systemUptime) - start) * 1000)
        }
        if let start = schedulingStartedAt {
            result["schedulingElapsedMs"] = Int((ProcessInfo.processInfo.systemUptime - start) * 1000)
        }
        if let code = firstSchedulingErrorCode { result["firstSchedulingErrorCode"] = code }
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
