import UIKit
import XCTest

@MainActor
final class SidebarAttentionUITests: XCTestCase {
    func testPendingDetailsSurviveNavigationAndClearWithGatewayEvents() async throws {
        let (app, fixture) = try await self.launchConnectedChat()
        defer { app.terminate() }
        let sidebar = app.buttons["RootTabs.Sidebar.Show"]
        let pendingElsewhere = XCTNSPredicateExpectation(
            predicate: NSPredicate(format: "value == %@", "Needs approval"), object: sidebar)
        XCTAssertEqual(XCTWaiter.wait(for: [pendingElsewhere], timeout: 15), .completed)
        XCTAssertFalse(app.descendants(matching: .any).matching(identifier: "chat-session-approval").firstMatch.exists)
        self.capture(app, named: "approval-in-other-session")
        self.openSidebar(app)
        let review = app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", "Pending review")).firstMatch
        XCTAssertTrue(review.waitForExistence(timeout: 15), app.debugDescription)
        let parent = app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", "Website refresh")).firstMatch
        XCTAssertTrue(parent.waitForExistence(timeout: 10))
        self.capture(app, named: "sidebar-pending")

        let question = app.buttons.matching(identifier: "sidebar-attention-question").firstMatch
        let reviewNeedsApproval = XCTNSPredicateExpectation(
            predicate: NSPredicate(format: "value CONTAINS %@", "Needs approval"), object: review)
        XCTAssertEqual(XCTWaiter.wait(for: [reviewNeedsApproval], timeout: 10), .completed)
        XCTAssertTrue(
            question.waitForExistence(timeout: 10),
            "Inactive thread questions must be discoverable in the sidebar")
        XCTAssertTrue(question.label.contains("Which draft should we review first?"))
        XCTAssertTrue(question.label.contains("2 more questions"))
        let threadQuestion = try XCTUnwrap(
            app.buttons.matching(identifier: "sidebar-attention-question")
                .allElementsBoundByIndex.first { $0.isHittable && abs($0.frame.midY - review.frame.midY) < 2 },
            "The inactive Pending review row must expose its own question details button")
        let historyBefore = try await historyRequests(fixture)
        let badges = app.buttons.matching(identifier: "sidebar-attention-question")
        XCTAssertEqual(badges.count, 1, "Headers and ancestor rows must not repeat the child's question")
        try await self.changeFixture(fixture, path: "questions/add-parent")
        let parentQuestion = badges.matching(NSPredicate(
            format: "label CONTAINS %@", "Which page should we refresh first?")).firstMatch
        XCTAssertTrue(parentQuestion.waitForExistence(timeout: 10))
        XCTAssertEqual(parentQuestion.frame.midY, parent.frame.midY, accuracy: 2)
        XCTAssertFalse(parentQuestion.label.contains("more question"))
        let childQuestion = badges.matching(NSPredicate(
            format: "label CONTAINS %@", "Which draft should we review first?")).firstMatch
        XCTAssertTrue(childQuestion.label.contains("2 more questions"))
        parentQuestion.tap()
        XCTAssertTrue(app.staticTexts["Which page should we refresh first?"].waitForExistence(timeout: 5))
        self.capture(app, named: "parent-question-details")
        try await self.changeFixture(fixture, path: "questions/cancel-parent")
        XCTAssertTrue(app.staticTexts["Waiting for answer"].waitForNonExistence(timeout: 10))
        XCTAssertTrue(parentQuestion.waitForNonExistence(timeout: 10))
        XCTAssertTrue(childQuestion.label.contains("2 more questions"))
        threadQuestion.tap()
        XCTAssertTrue(app.staticTexts["Waiting for answer"].waitForExistence(timeout: 5))
        XCTAssertTrue(app.staticTexts["Which draft should we review first?"].exists)
        XCTAssertTrue(app.staticTexts["2 more questions"].exists)
        self.capture(app, named: "question-details")
        self.dismissPopover(app)
        self.openSidebar(app)
        let historyAfter = try await historyRequests(fixture)
        XCTAssertEqual(
            historyAfter,
            historyBefore,
            "Opening attention details must not navigate to the inactive conversation")
        // Settings is a modal sheet; use a destination that leaves the sidebar reachable.
        app.buttons["RootTabs.Sidebar.Destination.sessions"].tap()
        XCTAssertTrue(app.buttons["Sessions.StatusScope"].waitForExistence(timeout: 10), app.debugDescription)
        self.openSidebar(app)
        XCTAssertTrue(
            question.waitForExistence(timeout: 10),
            "Questions must stay available after navigating away from Chat")
        question.tap()
        XCTAssertTrue(app.staticTexts["Which draft should we review first?"].waitForExistence(timeout: 5))
        self.capture(app, named: "sessions-question-details")
        let priorReadbacks = try await self.approvalReadbackCount(fixture, id: "attention-approval-6")
        try await self.changeFixture(fixture, path: "approvals/expire-last")
        try await self.waitForApprovalReadback(fixture, id: "attention-approval-6", after: priorReadbacks)
        XCTAssertTrue(
            app.staticTexts["Waiting for answer"].exists,
            "Settling another request kind must preserve the open question details")
        XCTAssertTrue(app.staticTexts["2 more questions"].exists)
        self.capture(app, named: "question-details-after-other-kind-expiry")
        try await self.changeFixture(fixture, path: "questions/expire-newer")
        XCTAssertTrue(
            app.staticTexts["1 more question"].waitForExistence(timeout: 10),
            "The open details must update the total number of pending questions")
        XCTAssertTrue(app.staticTexts["Which draft should we review first?"].exists)
        self.capture(app, named: "question-details-after-newer-expiry")
        try await self.changeFixture(fixture, path: "questions/answer-oldest")
        XCTAssertTrue(
            app.staticTexts["Waiting for answer"].waitForNonExistence(timeout: 10),
            "Answering the oldest request must dismiss its details")
        XCTAssertFalse(
            app.staticTexts["Waiting for approval"].exists,
            "The dismissed popover must not turn into another request's details")
        XCTAssertTrue(question.waitForNonExistence(timeout: 10))
        XCTAssertTrue((review.value as? String)?.contains("Needs approval") == true)
        review.tap()
        let commandCard = app.descendants(matching: .any).matching(identifier: "chat-session-approval").firstMatch
        XCTAssertTrue(commandCard.waitForExistence(timeout: 10))
        XCTAssertTrue(app.staticTexts["echo synthetic-review"].exists)
        XCTAssertEqual(sidebar.value as? String ?? "", "")
        XCTAssertTrue(app.buttons["Allow once"].exists)
        XCTAssertTrue(app.buttons["Deny"].exists)
        self.capture(app, named: "approval-in-session")
        try await self.changeFixture(fixture, path: "approvals/cancel")
        XCTAssertTrue(commandCard.waitForNonExistence(timeout: 10))
        self.openSidebar(app)
        XCTAssertFalse((review.value as? String)?.contains("Needs approval") == true)
        self.capture(app, named: "sidebar-cleared")
    }

    func testQuestionOptionButtonExposesDescriptionAndSelection() async throws {
        let (app, fixture) = try await self.launchConnectedChat()
        defer { app.terminate() }
        try await self.changeFixture(fixture, path: "questions/add-parent")
        self.openSidebar(app)
        let parent = app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", "Website refresh")).firstMatch
        XCTAssertTrue(parent.waitForExistence(timeout: 10))
        parent.tap()
        XCTAssertTrue(app.staticTexts["The website refresh is ready for review."].waitForExistence(timeout: 15))

        let home = app.buttons["Home page, The first page visitors see"]
        XCTAssertTrue(home.waitForExistence(timeout: 10))
        XCTAssertEqual(home.label, "Home page, The first page visitors see")
        XCTAssertEqual(home.value as? String, "Not selected")
        XCTAssertEqual(app.buttons["About page"].label, "About page")
        home.tap()
        let selected = XCTNSPredicateExpectation(
            predicate: NSPredicate(format: "value == %@", "Selected"), object: home)
        let result = await XCTWaiter.fulfillment(of: [selected], timeout: 5)
        XCTAssertEqual(result, .completed)
    }

    func testSwitchingChatsKeepsSidebarRoster() async throws {
        let (app, fixture) = try await self.launchConnectedChat()
        defer { app.terminate() }
        // Pairing is setup. Start the measured switch with an open sidebar on the saved Gateway.
        app.terminate()
        try await self.changeFixture(fixture, path: "reset")
        app.launchArguments = [
            "--openclaw-sidebar-visibility", "visible", "--openclaw-chat-session", "agent:main:main",
            "-AppleLanguages", "(en)",
        ]
        app.launch()
        let planning = app.buttons.matching(NSPredicate(format: "label == %@", "Planning notes")).firstMatch
        XCTAssertTrue(planning.waitForExistence(timeout: 30), app.debugDescription)
        let before = try await self.sidebarRosterRequests(fixture)
        XCTAssertGreaterThan(before, 0)
        planning.tap()
        XCTAssertTrue(app.staticTexts["Your planning notes are ready."].waitForExistence(timeout: 15))
        let after = try await self.sidebarRosterRequests(fixture)
        XCTAssertEqual(after, before, "Switching chats within the same agent must not reload the sidebar roster")
    }

    private func sidebarRosterRequests(_ fixture: URL) async throws -> Int {
        let state = try await self.fixtureState(fixture)
        return state.requests.filter { $0.method == "sessions.list" && $0.includeDerivedTitles == true }.count
    }

    private func launchConnectedChat() async throws -> (XCUIApplication, URL) {
        let environment = ProcessInfo.processInfo.environment
        try XCTSkipUnless(
            environment["OPENCLAW_IOS_ATTENTION_FIXTURE_URL"] != nil,
            "Requires an isolated synthetic Gateway")
        let fixture = try XCTUnwrap(environment["OPENCLAW_IOS_ATTENTION_FIXTURE_URL"].flatMap(URL.init(string:)))
        let setupCode = try XCTUnwrap(environment["OPENCLAW_IOS_LIVE_SETUP_CODE"])
        continueAfterFailure = false
        try await self.changeFixture(fixture, path: "reset")
        let app = XCUIApplication()
        app.launchArguments = [
            "--openclaw-reset-onboarding", "--openclaw-initial-tab", "chat",
            "--openclaw-initial-destination", "chat", "-AppleLanguages", "(en)",
        ]
        app.launch()
        submitGatewaySetupLink(in: app) { $0.typeText(setupCode) }
        XCTAssertTrue(app.staticTexts["Your research workspace is ready."].waitForExistence(timeout: 60))
        return (app, fixture)
    }

    func testSessionActivityFiltersFollowNativeRequestAndRunUpdates() async throws {
        let (app, fixture) = try await self.launchConnectedChat()
        defer { app.terminate() }
        let sessions = app.buttons["RootTabs.Sidebar.Destination.sessions"]
        if !sessions.exists {
            let sidebar = app.buttons["RootTabs.Sidebar.Show"]
            XCTAssertTrue(sidebar.waitForExistence(timeout: 5), app.debugDescription)
            sidebar.tap()
        }
        XCTAssertTrue(sessions.waitForExistence(timeout: 10))
        for _ in 0..<5 where !sessions.isHittable {
            app.swipeUp()
        }
        XCTAssertTrue(sessions.isHittable)
        sessions.tap()
        XCTAssertTrue(app.buttons["Sessions.StatusScope"].waitForExistence(timeout: 15))
        self.capture(app, named: "sessions-filter-entry")
        let all = app.buttons["Sessions.Activity.all"]
        let needsYou = app.buttons["Sessions.Activity.needsYou"]
        let working = app.buttons["Sessions.Activity.working"]
        XCTAssertTrue(all.waitForExistence(timeout: 10), "Session filters must be discoverable")
        self.waitForCount(all, count: "4")
        self.waitForCount(needsYou, count: "1")
        self.waitForCount(working, count: "1")
        for filter in [all, needsYou, working] {
            XCTAssertGreaterThanOrEqual(filter.frame.height, 44)
            XCTAssertTrue(app.frame.contains(filter.frame))
        }
        self.tapActivityFilter(needsYou)
        XCTAssertTrue(app.buttons["SessionDashboard.Session.agent:main:attention-review"].waitForExistence(timeout: 5))
        XCTAssertFalse(app.buttons["SessionDashboard.Session.agent:main:snooze-active"].exists)
        self.capture(app, named: "sessions-needs-you")
        self.tapActivityFilter(working)
        XCTAssertTrue(app.buttons["SessionDashboard.Session.agent:main:attention-review"].waitForExistence(timeout: 5))
        self.capture(app, named: "sessions-working")
        try await self.changeFixture(fixture, path: "work/finish")
        self.waitForCount(working, count: "0")
        XCTAssertTrue(app.staticTexts["No sessions working"].waitForExistence(timeout: 5))
        self.waitForCount(needsYou, count: "1")
        self.tapActivityFilter(all)
        self.waitForCount(all, count: "4")
        self.tapActivityFilter(needsYou)
        try await self.changeFixture(fixture, path: "questions/answer")
        try await self.changeFixture(fixture, path: "approvals/cancel")
        self.waitForCount(needsYou, count: "0")
        XCTAssertTrue(app.staticTexts["No sessions need you"].waitForExistence(timeout: 5))
        self.capture(app, named: "sessions-cleared")
    }

    private func tapActivityFilter(_ filter: XCUIElement) {
        // AX hit-point lookup fails here and for the existing status picker on this simulator.
        // Exercise a screen touch at the rendered target instead of AX activation.
        filter.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5)).tap()
        XCTAssertTrue(filter.isSelected)
    }

    private func waitForCount(_ element: XCUIElement, count: String) {
        let expected = XCTNSPredicateExpectation(
            predicate: NSPredicate(format: "value == %@", count), object: element)
        XCTAssertEqual(XCTWaiter.wait(for: [expected], timeout: 15), .completed)
    }

    private func openSidebar(_ app: XCUIApplication) {
        let home = app.buttons["RootTabs.Sidebar.Destination.chat"]
        if !home.exists {
            let show = app.buttons["RootTabs.Sidebar.Show"]
            XCTAssertTrue(show.waitForExistence(timeout: 5))
            show.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5)).tap()
        }
        XCTAssertTrue(home.waitForExistence(timeout: 10))
    }

    private func dismissPopover(_ app: XCUIApplication) {
        app.coordinate(withNormalizedOffset: CGVector(dx: 0.94, dy: 0.88)).tap()
        XCTAssertTrue(app.staticTexts["Waiting for answer"].waitForNonExistence(timeout: 5))
        XCTAssertTrue(app.staticTexts["Waiting for approval"].waitForNonExistence(timeout: 5))
    }

    private func changeFixture(_ fixture: URL, path: String) async throws {
        var request = URLRequest(url: fixture.appendingPathComponent(path))
        request.httpMethod = "POST"
        let (_, response) = try await URLSession.shared.data(for: request)
        XCTAssertEqual((response as? HTTPURLResponse)?.statusCode, 200)
    }

    private func historyRequests(_ fixture: URL) async throws -> [String] {
        let state = try await self.fixtureState(fixture)
        return state.requests.filter { $0.method == "chat.history" }.compactMap(\.sessionKey)
    }

    private func fixtureState(_ fixture: URL) async throws -> FixtureState {
        let (data, _) = try await URLSession.shared.data(from: fixture)
        return try JSONDecoder().decode(FixtureState.self, from: data)
    }

    private func approvalReadbackCount(_ fixture: URL, id: String) async throws -> Int {
        let state = try await self.fixtureState(fixture)
        return state.requests.filter { $0.method == "approval.get" && $0.id == id }.count
    }

    private func waitForApprovalReadback(_ fixture: URL, id: String, after priorCount: Int) async throws {
        let deadline = ContinuousClock().now + .seconds(10)
        while ContinuousClock().now < deadline {
            if try await self.approvalReadbackCount(fixture, id: id) > priorCount { return }
            try await Task.sleep(for: .milliseconds(100))
        }
        XCTFail("Native approval owner did not read the fixture's terminal record")
    }

    private func capture(_ app: XCUIApplication, named name: String) {
        let captured = app.screenshot()
        let output = FileManager.default.temporaryDirectory.appendingPathComponent("apple-ios-\(name).png")
        do {
            try captured.pngRepresentation.write(to: output)
            print("Sidebar attention screenshot: \(output.path)")
        } catch {
            XCTFail("Could not save sidebar screenshot: \(error)")
        }
        let screenshot = XCTAttachment(screenshot: captured)
        screenshot.name = "apple-ios-\(name)"
        screenshot.lifetime = .keepAlways
        add(screenshot)
        let hierarchy = XCTAttachment(string: app.debugDescription)
        hierarchy.name = "apple-ios-\(name)-hierarchy"
        hierarchy.lifetime = .keepAlways
        add(hierarchy)
    }

    private struct FixtureState: Decodable {
        struct Request: Decodable {
            let method: String
            let includeDerivedTitles: Bool?
            let sessionKey: String?
            let id: String?
        }

        let requests: [Request]
    }
}
