import XCTest

@MainActor
func submitGatewaySetupLink(
    in app: XCUIApplication,
    dismissSystemPrompt: (() -> Void)? = nil,
    enterCode: (XCUIElement) -> Void)
{
    applyGatewaySetupLink(in: app, dismissSystemPrompt: dismissSystemPrompt, enterCode: enterCode)
    let connect = app.buttons["Onboarding.SetupLink.Connect"]
    XCTAssertTrue(connect.waitForExistence(timeout: 5))
    connect.tap()
}

@MainActor
private func applyGatewaySetupLink(
    in app: XCUIApplication,
    dismissSystemPrompt: (() -> Void)? = nil,
    enterCode: (XCUIElement) -> Void)
{
    dismissSystemPrompt?()
    let introContinue = app.buttons["Continue"].firstMatch
    XCTAssertTrue(introContinue.wait(for: \.isHittable, toEqual: true, timeout: 15))
    introContinue.tap()
    dismissSystemPrompt?()
    if dismissSystemPrompt != nil, !introContinue.waitForNonExistence(timeout: 3) {
        introContinue.tap()
    }
    XCTAssertTrue(introContinue.waitForNonExistence(timeout: 8), "Continue must advance past the intro")

    // Local Network permission can interrupt the next app interaction on a fresh simulator.
    let springboard = XCUIApplication(bundleIdentifier: "com.apple.springboard")
    let alert = springboard.alerts.firstMatch
    let localNetwork = alert.staticTexts.matching(
        NSPredicate(format: "label CONTAINS[c] %@", "local network")).firstMatch
    if localNetwork.waitForExistence(timeout: 8) {
        let allow = alert.buttons["Allow"]
        XCTAssertTrue(allow.wait(for: \.isHittable, toEqual: true, timeout: 5))
        allow.tap()
        XCTAssertTrue(alert.waitForNonExistence(timeout: 5))
    }

    XCTAssertTrue(app.buttons["Connect Manually"].waitForExistence(timeout: 10))
    app.buttons["Connect Manually"].tap()
    dismissSystemPrompt?()
    let setup = app.textFields["Enter setup code"]
    XCTAssertTrue(setup.waitForExistence(timeout: 5))
    setup.tap()
    enterCode(setup)
    dismissSystemPrompt?()
    app.buttons["Apply"].tap()
}

@MainActor
final class StagedSetupLinkUITests: XCTestCase {
    func testApplyWaitsForConnectWithoutShowingDiscovery() {
        self.continueAfterFailure = false
        XCUIDevice.shared.orientation = .portrait
        let app = XCUIApplication()
        defer { app.terminate() }
        app.launchArguments += [
            "--openclaw-reset-onboarding",
            "-AppleLanguages", "(en)",
            "-AppleLocale", "en_US",
        ]
        app.launch()
        applyGatewaySetupLink(in: app) { setup in
            setup.typeText(#"{"url":"wss://gateway.example.invalid:443"}"#)
            app.buttons["Dismiss Keyboard"].tap()
        }
        let connect = app.buttons["Onboarding.SetupLink.Connect"]
        XCTAssertTrue(connect.wait(for: \.isHittable, toEqual: true, timeout: 10))
        XCTAssertTrue(connect.isEnabled)
        XCTAssertTrue(app.buttons["Proxy login"].exists)
        let manual = app.buttons["Use Manual Setup"]
        XCTAssertTrue(manual.isHittable)
        let discovery = app.descendants(matching: .any).matching(
            NSPredicate(format: "label BEGINSWITH %@", "Discovery")).firstMatch
        let capture = XCTAttachment(screenshot: app.screenshot())
        capture.name = "staged-setup-link"
        capture.lifetime = .keepAlways
        self.add(capture)
        XCTAssertFalse(discovery.exists)
        manual.tap()
        XCTAssertTrue(discovery.waitForExistence(timeout: 5))
        XCTAssertFalse(connect.exists)
    }
}
