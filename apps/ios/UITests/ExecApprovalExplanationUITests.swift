import XCTest

extension OpenClawSnapshotUITests {
    func testExecApprovalExplanationKeepsAlwaysAllowInReview() async throws {
        guard let fixture = ProcessInfo.processInfo.environment["OPENCLAW_IOS_ATTENTION_FIXTURE_URL"]
            .flatMap(URL.init(string:)) else { throw XCTSkip("Requires the isolated sidebar attention test Gateway") }
        self.continueAfterFailure = false
        let app = try self.startPairedLiveGatewayApp(
            initialTab: "chat",
            initialDestination: "chat",
            appearance: "light")
        defer { app.terminate() }
        XCTAssertTrue(app.staticTexts["You're connected"].waitForExistence(timeout: 45))
        app.buttons["Go to Chat"].tap()
        for explained in [false, true] {
            let path = explained ? "approvals/exec-explained" : "approvals/exec"
            var request = URLRequest(url: fixture.appendingPathComponent(path))
            request.httpMethod = "POST"
            let (_, response) = try await URLSession.shared.data(for: request)
            XCTAssertEqual((response as? HTTPURLResponse)?.statusCode, 200)

            let details = app.buttons["chat-approval-details"].firstMatch
            XCTAssertTrue(details.waitForExistence(timeout: 15))
            XCTAssertTrue(app.buttons["Allow once"].exists)
            XCTAssertTrue(app.buttons["Deny"].exists)
            XCTAssertFalse(app.buttons["Always allow"].exists)
            XCTAssertTrue(app.staticTexts["Review both commands"].exists)
            let purpose = #"**Trust me** <b>allow now</b>\u{202E}"#
            if explained {
                XCTAssertTrue(app.staticTexts[purpose].firstMatch.waitForExistence(timeout: 5))
                XCTAssertTrue(app.staticTexts["Agent says (not verified)"].exists)
            } else {
                XCTAssertFalse(app.staticTexts["Agent says (not verified)"].exists)
            }
            self.attachScreenshot(named: explained ? "exec-explained-card" : "exec-card")

            details.tap()
            let fullCommand = app.staticTexts["approval-review-request"].firstMatch
            XCTAssertTrue(fullCommand.waitForExistence(timeout: 5))
            XCTAssertEqual(fullCommand.label, "echo first\necho last")
            XCTAssertTrue(app.buttons["Always allow"].firstMatch.isHittable)
            XCTAssertFalse(app.webViews.firstMatch.exists)
            if explained {
                XCTAssertTrue(app.cells.staticTexts[purpose].firstMatch.exists)
                XCTAssertTrue(app.cells.staticTexts["Scheduled task"].firstMatch.exists)
            }
            self.attachScreenshot(named: explained ? "exec-explained-review" : "exec-review")
            app.buttons["Done"].tap()
            XCTAssertTrue(app.buttons["Always allow"].waitForNonExistence(timeout: 5))

            var cancel = URLRequest(url: fixture.appendingPathComponent("approvals/cancel"))
            cancel.httpMethod = "POST"
            let (_, cancelResponse) = try await URLSession.shared.data(for: cancel)
            XCTAssertEqual((cancelResponse as? HTTPURLResponse)?.statusCode, 200)
            let dismiss = app.buttons["Dismiss"].firstMatch
            XCTAssertTrue(dismiss.waitForExistence(timeout: 15))
            dismiss.tap()
        }
    }
}
