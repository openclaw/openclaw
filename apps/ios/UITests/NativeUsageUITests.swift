import XCTest

@MainActor
final class NativeUsageUITests: XCTestCase {
    func testSwitchTabsMetricPeriodAndAgent() {
        self.continueAfterFailure = false
        for appearance in ["light", "dark"] {
            let app = XCUIApplication()
            app.launchArguments = [
                "--openclaw-screenshot-mode",
                "--openclaw-usage-fixture",
                "--openclaw-initial-destination",
                "usage",
                "--openclaw-sidebar-visibility",
                "hidden",
                "--openclaw-appearance",
                appearance,
                "-AppleLanguages",
                "(en)",
            ]
            app.launch()
            let summary = app.descendants(matching: .any)["Usage.Headline"].firstMatch
            XCTAssertTrue(summary.waitForExistence(timeout: 12))
            self.capture(app, "usage-overview-" + appearance)

            // The period menu changes the totals.
            let original = summary.label
            let period = app.buttons["Usage.Period"]
            XCTAssertEqual(period.label, "Last 30 days")
            period.tap()
            let week = app.buttons["Last 7 days"].firstMatch
            XCTAssertTrue(week.waitForExistence(timeout: 5), "Tapping the period control should open the menu")
            week.tap()
            let changed = XCTNSPredicateExpectation(
                predicate: NSPredicate(format: "exists == YES AND label != %@", original),
                object: summary)
            XCTAssertEqual(XCTWaiter.wait(for: [changed], timeout: 6), .completed)
            XCTAssertEqual(period.label, "Last 7 days")

            // Cost switches the rankings and the breakdown by type along with the chart.
            let research = app.buttons["Usage.Agent.Research"]
            XCTAssertTrue(research.label.contains("of tokens"))
            app.segmentedControls["Usage.Metric"].buttons["Cost"].tap()
            let byCost = XCTNSPredicateExpectation(
                predicate: NSPredicate(format: "label CONTAINS %@", "of cost"),
                object: research)
            XCTAssertEqual(XCTWaiter.wait(for: [byCost], timeout: 4), .completed)
            self.capture(app, "usage-cost-" + appearance)
            app.segmentedControls["Usage.Metric"].buttons["Tokens"].tap()

            // Custom dates open from the same menu and can be dismissed without changing the period.
            period.tap()
            app.buttons["Custom range…"].tap()
            XCTAssertTrue(app.navigationBars["Custom range"].waitForExistence(timeout: 5))
            XCTAssertTrue(app.descendants(matching: .any)["Start date"].firstMatch.exists)
            XCTAssertTrue(app.descendants(matching: .any)["End date"].firstMatch.exists)
            app.buttons["Cancel"].tap()
            XCTAssertEqual(period.label, "Last 7 days")

            // An agent's row opens that agent's usage for the same period.
            for _ in 0..<4 where !research.isHittable || research.frame.maxY > app.frame.maxY - 50 {
                app.swipeUp()
            }
            XCTAssertTrue(research.isHittable)
            research.coordinate(withNormalizedOffset: CGVector(dx: 0.3, dy: 0.35)).tap()
            XCTAssertTrue(app.navigationBars["Research"].waitForExistence(timeout: 5))
            self.capture(app, "usage-agent-" + appearance)
            app.buttons["Done"].tap()
            XCTAssertTrue(app.navigationBars["Usage"].waitForExistence(timeout: 5))

            // Plan limits is the other tab. The period does not apply there, so its menu leaves.
            app.segmentedControls["Usage.Tab"].buttons["Plan limits"].tap()
            XCTAssertTrue(app.descendants(matching: .any)["Claude"].firstMatch.waitForExistence(timeout: 5))
            XCTAssertTrue(app.descendants(matching: .any)["OpenRouter"].firstMatch.exists)
            XCTAssertFalse(period.exists)
            self.capture(app, "usage-plan-limits-" + appearance)
            app.segmentedControls["Usage.Tab"].buttons["Usage"].tap()
            XCTAssertTrue(period.waitForExistence(timeout: 5))
            app.terminate()
        }
    }

    /// A tapped day replaces the totals until the same day is tapped again. It must not last only as long as the
    /// finger stays down, or every scroll that starts on the chart flashes one day's numbers.
    func testTappedDayStaysUntilTappedAgain() {
        self.continueAfterFailure = false
        let app = XCUIApplication()
        app.launchArguments = [
            "--openclaw-screenshot-mode",
            "--openclaw-usage-fixture",
            "--openclaw-initial-destination",
            "usage",
            "--openclaw-sidebar-visibility",
            "hidden",
            "-AppleLanguages",
            "(en)",
        ]
        app.launch()
        let summary = app.descendants(matching: .any)["Usage.Headline"].firstMatch
        XCTAssertTrue(summary.waitForExistence(timeout: 12))
        let total = summary.label
        let metric = app.segmentedControls["Usage.Metric"]
        XCTAssertTrue(metric.waitForExistence(timeout: 5))
        let day = app.coordinate(withNormalizedOffset: .zero)
            .withOffset(CGVector(dx: app.frame.midX, dy: metric.frame.maxY + 100))

        day.tap()
        let picked = XCTNSPredicateExpectation(
            predicate: NSPredicate(format: "label != %@", total),
            object: summary)
        XCTAssertEqual(XCTWaiter.wait(for: [picked], timeout: 4), .completed)
        let dayLabel = summary.label
        // Still that day after the touch has ended.
        Thread.sleep(forTimeInterval: 1)
        XCTAssertEqual(summary.label, dayLabel)

        day.tap()
        let released = XCTNSPredicateExpectation(
            predicate: NSPredicate(format: "label == %@", total),
            object: summary)
        XCTAssertEqual(XCTWaiter.wait(for: [released], timeout: 4), .completed)
    }

    private func capture(_ app: XCUIApplication, _ name: String) {
        let attachment = XCTAttachment(screenshot: app.screenshot())
        attachment.name = name
        attachment.lifetime = .keepAlways
        self.add(attachment)
    }
}
