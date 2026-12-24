import CoreLocation
import EventKit
import OpenClawKit
import XCTest
@testable import OpenClaw

@MainActor
final class IOSDeviceSettingsPermissionProbeTests: XCTestCase {
    func testSnapshotsUseRefreshedEventKitStatuses() {
        let producer = IOSDeviceSettingsSnapshotProducer(
            appModel: NodeAppModel(audioAdmissionInitiallyAllowed: false), appearanceModel: AppAppearanceModel())
        let initial = producer.snapshot()
        XCTAssertEqual(initial.permissions.entries.first { $0.id == .calendars }?.status, .unavailable)
        XCTAssertEqual(initial.permissions.entries.first { $0.id == .reminders }?.status, .unavailable)

        let first = producer.snapshot(eventKitStatus: .init(calendars: .writeOnly, reminders: .fullAccess))
        XCTAssertEqual(first.permissions.entries.first { $0.id == .calendars }?.status, .limited)
        XCTAssertEqual(first.permissions.entries.first { $0.id == .reminders }?.status, .granted)

        let refreshed = producer.snapshot(eventKitStatus: .init(calendars: .denied, reminders: .notDetermined))
        XCTAssertEqual(refreshed.permissions.entries.first { $0.id == .calendars }?.status, .denied)
        XCTAssertEqual(refreshed.permissions.entries.first { $0.id == .reminders }?.status, .notDetermined)
    }

    func testLocationRequestRevalidatesAfterServicesProbe() async {
        let service = LocationService()
        service.locationManager.delegate = nil
        var checks = 0
        let status = await service.ensureAuthorization(mode: .always) {
            checks += 1
            return checks == 1
        }
        XCTAssertEqual(checks, 2)
        XCTAssertEqual(status, .notDetermined)
    }

    func testCancelledLocationRequestDoesNotApplyProbeResult() async {
        let service = LocationService()
        service.locationManager.delegate = nil
        let task = Task { @MainActor in
            await service.ensureAuthorization(mode: .always) {
                withUnsafeCurrentTask { $0?.cancel() }
                return true
            }
        }
        let status = await task.value
        XCTAssertEqual(status, .notDetermined)
        XCTAssertTrue(task.isCancelled)
    }
}
