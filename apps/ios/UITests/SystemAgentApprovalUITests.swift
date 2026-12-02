import XCTest

extension OpenClawSnapshotUITests {
    func testSystemApprovalDark() async throws {
        try await self.exerciseSystemApproval(appearance: "dark")
    }

    /// The test Gateway has an isolated, inert proposal. Its RPC reply, not the tap, determines the result.
    func exerciseSystemApproval(appearance: String) async throws {
        let environment = ProcessInfo.processInfo.environment
        guard let fixture = environment["OPENCLAW_IOS_ATTENTION_FIXTURE_URL"].flatMap(URL.init(string:)) else {
            throw XCTSkip("Requires the isolated sidebar attention test Gateway")
        }
        self.continueAfterFailure = false
        let app = try self.startPairedLiveGatewayApp(
            initialTab: "chat",
            initialDestination: "chat",
            appearance: appearance)
        XCTAssertTrue(app.staticTexts["You're connected"].waitForExistence(timeout: 45))
        app.buttons["Go to Chat"].tap()
        let review = app.buttons["approval-system-review"].firstMatch
        let allow = app.buttons["Allow once"].firstMatch
        let deny = app.buttons["Deny"].firstMatch
        let detail = app.staticTexts["Check the proposed workspace update before proceeding."].firstMatch
        let outcome = app.staticTexts["approval-system-status"]
        for scenario in ["allow", "deny", "expire", "local-expiry", "peer", "switch-profile"] {
            let path = scenario == "local-expiry" ? "approvals/system-short-lived" : "approvals/system"
            try await self.changeApprovalFixture(fixture, path: path)
            XCTAssertTrue(review.waitForExistence(timeout: 15))
            review.tap()
            XCTAssertTrue(detail.waitForExistence(timeout: 5))
            XCTAssertTrue(allow.isHittable && deny.isHittable)
            XCTAssertLessThan(allow.frame.midY, deny.frame.midY)
            XCTAssertFalse(app.buttons["Always allow"].exists)
            XCTAssertFalse(app.webViews.firstMatch.exists)
            let expected: String
            switch scenario {
            case "allow":
                self.attachScreenshot(named: "system-approval-detail-" + appearance)
                app.buttons["Done"].tap()
                XCTAssertTrue(review.wait(for: \.isHittable, toEqual: true, timeout: 5))
                review.tap()
                XCTAssertTrue(detail.waitForExistence(timeout: 5))
                allow.tap()
                expected = "Approval allowed once."
            case "deny":
                deny.tap()
                expected = "Approval denied."
            case "expire":
                try await self.changeApprovalFixture(fixture, path: "approvals/expire")
                expected = "This approval has expired."
            case "local-expiry":
                expected = "This approval has expired."
            case "peer":
                try await self.changeApprovalFixture(fixture, path: "approvals/deny-from-peer")
                expected = "This approval was already denied."
            default:
                try await self.changeApprovalFixture(fixture, path: "approvals/switch-profile")
                expected = "This approval is no longer available."
            }
            XCTAssertTrue(outcome.waitForExistence(timeout: scenario == "local-expiry" ? 45 : 15))
            XCTAssertEqual(outcome.label, expected)
            XCTAssertFalse(allow.isHittable || deny.isHittable)
            let titles = app.staticTexts.matching(identifier: "Review workspace changes").allElementsBoundByIndex
            XCTAssertEqual(titles.contains(where: \.isHittable), scenario != "switch-profile")
            if scenario == "switch-profile" { XCTAssertFalse(detail.exists) }
            self.attachScreenshot(named: "system-approval-" + scenario + "-" + appearance)
            app.buttons["Done"].tap()
        }
    }

    func testSystemApprovalFromSettings() async throws {
        guard let fixture = ProcessInfo.processInfo.environment["OPENCLAW_IOS_ATTENTION_FIXTURE_URL"]
            .flatMap(URL.init(string:)) else { throw XCTSkip("Requires the isolated sidebar attention test Gateway") }
        let app = try self.startPairedLiveGatewayApp(
            initialTab: "chat",
            initialDestination: "chat",
            appearance: "light")
        XCTAssertTrue(app.staticTexts["You're connected"].waitForExistence(timeout: 45))
        app.buttons["Go to Chat"].tap()
        try await self.changeApprovalFixture(fixture, path: "approvals/system")
        try self.selectSidebarDestination("Settings")
        let approvals = app.buttons["SettingsHub.Approvals"]
        for _ in 0..<3 where !approvals.isHittable {
            app.swipeUp()
        }
        XCTAssertTrue(approvals.wait(for: \.isHittable, toEqual: true, timeout: 8))
        approvals.tap()
        let item = app.buttons.matching(NSPredicate(
            format: "label == %@ AND value == %@",
            "Review approval",
            "Review workspace changes")).firstMatch
        XCTAssertTrue(item.waitForExistence(timeout: 15))
        item.tap()
        let review = app.cells.buttons["approval-system-review"]
        XCTAssertTrue(review.waitForExistence(timeout: 5))
        review.tap()
        XCTAssertTrue(app.staticTexts["Check the proposed workspace update before proceeding."].firstMatch
            .waitForExistence(timeout: 5))
        XCTAssertFalse(app.webViews.firstMatch.exists)
        self.attachScreenshot(named: "system-approval-from-settings-light")
        app.buttons["Deny"].tap()
        let result = app.staticTexts["approval-system-status"]
        XCTAssertTrue(result.waitForExistence(timeout: 10))
        XCTAssertEqual(result.label, "Approval denied.")
        app.buttons["Done"].tap()
        XCTAssertTrue(app.navigationBars["Approvals"].waitForExistence(timeout: 5))
    }

    private func changeApprovalFixture(_ fixture: URL, path: String) async throws {
        var request = URLRequest(url: fixture.appendingPathComponent(path))
        request.httpMethod = "POST"
        let (_, response) = try await URLSession.shared.data(for: request)
        XCTAssertEqual((response as? HTTPURLResponse)?.statusCode, 200)
    }
}
