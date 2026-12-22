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
        let app = try self.launchPairedLiveGatewayApp(
            initialTab: "chat",
            initialDestination: "chat",
            appearance: appearance)
        let review = app.buttons["approval-system-review"].firstMatch
        let allow = app.buttons["Allow once"].firstMatch
        let deny = app.buttons["Deny"].firstMatch
        let detail = app.staticTexts["Check the proposed workspace update before proceeding."].firstMatch
        let outcome = app.staticTexts["approval-system-status"]
        for scenario in ["allow", "deny", "expire", "local-expiry", "peer", "switch-profile"] {
            let path = scenario == "local-expiry" ? "approvals/system-short-lived" : "approvals/system"
            let initial = try await self.changeApprovalFixture(fixture, path: path)
            XCTAssertEqual(initial.approvals.count, 1)
            let requestID = try XCTUnwrap(initial.approvals.first?.id)
            XCTAssertTrue(review.waitForExistence(timeout: 15))
            review.tap()
            XCTAssertTrue(detail.waitForExistence(timeout: 5))
            XCTAssertTrue(allow.isHittable && deny.isHittable)
            XCTAssertLessThan(deny.frame.midX, allow.frame.midX)
            XCTAssertFalse(app.buttons["Always allow"].exists)
            XCTAssertFalse(app.webViews.firstMatch.exists)
            let expected: String
            switch scenario {
            case "allow":
                self.attachScreenshot(named: "system-approval-detail-" + appearance)
                app.navigationBars.buttons["Close"].firstMatch.tap()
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
            if scenario == "allow" || scenario == "deny" {
                self.assertAndDismissSystemApprovalOutcome(
                    in: app, expected: expected, requestTitle: "Review workspace changes")
            } else {
                XCTAssertTrue(outcome.waitForExistence(timeout: scenario == "local-expiry" ? 45 : 15))
                XCTAssertEqual(outcome.label, expected)
                XCTAssertFalse(allow.isHittable || deny.isHittable)
                let titles = app.staticTexts.matching(identifier: "Review workspace changes").allElementsBoundByIndex
                XCTAssertEqual(titles.contains(where: \.isHittable), scenario != "switch-profile")
                if scenario == "switch-profile" { XCTAssertFalse(detail.exists) }
                self.attachScreenshot(named: "system-approval-" + scenario + "-" + appearance)
                app.navigationBars.buttons["Close"].firstMatch.tap()
                if scenario != "switch-profile" {
                    self.assertAndDismissSystemApprovalOutcome(
                        in: app, expected: expected, requestTitle: "Review workspace changes")
                }
            }
            let settled = try await self.changeApprovalFixture(fixture)
            XCTAssertEqual(settled.approvals.map(\.id), [requestID])
            let expectedStatus = switch scenario {
            case "allow": "allowed"
            case "deny", "peer": "denied"
            case "expire": "expired"
            default: "pending"
            }
            XCTAssertEqual(settled.approvals.first?.status, expectedStatus)
            XCTAssertEqual(
                settled.requests.filter { $0.method == "approval.resolve" && $0.id == requestID }.count,
                ["allow", "deny", "peer"].contains(scenario) ? 1 : 0)
        }
    }

    func testSystemApprovalFromSettings() async throws {
        guard let fixture = ProcessInfo.processInfo.environment["OPENCLAW_IOS_ATTENTION_FIXTURE_URL"]
            .flatMap(URL.init(string:)) else { throw XCTSkip("Requires the isolated sidebar attention test Gateway") }
        let app = try self.launchPairedLiveGatewayApp(
            initialTab: "chat",
            initialDestination: "chat",
            appearance: "light")
        let initial = try await self.changeApprovalFixture(fixture, path: "approvals/system")
        let requestID = try XCTUnwrap(initial.approvals.first?.id)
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
        XCTAssertTrue(app.descendants(matching: .any).matching(identifier: "approval-review-request")
            .firstMatch.waitForNonExistence(timeout: 10))
        XCTAssertTrue(app.navigationBars["Approvals"].waitForExistence(timeout: 5))
        let result = app.cells.containing(.staticText, identifier: "Approval denied.").firstMatch
        XCTAssertTrue(result.staticTexts["Approval denied."].wait(for: \.isHittable, toEqual: true, timeout: 5))
        XCTAssertTrue(app.staticTexts["Review action"].firstMatch.isHittable)
        let dismiss = app.buttons["Dismiss"].firstMatch
        XCTAssertTrue(dismiss.wait(for: \.isHittable, toEqual: true, timeout: 5))
        dismiss.tap()
        XCTAssertTrue(result.waitForNonExistence(timeout: 5))
        XCTAssertTrue(app.navigationBars["Approvals"].exists)
        let settled = try await self.changeApprovalFixture(fixture)
        XCTAssertEqual(settled.approvals.map(\.id), [requestID])
        XCTAssertEqual(settled.approvals.first?.status, "denied")
        XCTAssertEqual(settled.requests.filter { $0.method == "approval.resolve" && $0.id == requestID }.count, 1)
    }

    func assertAndDismissSystemApprovalOutcome(in app: XCUIApplication, expected: String, requestTitle: String? = nil) {
        XCTAssertTrue(app.descendants(matching: .any).matching(identifier: "approval-review-request")
            .firstMatch.waitForNonExistence(timeout: 15))
        let card = app.descendants(matching: .any).matching(identifier: "chat-session-approval").firstMatch
        XCTAssertTrue(card.staticTexts[expected].wait(for: \.isHittable, toEqual: true, timeout: 5))
        let request = card.buttons["chat-approval-details"]
        XCTAssertTrue(request.isHittable)
        if let requestTitle { XCTAssertEqual(request.label, requestTitle) }
        XCTAssertFalse(card.buttons["Allow once"].isHittable || card.buttons["Deny"].isHittable)
        XCTAssertFalse(card.buttons["approval-system-review"].isHittable)
        self.attachScreenshot(named: "system-approval-retained-outcome")
        card.buttons["Dismiss"].tap()
        XCTAssertTrue(card.waitForNonExistence(timeout: 5))
    }

    @discardableResult
    private func changeApprovalFixture(_ fixture: URL, path: String? = nil) async throws -> ApprovalFixtureState {
        var request = URLRequest(url: path.map { fixture.appendingPathComponent($0) } ?? fixture)
        if path != nil { request.httpMethod = "POST" }
        let (data, response) = try await URLSession.shared.data(for: request)
        XCTAssertEqual((response as? HTTPURLResponse)?.statusCode, 200)
        return try JSONDecoder().decode(ApprovalFixtureState.self, from: data)
    }

    private struct ApprovalFixtureState: Decodable {
        struct Request: Decodable {
            let method: String
            let id: String?
        }

        struct Approval: Decodable {
            let id: String
            let status: String
        }

        let requests: [Request]
        let approvals: [Approval]
    }
}
