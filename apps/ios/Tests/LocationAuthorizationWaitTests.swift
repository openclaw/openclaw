import CoreLocation
import Foundation
import Testing
import UIKit
import XCTest
@testable import OpenClaw

@MainActor
struct LocationAuthorizationWaitTests {
    @Test
    func `activity cancels and rearms one authorization deadline`() async throws {
        let center = NotificationCenter()
        let activity = AuthorizationTestActivity(active: true)
        var scheduled: [Duration] = []
        var releases: [AsyncStream<Void>.Continuation] = []
        let firstDeadline = XCTestExpectation(description: "initial authorization deadline")
        let cancelled = XCTestExpectation(description: "deadline cancelled on inactivity")
        let resumedDeadline = XCTestExpectation(description: "one deadline after activation")
        resumedDeadline.assertForOverFulfill = true
        let service = LocationService(
            applicationNotifications: center,
            applicationIsActive: { activity.active },
            authorizationSleep: { duration in
                let gate = AsyncStream<Void>.makeStream()
                releases.append(gate.continuation)
                scheduled.append(duration)
                if scheduled.count == 1 {
                    firstDeadline.fulfill()
                } else {
                    resumedDeadline.fulfill()
                }
                var iterator = gate.stream.makeAsyncIterator()
                _ = await iterator.next()
                if Task.isCancelled { cancelled.fulfill() }
                try Task.checkCancellation()
            })
        service.locationManager.delegate = nil
        let request = Task { @MainActor in
            await service.requestAuthorization(requiresDeterminedStatus: true, isCurrent: { true }, request: {})
        }
        defer {
            request.cancel()
            releases.forEach { $0.finish() }
        }
        let initial = await XCTWaiter.fulfillment(of: [firstDeadline], timeout: 5)
        try #require(initial == .completed)
        activity.active = false
        center.post(name: UIApplication.willResignActiveNotification, object: nil)
        let inactive = await XCTWaiter.fulfillment(of: [cancelled], timeout: 5)
        try #require(inactive == .completed)
        #expect(scheduled == [.milliseconds(1500)])

        activity.active = true
        center.post(name: UIApplication.didBecomeActiveNotification, object: nil)
        center.post(name: UIApplication.didBecomeActiveNotification, object: nil)
        let resumed = await XCTWaiter.fulfillment(of: [resumedDeadline], timeout: 5)
        try #require(resumed == .completed)
        #expect(scheduled == [.milliseconds(1500), .milliseconds(1500)])
        releases.last?.yield(())
        #expect(await request.value == .notDetermined)
    }

    @Test
    func `active fallback completes when the delegate has no change`() async {
        var scheduled: [Duration] = []
        let service = LocationService(applicationIsActive: { true }, authorizationSleep: { scheduled.append($0) })
        service.locationManager.delegate = nil
        service.applyAuthorizationSnapshot(.init(
            authorizationStatus: .authorizedWhenInUse, accuracyAuthorization: .fullAccuracy))
        var prompts = 0
        let status = await service.requestAuthorization(requiresDeterminedStatus: false, isCurrent: { true }, request: {
            prompts += 1
        })
        #expect(scheduled == [.milliseconds(1500)])
        #expect(status == .authorizedWhenInUse)
        #expect(prompts == 1)
    }

    @Test
    func `delegate completes replacement after cancelled authorization wait`() async throws {
        let center = NotificationCenter()
        let activity = AuthorizationTestActivity(active: false)
        var scheduled: [Duration] = []
        let service = LocationService(
            applicationNotifications: center,
            applicationIsActive: { activity.active },
            authorizationSleep: { scheduled.append($0) })
        service.locationManager.delegate = nil
        let oldStarted = XCTestExpectation(description: "old authorization request")
        let old = Task { @MainActor in
            await service.requestAuthorization(requiresDeterminedStatus: true, isCurrent: { true }, request: {
                oldStarted.fulfill()
            })
        }
        defer { old.cancel() }
        let started = await XCTWaiter.fulfillment(of: [oldStarted], timeout: 5)
        try #require(started == .completed)
        old.cancel()
        #expect(await old.value == .notDetermined)

        let replacementStarted = XCTestExpectation(description: "replacement authorization request")
        let replacement = Task { @MainActor in
            await service.requestAuthorization(requiresDeterminedStatus: true, isCurrent: { true }, request: {
                replacementStarted.fulfill()
            })
        }
        defer { replacement.cancel() }
        let ready = await XCTWaiter.fulfillment(of: [replacementStarted], timeout: 5)
        try #require(ready == .completed)
        service.applyAuthorizationSnapshot(.undetermined)
        service.applyAuthorizationSnapshot(.init(
            authorizationStatus: .authorizedWhenInUse, accuracyAuthorization: .fullAccuracy))
        #expect(await replacement.value == .authorizedWhenInUse)
        activity.active = true
        center.post(name: UIApplication.didBecomeActiveNotification, object: nil)
        #expect(scheduled.isEmpty)
    }
}

@MainActor
private final class AuthorizationTestActivity {
    var active: Bool

    init(active: Bool) {
        self.active = active
    }
}
