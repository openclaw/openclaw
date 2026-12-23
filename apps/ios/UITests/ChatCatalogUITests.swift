import UIKit
import XCTest

@MainActor
final class ChatCatalogUITests: XCTestCase {
    func testLiveCatalogControlsMatchPublishedModel() throws {
        let environment = ProcessInfo.processInfo.environment
        try XCTSkipUnless(environment["OPENCLAW_IOS_CATALOG_PROOF"] == "1", "Requires an isolated fixture Gateway")
        let setupCode = try XCTUnwrap(environment["OPENCLAW_IOS_LIVE_SETUP_CODE"])
        let catalogData = try XCTUnwrap(environment["OPENCLAW_IOS_CATALOG_ROW"]?.data(using: .utf8))
        let model = try JSONDecoder().decode(CatalogModel.self, from: catalogData)
        XCTAssertFalse(
            model.supportsFastMode,
            "Fixture must distinguish published applicability from provider inference")
        XCTAssertFalse(model.thinkingLevels.isEmpty)
        continueAfterFailure = false

        let app = XCUIApplication()
        defer { app.terminate() }
        self.launchCatalogApp(app, setupCode: setupCode)

        let modelPicker = app.buttons["chat-composer-inline-model"]
        XCTAssertTrue(modelPicker.waitForExistence(timeout: 30))
        XCTAssertTrue(self.waitUntilEnabled(modelPicker), app.debugDescription)
        modelPicker.tap()
        self.capture(app, named: "opened-model-menu")
        let more = app.buttons["chat-model-picker-more"]
        XCTAssertTrue(more.waitForExistence(timeout: 10), app.debugDescription)
        more.tap()
        app.buttons["chat-model-picker-all"].tap()
        let openSearch = app.buttons["chat-model-picker-search"]
        openSearch.tap()
        let search = app.textFields["chat-model-picker-query"]
        XCTAssertTrue(search.waitForExistence(timeout: 10), app.debugDescription)
        search.typeText("fixture")
        let unknownRow = app.buttons.matching(NSPredicate(
            format: "identifier BEGINSWITH %@", "chat-model-picker-model-catalog-proof/fixture")).firstMatch
        XCTAssertTrue(unknownRow.waitForExistence(timeout: 10), app.debugDescription)
        XCTAssertTrue(unknownRow.isEnabled)
        let authRequiredRow = app.buttons.matching(NSPredicate(
            format: "identifier BEGINSWITH %@", "chat-model-picker-model-anthropic/claude-fixture")).firstMatch
        XCTAssertTrue(authRequiredRow.waitForExistence(timeout: 10))
        XCTAssertFalse(authRequiredRow.isEnabled)
        app.buttons["chat-model-picker-close-search"].tap()
        openSearch.tap()
        search.typeText(model.id)
        let modelRow = app.buttons["chat-model-picker-model-\(model.provider)/\(model.id)"]
        XCTAssertTrue(modelRow.waitForExistence(timeout: 10), app.debugDescription)
        self.capture(app, named: "published-model-picker")
        modelRow.tap()
        XCTAssertTrue(search.waitForNonExistence(timeout: 5))
        XCTAssertTrue(more.waitForExistence(timeout: 5))
        XCTAssertTrue(app.staticTexts["chat-effort-bar-level"].waitForExistence(timeout: 5))
        self.capture(app, named: "published-fast-unavailable")
        XCTAssertFalse(
            app.buttons["chat-model-picker-speed"].exists,
            "Fast must follow this model's published supportsFastMode=false")
        if model.thinkingLevels.count > 1 {
            XCTAssertTrue(app.descendants(matching: .any)["chat-effort-bar-slider"].exists, app.debugDescription)
        }
        XCTAssertFalse(app.buttons.matching(NSPredicate(format: "label ENDSWITH %@", "(override)")).firstMatch.exists)
        self.capture(app, named: "published-thinking-choices")
        more.tap()
        let modelSignIn = app.buttons["chat-model-sign-in"]
        XCTAssertTrue(modelSignIn.waitForExistence(timeout: 5))
        modelSignIn.tap()
        // Provider accounts lists the provider; its page holds the sign-in options.
        let provider = app.buttons["model-auth-provider-catalog-proof"]
        XCTAssertTrue(provider.waitForExistence(timeout: 15), app.debugDescription)
        provider.tap()
        let signIn = app.buttons["Catalog fixture sign-in"]
        XCTAssertTrue(signIn.waitForExistence(timeout: 15))
        signIn.tap()
        XCTAssertTrue(app.staticTexts["Provider sign-in"].waitForExistence(timeout: 15))
        app.buttons["Continue"].tap()
        XCTAssertTrue(app.staticTexts["CATALOG-1234"].waitForExistence(timeout: 15))
        XCTAssertTrue(app.descendants(matching: .any)["model-auth-external-url"].exists)
        XCTAssertFalse(app.staticTexts["Sign-in finished."].exists)
        self.capture(app, named: "published-device-code")
        app.buttons["Continue"].tap()
        let confirm = app.switches["Confirm"]
        XCTAssertTrue(confirm.waitForExistence(timeout: 10))
        confirm.tap()
        app.buttons["Continue"].tap()
        // Signed in: the options move under "Sign-in options", with no banner.
        XCTAssertTrue(app.staticTexts["Sign-in options"].waitForExistence(timeout: 20), app.debugDescription)
        self.capture(app, named: "published-auth-state")
        let evidence = XCTAttachment(data: catalogData, uniformTypeIdentifier: "public.json")
        evidence.name = "gateway-published-model"
        evidence.lifetime = .keepAlways
        self.add(evidence)
    }

    func testGuestModelPolicyRetiresOpenChoices() async throws {
        let environment = ProcessInfo.processInfo.environment
        try XCTSkipUnless(
            environment["OPENCLAW_IOS_GUEST_MODEL_POLICY_PROOF"] == "1",
            "Requires the isolated shell Gateway with --guest-model-policy")
        let setupCode = try XCTUnwrap(environment["OPENCLAW_IOS_LIVE_SETUP_CODE"])
        let fixtureURL = try XCTUnwrap(
            environment["OPENCLAW_IOS_MODEL_POLICY_FIXTURE_URL"].flatMap(URL.init(string:)))
        guard fixtureURL.scheme == "http", fixtureURL.host == "127.0.0.1" else {
            XCTFail("Guest model proof requires the owned loopback fixture")
            return
        }
        // The same assertions run on the true pre-fix app. Keep capturing later
        // states after its expected policy failures; do not turn them into passes.
        continueAfterFailure = true
        let app = XCUIApplication()
        defer { app.terminate() }
        self.launchCatalogApp(app, setupCode: setupCode)

        let inlineModel = app.buttons["chat-composer-inline-model"]
        XCTAssertTrue(inlineModel.waitForExistence(timeout: 30))
        let initial = try await self.policyRequest(fixtureURL, path: "await-catalog")
        XCTAssertFalse(initial.operatorGrants.isEmpty)
        for grant in initial.operatorGrants {
            XCTAssertEqual(grant, ["operator.sessions.write"])
        }
        XCTAssertEqual(initial.savedModel, "fixture/excluded")
        let history = app.staticTexts.matching(NSPredicate(
            format: "label CONTAINS %@", initial.historyText)).firstMatch
        XCTAssertTrue(history.waitForExistence(timeout: 8))
        let draft = "Unsent Guest policy draft."
        let input = app.descendants(matching: .any)["chat-message-input"]
        XCTAssertTrue(input.waitForExistence(timeout: 8))
        input.typeText(draft)
        app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.2)).tap()
        XCTAssertTrue(app.keyboards.firstMatch.waitForNonExistence(timeout: 3))

        self.assertGuestInlineModel(
            inlineModel, app: app, value: "primary", failureID: "guest-model-policy:permitted:current-selection")
        self.capture(app, named: "guest-model-permitted-inline")
        let permitted = self.openPolicyModels(app)
        XCTAssertTrue(permitted.buttons["chat-model-picker-model-fixture/primary"].exists)
        XCTAssertFalse(permitted.buttons["chat-model-picker-model-fixture/excluded"].exists)
        let defaultRow = permitted.buttons["chat-model-picker-model-fixture/primary"]
        XCTAssertTrue(defaultRow.exists, "guest-model-policy:permitted:approved-default")
        if defaultRow.exists {
            XCTAssertTrue(defaultRow.isSelected)
        }
        self.capture(app, named: "guest-model-permitted-actions")
        self.dismissPolicyModels(app)

        _ = try await self.policyRequest(fixtureURL, path: "null", method: "POST")
        _ = try await self.policyRequest(fixtureURL, path: "await-catalog")
        self.assertGuestInlineModel(
            inlineModel, app: app, value: "excluded", failureID: "guest-model-policy:null:current-selection")
        self.capture(app, named: "guest-model-null-inline")
        let opened = self.openPolicyModels(app)
        self.assertGuestCustomChoice(in: opened, failureID: "guest-model-policy:null:custom-only")
        self.capture(app, named: "guest-model-null-actions")

        _ = try await self.policyRequest(fixtureURL, path: "hold", method: "POST")
        let held = try await self.policyRequest(fixtureURL, path: "await-catalog")
        XCTAssertGreaterThan(held.heldReads, 0, "The real app must request the invalidated catalog")
        self.assertGuestCustomChoice(in: opened, failureID: "guest-model-policy:held:cached-custom")
        self.capture(app, named: "guest-model-held-actions")

        let failed = try await self.policyRequest(fixtureURL, path: "fail", method: "POST")
        XCTAssertTrue(failed.reads.contains { $0.phase == "held" && $0.outcome == "failed" })
        // Observe the failure in the same open sheet before reopening can reload the cache.
        let catalogLoadError = app.staticTexts["Couldn’t load models."]
        XCTAssertFalse(catalogLoadError.waitForExistence(timeout: 3))
        self.assertGuestCustomChoice(in: opened, failureID: "guest-model-policy:failed:open-cached-custom")
        self.capture(app, named: "guest-model-failed-open-actions")
        self.dismissPolicyModels(app)
        XCTAssertFalse(catalogLoadError.exists)
        self.assertGuestInlineModel(
            inlineModel,
            app: app,
            value: "excluded",
            failureID: "guest-model-policy:failed:current-selection")
        XCTAssertEqual(input.value as? String, draft)
        XCTAssertTrue(history.exists)
        self.capture(app, named: "guest-model-failed-inline")
        let failedMenu = self.openPolicyModels(app)
        self.assertGuestCustomChoice(in: failedMenu, failureID: "guest-model-policy:failed:cached-custom")
        self.capture(app, named: "guest-model-failed-actions")
        self.dismissPolicyModels(app)

        _ = try await self.policyRequest(fixtureURL, path: "recover", method: "POST")
        let recovered = try await self.policyRequest(fixtureURL, path: "await-catalog")
        self.assertGuestInlineModel(
            inlineModel, app: app, value: "primary", failureID: "guest-model-policy:recovered:current-selection")
        XCTAssertTrue(catalogLoadError.waitForNonExistence(timeout: 3))
        XCTAssertEqual(input.value as? String, draft)
        XCTAssertTrue(history.exists)
        XCTAssertEqual(recovered.savedModel, initial.savedModel)
        XCTAssertEqual(recovered.historyText, initial.historyText)
        XCTAssertGreaterThan(recovered.historyReads, 0)
        XCTAssertEqual(recovered.patchCount, 0, "Projection and invalidation must not rewrite the saved session")
        XCTAssertTrue(recovered.events.allSatisfy { $0.delivered > 0 })
        self.capture(app, named: "guest-model-recovered-inline")
        let finalMenu = self.openPolicyModels(app)
        XCTAssertTrue(
            finalMenu.buttons["chat-model-picker-model-fixture/primary"].isSelected,
            "guest-model-policy:recovered:approved-default")
        XCTAssertTrue(finalMenu.buttons["chat-model-picker-model-fixture/fallback"].exists)
        XCTAssertFalse(finalMenu.buttons["chat-model-picker-model-fixture/custom"].exists)
        XCTAssertFalse(finalMenu.buttons["chat-model-picker-model-fixture/excluded"].exists)
        self.capture(app, named: "guest-model-recovered-actions")
    }

    private func launchCatalogApp(_ app: XCUIApplication, setupCode: String) {
        app.launchArguments = [
            "--openclaw-reset-onboarding", "--openclaw-initial-tab", "chat",
            "--openclaw-initial-destination", "chat", "-AppleLanguages", "(en)",
        ]
        app.launch()
        submitGatewaySetupLink(in: app) { $0.typeText(setupCode) }
        XCTAssertTrue(app.buttons["RootTabs.Sidebar.Show"].wait(for: \.isHittable, toEqual: true, timeout: 60))
        let input = app.descendants(matching: .any)["chat-message-input"]
        XCTAssertTrue(input.waitForExistence(timeout: 10))
        input.tap()
    }

    private func assertGuestInlineModel(
        _ element: XCUIElement,
        app: XCUIApplication,
        value: String,
        failureID: String)
    {
        if !element.isHittable { app.descendants(matching: .any)["chat-message-input"].tap() }
        let expectation = XCTNSPredicateExpectation(
            predicate: NSPredicate(format: "value == %@", value),
            object: element)
        XCTAssertEqual(XCTWaiter.wait(for: [expectation], timeout: 3), .completed, failureID)
        XCTAssertTrue(element.isEnabled)
        element.tap()
        let picker = app.descendants(matching: .any)["chat-model-picker"].firstMatch
        XCTAssertTrue(picker.waitForExistence(timeout: 5))
        picker.buttons["chat-model-picker-more"].tap()
        XCTAssertTrue(app.buttons["chat-model-sign-in"].waitForExistence(timeout: 3))
        app.buttons["chat-model-picker-all"].tap()
        let choices = picker.buttons.matching(NSPredicate(
            format: "identifier BEGINSWITH %@", "chat-model-picker-model-"))
        XCTAssertGreaterThan(choices.count, 0, failureID)
        for choice in choices.allElementsBoundByIndex {
            XCTAssertFalse(choice.isEnabled, failureID)
        }
        self.dismissPolicyModels(app)
    }

    private func openPolicyModels(_ app: XCUIApplication) -> XCUIElement {
        let model = app.buttons["chat-composer-inline-model"]
        if !model.isHittable { app.descendants(matching: .any)["chat-message-input"].tap() }
        XCTAssertTrue(model.waitForExistence(timeout: 5))
        model.tap()
        let picker = app.descendants(matching: .any)["chat-model-picker"].firstMatch
        XCTAssertTrue(picker.waitForExistence(timeout: 5))
        return picker
    }

    private func assertGuestCustomChoice(in picker: XCUIElement, failureID: String) {
        let choices = picker.buttons.matching(NSPredicate(
            format: "identifier BEGINSWITH %@", "chat-model-picker-model-"))
        let custom = picker.buttons["chat-model-picker-model-fixture/custom"]
        XCTAssertTrue(custom.waitForExistence(timeout: 5), failureID)
        let settled = XCTNSPredicateExpectation(predicate: NSPredicate(format: "count == 1"), object: choices)
        XCTAssertEqual(XCTWaiter.wait(for: [settled], timeout: 5), .completed, failureID)
        XCTAssertEqual(
            choices.allElementsBoundByIndex.map(\.identifier),
            ["chat-model-picker-model-fixture/custom"],
            failureID)
        XCTAssertFalse(choices.firstMatch.isEnabled, failureID)
        XCTAssertFalse(choices.firstMatch.isSelected, failureID)
    }

    private func dismissPolicyModels(_ app: XCUIApplication) {
        let picker = app.descendants(matching: .any)["chat-model-picker"].firstMatch
        picker.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.015)).press(
            forDuration: 0.1,
            thenDragTo: app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.98)))
        XCTAssertTrue(app.descendants(matching: .any)["chat-model-picker"].waitForNonExistence(timeout: 3))
    }

    private func policyRequest(
        _ baseURL: URL,
        path: String,
        method: String = "GET") async throws -> GuestPolicyState
    {
        let url = baseURL.appendingPathComponent("model-policy").appendingPathComponent(path)
        var request = URLRequest(url: url)
        request.httpMethod = method
        request.timeoutInterval = 3
        let (data, response) = try await URLSession.shared.data(for: request)
        let evidence = XCTAttachment(data: data, uniformTypeIdentifier: "public.json")
        evidence.name = "guest-model-wire-\(path)"
        evidence.lifetime = .keepAlways
        self.add(evidence)
        XCTAssertEqual((response as? HTTPURLResponse)?.statusCode, 200)
        return try JSONDecoder().decode(GuestPolicyState.self, from: data)
    }

    private func waitUntilEnabled(_ element: XCUIElement) -> Bool {
        let expectation = XCTNSPredicateExpectation(predicate: NSPredicate(format: "enabled == true"), object: element)
        return XCTWaiter.wait(for: [expectation], timeout: 15) == .completed
    }

    private func capture(_ app: XCUIApplication, named name: String) {
        let screenshot = XCTAttachment(screenshot: app.screenshot())
        screenshot.name = name
        screenshot.lifetime = .keepAlways
        self.add(screenshot)
    }

    private struct CatalogModel: Decodable {
        let id: String
        let provider: String
        let supportsFastMode: Bool
        let thinkingLevels: [ThinkingLevel]
    }

    private struct ThinkingLevel: Decodable {
        let label: String
    }

    private struct GuestPolicyState: Decodable {
        struct Read: Decodable {
            let phase: String
            let outcome: String
        }

        struct Event: Decodable {
            let delivered: Int
        }

        let operatorGrants: [[String]]
        let reads: [Read]
        let heldReads: Int
        let patchCount: Int
        let events: [Event]
        let savedModel: String
        let historyText: String
        let historyReads: Int
    }
}
