import UIKit
import XCTest

@MainActor
final class CommandSessionsMutationUITests: XCTestCase {
    func testRejectedPinKeepsLoadedSessionsUsable() async throws {
        continueAfterFailure = false
        let environment = ProcessInfo.processInfo.environment
        try XCTSkipUnless(
            environment["OPENCLAW_IOS_SESSION_MUTATION_FIXTURE_URL"] != nil,
            "Requires test-ios-shell-gateway.mjs --session-mutations")
        let fixture = try XCTUnwrap(environment["OPENCLAW_IOS_SESSION_MUTATION_FIXTURE_URL"]
            .flatMap(URL.init(string:)))
        let setupCode = try XCTUnwrap(environment["OPENCLAW_IOS_LIVE_SETUP_CODE"])
        try await self.setListRejected(true, reset: true, fixture: fixture)
        let app = XCUIApplication()
        defer { app.terminate() }
        app.launchArguments = [
            "--openclaw-reset-onboarding", "--openclaw-initial-destination", "chat",
            "--openclaw-ui-test-readiness",
            "--openclaw-appearance", "light", "-AppleLanguages", "(en)", "-AppleLocale", "en_US",
        ]
        app.launch()
        XCTAssertTrue(app.buttons["Continue"].waitForExistence(timeout: 15))
        app.buttons["Continue"].tap()
        XCTAssertTrue(app.buttons["Connect Manually"].waitForExistence(timeout: 10))
        app.buttons["Connect Manually"].tap()
        let setup = app.textFields["Enter setup code"]
        XCTAssertTrue(setup.waitForExistence(timeout: 5))
        setup.tap()
        setup.typeText(setupCode)
        app.buttons["Apply"].tap()
        let connect = app.buttons["Onboarding.SetupLink.Connect"]
        XCTAssertTrue(connect.waitForExistence(timeout: 5))
        connect.tap()
        XCTAssertTrue(app.staticTexts["You're connected"].waitForExistence(timeout: 60))
        app.buttons["Go to Chat"].tap()
        self.openSessions(in: app)

        XCTAssertTrue(app.staticTexts["Couldn’t load sessions"].waitForExistence(timeout: 10))
        XCTAssertTrue(app.staticTexts["Check your connection and try again."].exists)
        self.capture("initial-roster-unavailable", app: app)
        try await self.setListRejected(false, fixture: fixture)
        app.buttons["Sessions.LoadFailure.Retry"].tap()

        let first = app.buttons.matching(identifier: "SessionDashboard.Session.agent:main:navigation-1").firstMatch
        let second = app.buttons.matching(identifier: "SessionDashboard.Session.agent:main:navigation-2").firstMatch
        XCTAssertTrue(first.waitForExistence(timeout: 10))
        XCTAssertTrue(second.exists)
        XCTAssertEqual(first.label, "Synthetic session 1")
        XCTAssertEqual(second.label, "Synthetic session 2")
        self.capture("loaded-before-pin", app: app)
        self.pin(first, in: app)
        // The failure is a toast that names the row and offers Try again.
        let rejection = app.staticTexts.matching(NSPredicate(
            format: "identifier == %@ AND label BEGINSWITH %@", "Toast.Text", "Couldn’t pin “Synthetic session 1”"))
            .firstMatch
        XCTAssertTrue(rejection.waitForExistence(timeout: 10))
        XCTAssertEqual(app.buttons["Toast.Action"].label, "Try again")
        self.capture("rejected-pin", app: app)
        XCTAssertTrue(first.exists, "Rejected Pin must retain its loaded conversation")
        XCTAssertTrue(second.exists, "Rejected Pin must retain unrelated loaded conversations")
        XCTAssertTrue(first.isHittable)
        XCTAssertTrue(second.isHittable)
        XCTAssertFalse(app.staticTexts["Couldn’t load sessions"].exists)
        XCTAssertFalse(app.buttons["Sessions.Group.pinned"].exists)

        second.tap()
        XCTAssertTrue(app.staticTexts["Opened agent:main:navigation-2"].waitForExistence(timeout: 10))
        self.openSessions(in: app)
        XCTAssertTrue(first.waitForExistence(timeout: 10))
        XCTAssertTrue(rejection.waitForNonExistence(timeout: 10))

        try await self.setListRejected(false, rejectNextPin: true, fixture: fixture)
        self.pin(first, in: app)
        XCTAssertTrue(rejection.waitForExistence(timeout: 10))
        app.buttons["Toast.Action"].tap()
        XCTAssertTrue(app.buttons["Sessions.Group.pinned"].waitForExistence(timeout: 10))
        XCTAssertEqual(first.value as? String, "Pinned")
        XCTAssertTrue(rejection.waitForNonExistence(timeout: 10))
        XCTAssertTrue(first.exists)
        XCTAssertTrue(second.exists)
        self.capture("successful-pin", app: app)

        first.press(forDuration: 1)
        XCTAssertTrue(app.buttons["Unpin"].waitForExistence(timeout: 5))
        app.coordinate(withNormalizedOffset: CGVector(dx: 0.95, dy: 0.1)).tap()
        XCTAssertTrue(app.buttons["Unpin"].waitForNonExistence(timeout: 5))

        first.tap()
        XCTAssertTrue(app.staticTexts["Opened agent:main:navigation-1"].waitForExistence(timeout: 10))

        app.buttons["RootTabs.Sidebar.Show"].tap()
        let sidebarRow = app.buttons.matching(NSPredicate(format: "label == %@", "Synthetic session 1")).firstMatch
        XCTAssertTrue(sidebarRow.waitForExistence(timeout: 10))
        XCTAssertTrue((sidebarRow.value as? String)?.contains("Pinned") == true)
        sidebarRow.press(forDuration: 1)
        let unpin = app.buttons["Unpin"]
        XCTAssertTrue(unpin.waitForExistence(timeout: 5))
        unpin.tap()
        let refreshed = app.buttons.matching(NSPredicate(format: "label == %@", "Synthetic refreshed session"))
            .firstMatch
        XCTAssertTrue(refreshed.waitForExistence(timeout: 10))
        XCTAssertFalse((refreshed.value as? String)?.contains("Pinned") == true)
        self.capture("sidebar-unpinned", app: app)
    }

    private func pin(_ row: XCUIElement, in app: XCUIApplication) {
        row.press(forDuration: 1)
        let pin = app.buttons["Pin"]
        XCTAssertTrue(pin.waitForExistence(timeout: 5))
        pin.tap()
    }

    private func openSessions(in app: XCUIApplication) {
        app.buttons["RootTabs.Sidebar.Show"].tap()
        let button = app.buttons["RootTabs.Sidebar.Destination.sessions"]
        XCTAssertTrue(button.waitForExistence(timeout: 10))
        XCTAssertTrue(button.isHittable)
        button.tap()
        self.waitForDestination("sessions", in: app)
    }

    private func waitForDestination(_ destination: String, in app: XCUIApplication) {
        let readiness = app.descendants(matching: .any)["RootTabs.Ready"].firstMatch
        self.expectation(
            for: NSPredicate(format: "value == %@", "ready:\(destination)"), evaluatedWith: readiness)
        self.waitForExpectations(timeout: 10)
    }

    private func setListRejected(
        _ rejected: Bool, rejectNextPin: Bool = false, reset: Bool = false, fixture: URL) async throws
    {
        var query = [URLQueryItem(name: "rejectList", value: rejected ? "1" : "0")]
        if rejectNextPin { query.append(URLQueryItem(name: "rejectPin", value: "1")) }
        if reset { query.append(URLQueryItem(name: "reset", value: "1")) }
        var request = URLRequest(url: fixture.appendingPathComponent("session-mutations")
            .appending(queryItems: query))
        request.httpMethod = "POST"
        let (_, response) = try await URLSession.shared.data(for: request)
        XCTAssertEqual((response as? HTTPURLResponse)?.statusCode, 200)
    }

    private func capture(_ name: String, app: XCUIApplication) {
        let screenshot = XCTAttachment(screenshot: app.screenshot())
        screenshot.name = name
        screenshot.lifetime = .keepAlways
        add(screenshot)
    }
}
