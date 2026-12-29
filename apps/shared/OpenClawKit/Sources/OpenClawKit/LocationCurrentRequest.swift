import CoreLocation
import Foundation

public enum LocationCurrentRequest {
    public typealias TimeoutRunner = @Sendable (
        _ timeoutMs: Int,
        _ operation: @escaping @Sendable () async throws -> CLLocation) async throws -> CLLocation

    @MainActor
    public static func resolve(
        manager: CLLocationManager,
        desiredAccuracy: OpenClawLocationAccuracy,
        maxAgeMs: Int?,
        timeoutMs: Int?,
        request: @escaping @Sendable () async throws -> CLLocation,
        withTimeout: TimeoutRunner) async throws -> CLLocation
    {
        try await self.resolve(
            manager: manager,
            desiredAccuracy: desiredAccuracy,
            maxAgeMs: maxAgeMs,
            timeoutMs: timeoutMs,
            defaults: .standard,
            request: request,
            withTimeout: withTimeout)
    }

    @MainActor
    static func resolve(
        manager: CLLocationManager,
        desiredAccuracy: OpenClawLocationAccuracy,
        maxAgeMs: Int?,
        timeoutMs: Int?,
        defaults: UserDefaults,
        request: @escaping @Sendable () async throws -> CLLocation,
        withTimeout: TimeoutRunner) async throws -> CLLocation
    {
        let now = Date()
        if let maxAgeMs,
           let cached = manager.location,
           cached.timestamp <= now,
           now.timeIntervalSince(cached.timestamp) * 1000 <= Double(maxAgeMs)
        {
            return cached
        }

        manager.desiredAccuracy = self.accuracyValue(desiredAccuracy)
        let timeout = max(
            0,
            timeoutMs ?? NativeTimeouts.milliseconds("location.current", default: 10000, defaults: defaults))
        return try await withTimeout(timeout, request)
    }

    public static func accuracyValue(_ accuracy: OpenClawLocationAccuracy) -> CLLocationAccuracy {
        switch accuracy {
        case .coarse:
            kCLLocationAccuracyKilometer
        case .balanced:
            kCLLocationAccuracyHundredMeters
        case .precise:
            kCLLocationAccuracyBest
        }
    }
}
