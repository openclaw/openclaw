import XCTest

@MainActor
final class NotificationPermissionUITests: XCTestCase {
    func testExplicitPermissionAllowsPendingNotification() {
        self.continueAfterFailure = false
        let app = XCUIApplication()
        app.launchArguments = ["--include-alert", "-AppleLanguages", "(en)", "-AppleLocale", "en_US"]
        app.launch()
        defer { app.terminate() }
        let request = app.buttons["NotificationControl.Request"]
        XCTAssertTrue(request.waitForExistence(timeout: 75))
        XCTAssertTrue(request.wait(for: \.isEnabled, toEqual: true, timeout: 75))
        XCTAssertTrue(request.isHittable)
        request.tap()

        let springboard = XCUIApplication(bundleIdentifier: "com.apple.springboard")
        let prompt = springboard.alerts.containing(NSPredicate(
            format: "label CONTAINS[c] %@ AND label CONTAINS[c] %@",
            "Notification Authorization Control",
            "notifications")).firstMatch
        XCTAssertTrue(prompt.waitForExistence(timeout: 15), "Expected this app's notification permission dialog")
        let allow = prompt.buttons["Allow"]
        XCTAssertTrue(allow.wait(for: \.isHittable, toEqual: true, timeout: 10))
        allow.tap()

        let result = app.staticTexts["NotificationControl.Result"]
        XCTAssertTrue(result.waitForExistence(timeout: 10))
        let terminal = NSPredicate(
            format: "value == %@ OR value CONTAINS %@ OR value CONTAINS %@",
            "passed",
            "failed",
            "timeout")
        expectation(for: terminal, evaluatedWith: result)
        waitForExpectations(timeout: 30)
        XCTAssertEqual(result.value as? String, "passed")
    }
}
