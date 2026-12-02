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
        for scenario in ["allow", "deny", "expire", "peer", "switch-profile"] {
            try await self.changeApprovalFixture(fixture, path: "approvals/system")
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
                expected = "Approval expired before this decision was applied."
            case "peer":
                try await self.changeApprovalFixture(fixture, path: "approvals/deny-from-peer")
                expected = "This approval was already denied."
            default:
                try await self.changeApprovalFixture(fixture, path: "approvals/switch-profile")
                expected = "This approval is no longer available."
            }
            XCTAssertTrue(outcome.waitForExistence(timeout: 15))
            XCTAssertEqual(outcome.label, expected)
            XCTAssertFalse(detail.exists || allow.isHittable || deny.isHittable)
            self.attachScreenshot(named: "system-approval-" + scenario + "-" + appearance)
            app.buttons["Done"].tap()
        }
    }

    private func changeApprovalFixture(_ fixture: URL, path: String) async throws {
        var request = URLRequest(url: fixture.appendingPathComponent(path))
        request.httpMethod = "POST"
        let (_, response) = try await URLSession.shared.data(for: request)
        XCTAssertEqual((response as? HTTPURLResponse)?.statusCode, 200)
    }
}
