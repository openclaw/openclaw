import Foundation
import UIKit
@preconcurrency import UserNotifications

private final class AuthorizationCallbackArrival: @unchecked Sendable {
    private let lock = NSLock()
    private var arrived = false
    private var firstElapsedMs: Int?

    func mark(elapsedMs: Int? = nil) {
        self.lock.withLock {
            if !self.arrived { self.firstElapsedMs = elapsedMs }
            self.arrived = true
        }
    }

    func elapsedMs() -> Int? {
        self.lock.withLock { self.firstElapsedMs }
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
    private var callbackReceived = false
    private let callbackArrival = AuthorizationCallbackArrival()
    private var granted: Bool?
    private var errorCategory = "none"
    private var errorCode: Int?
    private var authorizationStatus: Int?
    private var notificationCenterSetting: Int?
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
        self.writeObservation()
        DispatchQueue.main.asyncAfter(deadline: .now() + 10) {
            guard !self.finished, self.initialTimerActive else { return }
            self.initialTimerActive = false
            self.finished = true
            self.write("initial-settings-timeout")
        }
        let arrival = self.initialSettingsArrival
        let requestStartedAt = ProcessInfo.processInfo.systemUptime
        UNUserNotificationCenter.current().getNotificationSettings { @Sendable [weak self, arrival] settings in
            arrival.mark(elapsedMs: Int((ProcessInfo.processInfo.systemUptime - requestStartedAt) * 1000))
            let status = settings.authorizationStatus.rawValue
            let fresh = settings.authorizationStatus == .notDetermined
            DispatchQueue.main.async {
                self?.writeObservation()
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
        self.write("request-started")
        DispatchQueue.main.asyncAfter(deadline: .now() + 10) {
            guard !self.finished else { return }
            self.finished = true
            self.write(self.callbackReceived ? "final-settings-timeout" : "authorization-timeout")
        }
        let center = UNUserNotificationCenter.current()
        let arrival = self.callbackArrival
        center.requestAuthorization(options: [.provisional]) { @Sendable [weak self, arrival] ok, error in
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
                    let provisional = settings.authorizationStatus == .provisional
                    DispatchQueue.main.async {
                        guard let self, !self.finished else { return }
                        self.finished = true
                        self.authorizationStatus = authorization
                        self.notificationCenterSetting = center
                        self.write(ok && provisional ? "passed" : "failed")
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
            "elapsedMs": Int((ProcessInfo.processInfo.systemUptime - self.startedAt) * 1000),
        ]
        if let status = self.initialAuthorizationStatus { result["initialAuthorizationStatus"] = status }
        if let start = self.authorizationStartedAt {
            result["authorizationElapsedMs"] = Int((ProcessInfo.processInfo.systemUptime - start) * 1000)
        }
        if let granted = self.granted { result["granted"] = granted }
        if let code = self.errorCode { result["errorCode"] = code }
        if let status = self.authorizationStatus { result["authorizationStatus"] = status }
        if let setting = self.notificationCenterSetting { result["notificationCenterSetting"] = setting }
        self.save(result, name: "notification-control.json")
    }

    private func writeObservation() {
        var result: [String: Any] = [
            "schema": 1,
            "initialSettingsArrived": self.initialSettingsArrival.snapshot(),
            "observationElapsedMs": Int((ProcessInfo.processInfo.systemUptime - self.startedAt) * 1000),
        ]
        if let elapsed = self.initialSettingsArrival.elapsedMs() {
            result["initialSettingsArrivalMs"] = elapsed
        }
        self.save(result, name: "notification-observation.json")
    }

    private func save(_ result: [String: Any], name: String) {
        do {
            let directory = FileManager.default.urls(for: .documentDirectory, in: .userDomainMask)[0]
            try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
            let data = try JSONSerialization.data(withJSONObject: result, options: [.sortedKeys])
            try data.write(to: directory.appendingPathComponent(name), options: .atomic)
        } catch {
            print("NOTIFICATION_CONTROL_WRITE_FAILED")
        }
    }
}
