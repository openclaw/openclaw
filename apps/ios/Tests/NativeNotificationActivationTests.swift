import Foundation
import ObjectiveC
import Synchronization
import UIKit
import UserNotifications
import XCTest
@testable import OpenClaw

private struct NotificationActivationProbe {
    var authorization: UNAuthorizationStatus = .authorized
    var reads = 0
    var registrations = 0
}

@MainActor
final class NativeNotificationActivationTests: XCTestCase {
    func testActivationDoesNotRepeatTheCallersAuthorizationRead() async throws {
        let probe = Mutex(NotificationActivationProbe())
        let authorization = try XCTUnwrap(class_getInstanceMethod(
            UNNotificationSettings.self, NSSelectorFromString("authorizationStatus")))
        let authorizationBlock: @convention(block) (AnyObject) -> Int = { _ in
            probe.withLock { state in
                state.reads += 1
                return state.authorization.rawValue
            }
        }
        let authorizationReplacement = imp_implementationWithBlock(authorizationBlock)
        let originalAuthorization = method_setImplementation(authorization, authorizationReplacement)
        let registration = try XCTUnwrap(class_getInstanceMethod(
            UIApplication.self, NSSelectorFromString("registerForRemoteNotifications")))
        let registrationBlock: @convention(block) (AnyObject) -> Void = { _ in
            probe.withLock { $0.registrations += 1 }
        }
        let registrationReplacement = imp_implementationWithBlock(registrationBlock)
        let originalRegistration = method_setImplementation(registration, registrationReplacement)
        let defaults = UserDefaults.standard
        let previousServing = defaults.object(forKey: NotificationServingPreference.storageKey)
        let previousConsent = defaults.object(forKey: PushEnrollmentConsent.disclosureAcceptedKey)
        defer {
            defaults.set(previousServing, forKey: NotificationServingPreference.storageKey)
            defaults.set(previousConsent, forKey: PushEnrollmentConsent.disclosureAcceptedKey)
            method_setImplementation(authorization, originalAuthorization)
            method_setImplementation(registration, originalRegistration)
            imp_removeBlock(authorizationReplacement)
            imp_removeBlock(registrationReplacement)
        }
        defaults.set(false, forKey: NotificationServingPreference.storageKey)
        PushEnrollmentConsent.markDisclosureAccepted()
        let status = await UNUserNotificationCenter.current().notificationSettings().authorizationStatus
        XCTAssertEqual(status, .authorized)
        let result = await IOSDeviceSettingsActions.activateNativeNotifications(
            authorization: status,
            confirmDisclosure: { true },
            isCurrent: { true })
        XCTAssertEqual(result, .authorized)
        XCTAssertTrue(NotificationServingPreference.isEnabled())
        let measured = probe.withLock { $0 }
        XCTAssertEqual(measured.registrations, 1)
        XCTAssertEqual(measured.reads, 2)

        defaults.set(false, forKey: NotificationServingPreference.storageKey)
        probe.withLock { $0 = NotificationActivationProbe() }
        let denied = await IOSDeviceSettingsActions.activateNativeNotifications(
            authorization: .denied,
            confirmDisclosure: {
                XCTFail("Denied notification authorization must not request enrollment consent")
                return true
            },
            isCurrent: { true })
        XCTAssertEqual(denied, .denied)
        XCTAssertFalse(NotificationServingPreference.isEnabled())
        XCTAssertEqual(probe.withLock { $0.reads }, 0)
        XCTAssertEqual(probe.withLock { $0.registrations }, 0)

        probe.withLock { $0.authorization = .denied }
        let revoked = await IOSDeviceSettingsActions.activateNativeNotifications(
            authorization: .authorized,
            confirmDisclosure: { true },
            isCurrent: { true })
        XCTAssertEqual(revoked, .denied)
        XCTAssertTrue(NotificationServingPreference.isEnabled())
        XCTAssertEqual(probe.withLock { $0.reads }, 1)
        XCTAssertEqual(probe.withLock { $0.registrations }, 0)

        defaults.set(false, forKey: NotificationServingPreference.storageKey)
        probe.withLock { $0 = NotificationActivationProbe() }
        let retired = await IOSDeviceSettingsActions.activateNativeNotifications(
            authorization: .authorized,
            confirmDisclosure: { true },
            isCurrent: { false })
        XCTAssertNil(retired)
        XCTAssertFalse(NotificationServingPreference.isEnabled())
        XCTAssertEqual(probe.withLock { $0.reads }, 0)
        XCTAssertEqual(probe.withLock { $0.registrations }, 0)
    }
}
