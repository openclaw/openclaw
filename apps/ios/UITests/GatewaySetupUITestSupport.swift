import XCTest

@MainActor
func submitGatewaySetupLink(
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
    let connect = app.buttons["Onboarding.SetupLink.Connect"]
    XCTAssertTrue(connect.waitForExistence(timeout: 5))
    connect.tap()
}
