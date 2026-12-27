import CoreLocation
import Foundation

@MainActor
public protocol ConcurrentLocationServiceCommon: AnyObject, CLLocationManagerDelegate, Sendable {
    var locationManager: CLLocationManager { get }
    var locationRequestContinuations: [UUID: CheckedContinuation<CLLocation, Error>] { get set }
}

extension ConcurrentLocationServiceCommon {
    public func configureLocationManager() {
        self.locationManager.delegate = self
        self.locationManager.desiredAccuracy = kCLLocationAccuracyBest
    }

    public func authorizationStatus() -> CLAuthorizationStatus {
        self.locationManager.authorizationStatus
    }

    public func accuracyAuthorization() -> CLAccuracyAuthorization {
        self.locationManager.accuracyAuthorization
    }

    public func completeLocationRequests(with result: Result<CLLocation, Error>) {
        let continuations = self.locationRequestContinuations.values
        self.locationRequestContinuations.removeAll()
        for continuation in continuations {
            continuation.resume(with: result)
        }
    }

    public func requestLocationOnce() async throws -> CLLocation {
        let requestID = UUID()
        return try await withTaskCancellationHandler {
            try Task.checkCancellation()
            let manager = self.locationManager
            return try await withCheckedThrowingContinuation { continuation in
                guard !Task.isCancelled else {
                    continuation.resume(throwing: CancellationError())
                    return
                }
                self.locationRequestContinuations[requestID] = continuation
                manager.requestLocation()
            }
        } onCancel: {
            Task { @MainActor [weak self] in
                guard let self,
                      let continuation = self.locationRequestContinuations.removeValue(forKey: requestID)
                else {
                    return
                }
                if self.locationRequestContinuations.isEmpty {
                    self.locationManager.stopUpdatingLocation()
                }
                continuation.resume(throwing: CancellationError())
            }
        }
    }
}
