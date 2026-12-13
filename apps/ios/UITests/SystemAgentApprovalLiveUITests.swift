import XCTest

extension OpenClawSnapshotUITests {
    func testSystemApprovalWithRealGateway() throws {
        let choice = ProcessInfo.processInfo.environment["OPENCLAW_IOS_SYSTEM_PROOF_DECISION"]
        try XCTSkipUnless(choice == "deny" || choice == "allow", "Requires an isolated QA Gateway")
        self.continueAfterFailure = false
        let app = try self.launchPairedLiveGatewayApp(initialTab: "chat", initialDestination: "chat")
        let input = self.chatMessageInput(in: app)
        XCTAssertTrue(input.waitForExistence(timeout: 15))
        self.waitForEnabled(input)
        let prompt = "tool search qa check target=openclaw openclaw_fixture=logging-level-info"
        input.tap()
        input.typeText(prompt)
        XCTAssertEqual(input.value as? String, prompt)
        app.buttons["chat-send-message"].tap()
        let review = app.buttons["approval-system-review"].firstMatch
        XCTAssertTrue(review.waitForExistence(timeout: 55), "The Gateway proposal must reach the chat.")
        review.tap()
        let allow = app.buttons["Allow once"].firstMatch
        let deny = app.buttons["Deny"].firstMatch
        XCTAssertTrue(allow.waitForExistence(timeout: 5) && deny.isHittable)
        XCTAssertFalse(app.webViews.firstMatch.exists)
        self.attachScreenshot(named: "live-native-review")
        if choice == "deny" { deny.tap() } else { allow.tap() }
        let status = app.staticTexts["approval-system-status"].firstMatch
        XCTAssertTrue(status.waitForExistence(timeout: 15))
        XCTAssertEqual(status.label, choice == "deny" ? "Approval denied." : "Approval allowed once.")
        app.buttons["Done"].tap()
    }
}
