import UIKit
import XCTest

@MainActor
final class SessionDashboardEntryUITests: XCTestCase {
    override func setUpWithError() throws {
        try super.setUpWithError()
        try XCTSkipUnless(
            ProcessInfo.processInfo.environment["OPENCLAW_IOS_SESSION_DASHBOARD_URL"] != nil,
            "Requires test-ios-shell-gateway.mjs --session-dashboard")
        continueAfterFailure = false
    }

    let app = XCUIApplication()
    let a = "Amber A"
    let b = "Cobalt B"
    var input: XCUIElement {
        self.app.textViews["chat-message-input"].firstMatch
    }

    var show: XCUIElement {
        self.app.buttons["RootTabs.Sidebar.Show"].firstMatch
    }

    func tap(_ element: XCUIElement, file: StaticString = #filePath, line: UInt = #line) {
        XCTAssertTrue(element.waitForExistence(timeout: 15), file: file, line: line)
        XCTAssertTrue(element.wait(for: \.isHittable, toEqual: true, timeout: 6), file: file, line: line)
        element.tap()
    }

    func capture(_ name: String) {
        let s = XCTAttachment(screenshot: app.screenshot())
        s.name = name
        s.lifetime = .keepAlways
        add(s)
    }

    func history(_ index: Int) -> XCUIElement {
        self.app.staticTexts[index == 1 ? "Amber keeps the orchard notes." : "Cobalt keeps the harbor notes."]
            .firstMatch
    }

    func assertChat(_ index: Int, _ draft: String? = nil) {
        XCTAssertTrue(self.history(index).waitForExistence(timeout: 15))
        XCTAssertFalse(self.history(index == 1 ? 2 : 1).exists)
        XCTAssertTrue(self.input.waitForExistence(timeout: 8))
        if let draft { XCTAssertEqual(self.input.value as? String, draft) }
    }

    func writeMarker(_ marker: String) -> String {
        self.tap(self.input)
        self.input.typeText(marker)
        let actual = self.input.value as? String ?? ""
        XCTAssertTrue(actual.hasSuffix(marker))
        return actual
    }

    func startInA(_ stage: String, appearance: String = "light") throws -> String {
        let endpoint = try XCTUnwrap(ProcessInfo.processInfo.environment["OPENCLAW_IOS_SESSION_DASHBOARD_URL"]
            .flatMap(URL.init(string:)))
        XCTAssertEqual(endpoint.scheme, "ws")
        XCTAssertEqual(endpoint.host, "127.0.0.1")
        self.app.launchArguments = [
            "--openclaw-reset-onboarding",
            "--openclaw-initial-destination",
            "chat",
            "--openclaw-ui-test-readiness",
            "--openclaw-appearance",
            appearance,
            "-AppleLanguages",
            "(en)",
            "-AppleLocale",
            "en_US",
        ]
        self.app.launch()
        self.tap(self.app.buttons["Continue"])
        let alert = XCUIApplication(bundleIdentifier: "com.apple.springboard").alerts.firstMatch
        if alert.staticTexts.matching(NSPredicate(format: "label CONTAINS[c] %@", "local network")).firstMatch
            .waitForExistence(timeout: 4) { self.tap(alert.buttons["Allow"]) }
        self.tap(self.app.buttons["Connect Manually"])
        let field = self.app.textFields["Enter setup code"]
        self.tap(field)
        let code = try JSONEncoder().encode(["url": endpoint.absoluteString, "token": "synthetic-navigation-token"])
            .base64EncodedString().replacingOccurrences(
                of: "+",
                with: "-").replacingOccurrences(of: "/", with: "_").replacingOccurrences(of: "=", with: "")
        field.typeText(code)
        self.tap(self.app.buttons["Apply"])
        let staged = self.app.buttons["Use Manual Setup"].firstMatch
        XCTAssertTrue(staged.wait(for: \.isHittable, toEqual: true, timeout: 15))
        let connect = try XCTUnwrap(self.app.buttons.matching(NSPredicate(format: "label == %@", "Connect"))
            .allElementsBoundByIndex.first { $0.isHittable && $0.isEnabled })
        connect.tap()
        let done = self.app.buttons["Go to Chat"].firstMatch
        if done.wait(for: \.isHittable, toEqual: true, timeout: 5) { done.tap() }
        XCTAssertTrue(self.show.wait(for: \.isHittable, toEqual: true, timeout: 30))
        self.tap(self.show)
        self.tap(self.app.buttons[self.a].firstMatch)
        self.assertChat(1)
        let marker = self.writeMarker("Amber" + stage)
        self.capture(stage + "-01-A")
        return marker
    }

    func pinned(_ stage: String) {
        self.tap(self.show)
        let row = self.app.buttons[self.b].firstMatch
        XCTAssertTrue(row.waitForExistence(timeout: 12))
        XCTAssertTrue((row.value as? String)?.contains("Pinned") == true)
        self.capture(stage + "-02-pinned-B")
        self.tap(row)
    }

    func closeB(_ stage: String, bySwiping: Bool = false) {
        let bar = self.app.navigationBars["Dashboard"].firstMatch
        XCTAssertTrue(bar.waitForExistence(timeout: 10))
        let marker = self.app.webViews.descendants(matching: .any).matching(NSPredicate(
            format: "label == %@",
            "Cobalt B panel")).firstMatch
        XCTAssertTrue(marker.waitForExistence(timeout: 8))
        self.capture(stage + "-03-panel")
        if bySwiping {
            let start = bar.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.25))
            let end = self.app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.85))
            start.press(forDuration: 0.1, thenDragTo: end)
        } else {
            self.tap(bar.buttons["Done"].firstMatch)
        }
        XCTAssertTrue(bar.waitForNonExistence(timeout: 10))
    }

    private func openDetails(_ title: String) {
        self.tap(self.app.buttons["chat-agent-identity"].firstMatch)
        let heading = self.app.staticTexts["chat-info-session-title"].firstMatch
        XCTAssertTrue(heading.waitForExistence(timeout: 10))
        XCTAssertEqual(heading.label, title)
    }

    func testPinnedSessionOpensItsChatAndDashboardFromDetails() throws {
        defer { app.terminate() }
        let amber = try startInA("List")
        self.openDetails(self.a)
        XCTAssertFalse(self.app.buttons["chat-info-dashboard"].exists)
        self.tap(self.app.navigationBars.buttons.firstMatch)
        self.pinned("List")
        self.assertChat(2)
        let cobalt = self.writeMarker("CobaltDraft")
        XCTAssertNotEqual(amber, cobalt)
        self.capture("List-03-composer-B")
        self.openDetails(self.b)
        let dashboard = self.app.buttons["chat-info-dashboard"].firstMatch
        XCTAssertTrue(dashboard.waitForExistence(timeout: 6))
        XCTAssertEqual(dashboard.label, "Dashboard")
        self.capture("Details-02-dashboard-row")
        self.tap(dashboard)
        self.closeB("Details")
        self.assertChat(2, cobalt)
        self.capture("Details-04-return-B")
        self.tap(self.show)
        self.tap(self.app.buttons[self.a].firstMatch)
        self.assertChat(1, amber)
        self.capture("List-05-back-A")
    }

    func testSidebarSearchOpensChatForSessionWithDashboard() throws {
        defer { app.terminate() }
        let amber = try startInA("Search", appearance: "dark")
        self.tap(self.show)
        self.tap(self.app.buttons["RootTabs.Sidebar.Search"])
        let field = self.app.textFields["Search.Field"]
        self.tap(field)
        field.typeText("Cobalt")
        self.tap(self.app.buttons["Search.Tab.sessions"])
        let row = self.app.buttons[self.b].firstMatch
        XCTAssertTrue(row.waitForExistence(timeout: 10))
        self.capture("Search-02-result-B")
        self.tap(row)
        self.assertChat(2)
        let cobalt = self.writeMarker("CobaltSearch")
        self.capture("Search-03-composer-B")
        XCTAssertNotEqual(amber, cobalt)
        self.openDetails(self.b)
        self.capture("Search-04-dark-details")
        self.tap(self.app.buttons["chat-info-dashboard"].firstMatch)
        self.closeB("SearchDetails", bySwiping: true)
        self.assertChat(2, cobalt)
        self.tap(self.show)
        self.tap(self.app.buttons[self.a].firstMatch)
        self.assertChat(1, amber)
    }
}
