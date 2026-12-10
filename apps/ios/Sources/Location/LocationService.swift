import CoreLocation
import Foundation
import OpenClawKit
import UIKit

@MainActor
final class LocationService: NSObject, CLLocationManagerDelegate, ConcurrentLocationServiceCommon, LocationServicing {
    enum Error: Swift.Error {
        case timeout
        case unavailable
    }

    private let manager = CLLocationManager()
    private let applicationNotifications: NotificationCenter
    private let applicationIsActive: @MainActor () -> Bool
    private let authorizationSleep: @MainActor (Duration) async throws -> Void
    private struct AuthorizationWait {
        let requiresDeterminedStatus: Bool
        let continuation: CheckedContinuation<CLAuthorizationStatus, Never>
        var fallback: Task<Void, Never>?
    }

    private var authorizationWaits: [UUID: AuthorizationWait] = [:]
    var locationRequestContinuations: [UUID: CheckedContinuation<CLLocation, Swift.Error>] = [:]
    private var cachedAuthorizationSnapshot = LocationAuthorizationSnapshot.undetermined
    private var authorizationChangeHandler: (@MainActor @Sendable (LocationAuthorizationSnapshot) -> Void)?
    private var significantLocationCallback: (@Sendable (CLLocation) -> Void)?

    var locationManager: CLLocationManager {
        self.manager
    }

    override convenience init() {
        self.init(applicationIsActive: { UIApplication.shared.applicationState == .active })
    }

    init(
        applicationNotifications: NotificationCenter = .default,
        applicationIsActive: @escaping @MainActor () -> Bool,
        authorizationSleep: @escaping @MainActor (Duration) async throws -> Void = { try await Task.sleep(for: $0) })
    {
        self.applicationNotifications = applicationNotifications
        self.applicationIsActive = applicationIsActive
        self.authorizationSleep = authorizationSleep
        super.init()
        self.configureLocationManager()
    }

    static func servicesEnabled() async -> Bool {
        await Task.detached(priority: .utility) {
            CLLocationManager.locationServicesEnabled()
        }.value
    }

    func authorizationStatus() -> CLAuthorizationStatus {
        self.cachedAuthorizationSnapshot.authorizationStatus
    }

    func accuracyAuthorization() -> CLAccuracyAuthorization {
        self.cachedAuthorizationSnapshot.accuracyAuthorization
    }

    func authorizationSnapshot() -> LocationAuthorizationSnapshot {
        self.cachedAuthorizationSnapshot
    }

    func ensureAuthorization(
        mode: OpenClawLocationMode,
        isCurrent: @MainActor () -> Bool) async -> CLAuthorizationStatus
    {
        guard !Task.isCancelled, isCurrent() else { return self.authorizationStatus() }
        let servicesEnabled = await Self.servicesEnabled()
        guard !Task.isCancelled, isCurrent() else { return self.authorizationStatus() }
        guard servicesEnabled else { return .denied }

        let status = self.authorizationStatus()
        if status == .notDetermined {
            let updated = await self.requestAuthorization(requiresDeterminedStatus: true, isCurrent: isCurrent) {
                self.manager.requestWhenInUseAuthorization()
            }
            if mode != .always { return updated }
        }

        if mode == .always {
            let current = self.authorizationStatus()
            if current == .authorizedWhenInUse {
                return await self.requestAuthorization(requiresDeterminedStatus: false, isCurrent: isCurrent) {
                    self.manager.requestAlwaysAuthorization()
                }
            }
            return current
        }

        return self.authorizationStatus()
    }

    func currentLocation(
        params: OpenClawLocationGetParams,
        desiredAccuracy: OpenClawLocationAccuracy,
        maxAgeMs: Int?,
        timeoutMs: Int?) async throws -> CLLocation
    {
        _ = params
        return try await LocationCurrentRequest.resolve(
            manager: self.manager,
            desiredAccuracy: desiredAccuracy,
            maxAgeMs: maxAgeMs,
            timeoutMs: timeoutMs,
            request: { try await self.requestLocationOnce() },
            withTimeout: { timeoutMs, operation in
                try await AsyncTimeout.withTimeoutMs(
                    timeoutMs: timeoutMs,
                    onTimeout: { Error.timeout },
                    operation: operation)
            })
    }

    func requestAuthorization(
        requiresDeterminedStatus: Bool,
        isCurrent: @MainActor () -> Bool,
        request: () -> Void) async -> CLAuthorizationStatus
    {
        let waitID = UUID()
        return await withTaskCancellationHandler {
            await withCheckedContinuation { continuation in
                guard !Task.isCancelled, isCurrent() else {
                    continuation.resume(returning: self.authorizationStatus())
                    return
                }
                if self.authorizationWaits.isEmpty {
                    self.observeAuthorizationActivity()
                }
                self.authorizationWaits[waitID] = AuthorizationWait(
                    requiresDeterminedStatus: requiresDeterminedStatus,
                    continuation: continuation)
                if self.applicationIsActive() {
                    self.armAuthorizationFallback(waitID: waitID, delay: .milliseconds(1500))
                }
                request()
            }
        } onCancel: {
            Task { @MainActor in
                self.finishAuthorizationWait(waitID: waitID, status: self.authorizationStatus())
            }
        }
    }

    private func observeAuthorizationActivity() {
        self.applicationNotifications.addObserver(
            self,
            selector: #selector(self.authorizationApplicationWillResignActive(_:)),
            name: UIApplication.willResignActiveNotification,
            object: nil)
        self.applicationNotifications.addObserver(
            self,
            selector: #selector(self.authorizationApplicationDidBecomeActive(_:)),
            name: UIApplication.didBecomeActiveNotification,
            object: nil)
    }

    @objc private func authorizationApplicationWillResignActive(_: Notification) {
        for waitID in Array(self.authorizationWaits.keys) {
            self.authorizationWaits[waitID]?.fallback?.cancel()
            self.authorizationWaits[waitID]?.fallback = nil
        }
    }

    @objc private func authorizationApplicationDidBecomeActive(_: Notification) {
        let status = self.authorizationStatus()
        for (waitID, wait) in self.authorizationWaits {
            let delay: Duration = Self.shouldCompleteAuthorizationWait(
                status: status, requiresDeterminedStatus: wait.requiresDeterminedStatus)
                ? .milliseconds(100) : .milliseconds(1500)
            self.armAuthorizationFallback(waitID: waitID, delay: delay)
        }
    }

    private func armAuthorizationFallback(waitID: UUID, delay: Duration) {
        guard let wait = self.authorizationWaits[waitID], wait.fallback == nil else { return }
        let sleep = self.authorizationSleep
        let fallback = Task { @MainActor [weak self] in
            guard !Task.isCancelled else { return }
            do {
                try await sleep(delay)
            } catch {
                return
            }
            guard let self, !Task.isCancelled else { return }
            self.authorizationWaits[waitID]?.fallback = nil
            guard self.applicationIsActive() else { return }
            self.finishAuthorizationWait(waitID: waitID, status: self.authorizationStatus())
        }
        self.authorizationWaits[waitID]?.fallback = fallback
    }

    nonisolated static func shouldCompleteAuthorizationWait(
        status: CLAuthorizationStatus,
        requiresDeterminedStatus: Bool,
        allowUndeterminedFallback: Bool = false) -> Bool
    {
        allowUndeterminedFallback || !requiresDeterminedStatus || status != .notDetermined
    }

    private func finishAuthorizationWait(waitID: UUID, status: CLAuthorizationStatus) {
        guard let wait = self.authorizationWaits.removeValue(forKey: waitID) else { return }
        wait.fallback?.cancel()
        if self.authorizationWaits.isEmpty {
            self.applicationNotifications.removeObserver(
                self, name: UIApplication.willResignActiveNotification, object: nil)
            self.applicationNotifications.removeObserver(
                self, name: UIApplication.didBecomeActiveNotification, object: nil)
        }
        wait.continuation.resume(returning: status)
    }

    func startMonitoringSignificantLocationChanges(onUpdate: @escaping @Sendable (CLLocation) -> Void) {
        let wasMonitoring = self.significantLocationCallback != nil
        self.significantLocationCallback = onUpdate
        guard !wasMonitoring else { return }
        self.manager.startMonitoringSignificantLocationChanges()
    }

    func setBackgroundLocationUpdatesEnabled(_ enabled: Bool) {
        self.manager.allowsBackgroundLocationUpdates = enabled
    }

    func setAuthorizationChangeHandler(
        _ handler: @escaping @MainActor @Sendable (LocationAuthorizationSnapshot) -> Void)
    {
        self.authorizationChangeHandler = handler
    }

    func stopMonitoringSignificantLocationChanges() {
        self.significantLocationCallback = nil
        self.manager.stopMonitoringSignificantLocationChanges()
    }

    nonisolated func locationManagerDidChangeAuthorization(_ manager: CLLocationManager) {
        let snapshot = LocationAuthorizationSnapshot(
            authorizationStatus: manager.authorizationStatus,
            accuracyAuthorization: manager.accuracyAuthorization)
        Task { @MainActor in
            self.applyAuthorizationSnapshot(snapshot)
        }
    }

    func applyAuthorizationSnapshot(_ snapshot: LocationAuthorizationSnapshot) {
        self.cachedAuthorizationSnapshot = snapshot
        self.authorizationChangeHandler?(snapshot)
        for (waitID, wait) in self.authorizationWaits {
            guard Self.shouldCompleteAuthorizationWait(
                status: snapshot.authorizationStatus, requiresDeterminedStatus: wait.requiresDeterminedStatus)
            else { continue }
            self.finishAuthorizationWait(waitID: waitID, status: snapshot.authorizationStatus)
        }
    }

    nonisolated func locationManager(_ manager: CLLocationManager, didUpdateLocations locations: [CLLocation]) {
        Task { @MainActor in
            if let latest = locations.last {
                self.completeLocationRequests(with: .success(latest))
            } else {
                self.completeLocationRequests(with: .failure(Error.unavailable))
            }
            if let callback = self.significantLocationCallback, let latest = locations.last {
                callback(latest)
            }
        }
    }

    nonisolated func locationManager(_ manager: CLLocationManager, didFailWithError error: Swift.Error) {
        Task { @MainActor in
            self.completeLocationRequests(with: .failure(error))
        }
    }
}
