import Foundation
import XCTest

#if targetEnvironment(simulator)
@MainActor
final class SimulatorCapabilityFidelityUITests: XCTestCase {
    func testNetworkPathAndLoopback() throws {
        try self.probe("network")
    }

    func testNotificationCenterDeliveryAndRemoval() throws {
        try self.probe("notifications")
    }

    private func probe(_ mode: String) throws {
        let environment = ProcessInfo.processInfo.environment
        try XCTSkipUnless(environment["OPENCLAW_SIMULATOR_FIDELITY"] == "1")
        continueAfterFailure = false
        let app = XCUIApplication()
        app.launchArguments = [
            "--openclaw-initial-tab", "chat",
            "--openclaw-initial-destination", "chat",
            "--openclaw-sidebar-visibility", "hidden",
            "--openclaw-ui-test-readiness", "--openclaw-screenshot-mode",
            "--openclaw-simulator-capability", mode,
        ]
        app.launchEnvironment = ["OPENCLAW_SIMULATOR_FIDELITY": "1"]
        if mode == "network" {
            app.launchEnvironment["OPENCLAW_FIDELITY_LOOPBACK_URL"] = try XCTUnwrap(
                environment["OPENCLAW_FIDELITY_LOOPBACK_URL"])
        }
        app.launch()
        defer { app.terminate() }
        XCTAssertTrue(app.wait(for: .runningForeground, timeout: 30))
        let readiness = app.descendants(matching: .any)["RootTabs.Ready"]
        XCTAssertTrue(readiness.waitForExistence(timeout: 30))
        expectation(for: NSPredicate(format: "value == %@", "ready:chat"), evaluatedWith: readiness)
        waitForExpectations(timeout: 30)
        let result = app.descendants(matching: .any)["OpenClaw.CapabilityProbe"]
        XCTAssertTrue(result.waitForExistence(timeout: 10))
        expectation(
            for: NSPredicate(format: "value == %@ OR value BEGINSWITH %@", "passed", "failed:"),
            evaluatedWith: result)
        waitForExpectations(timeout: mode == "notifications" ? 160 : 90)
        let value = result.value as? String ?? "unexpected"
        let knownResults: Set = [
            "passed", "failed:loopback-input", "failed:network-path", "failed:loopback-response",
            "failed:initial-settings", "failed:initial-state-unexpected",
            "failed:authorization", "failed:authorization-denied", "failed:authorization-status",
            "failed:schedule-control", "failed:schedule-delivery", "failed:delivery",
            "failed:schedule-control-timeout", "failed:schedule-control-rejected",
            "failed:schedule-delivered-control-timeout", "failed:schedule-delivered-control-rejected",
            "failed:schedule-delivery-timeout", "failed:schedule-delivery-rejected",
            "failed:targeted-removal", "failed:cleanup", "failed:cancelled", "failed:probe",
        ]
        let reported = knownResults.contains(value) ? value : "unexpected"
        print("OPENCLAW_CAPABILITY_RESULT \(mode) \(reported)")
        XCTAssertEqual(value, "passed")
    }
}
#endif
