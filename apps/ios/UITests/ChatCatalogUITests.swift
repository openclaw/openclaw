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
        // Search reaches every provider's models without opening each provider.
        let search = app.searchFields.firstMatch
        XCTAssertTrue(search.waitForExistence(timeout: 10), app.debugDescription)
        search.tap()
        search.typeText("fixture")
        let unknownRow = app.buttons.matching(NSPredicate(
            format: "identifier BEGINSWITH %@", "chat-model-picker-model-catalog-proof/fixture")).firstMatch
        XCTAssertTrue(unknownRow.waitForExistence(timeout: 10), app.debugDescription)
        XCTAssertTrue(unknownRow.isEnabled)
        let authRequiredRow = app.buttons.matching(NSPredicate(
            format: "identifier BEGINSWITH %@", "chat-model-picker-model-anthropic/claude-fixture")).firstMatch
        XCTAssertTrue(authRequiredRow.waitForExistence(timeout: 10))
        XCTAssertFalse(authRequiredRow.isEnabled)
        search.buttons["Clear text"].tap()
        search.typeText(model.id)
        let modelRow = app.buttons["chat-model-picker-model-\(model.provider)/\(model.id)"]
        XCTAssertTrue(modelRow.waitForExistence(timeout: 10), app.debugDescription)
        self.capture(app, named: "published-model-picker")
        modelRow.tap()
        let effort = app.buttons["chat-composer-inline-effort"]
        XCTAssertTrue(effort.waitForExistence(timeout: 10))
        XCTAssertTrue(self.waitUntilEnabled(effort))
        effort.tap()
        let bar = app.descendants(matching: .any)["chat-effort-bar"]
        XCTAssertTrue(bar.waitForExistence(timeout: 5), app.debugDescription)
        self.capture(app, named: "published-fast-unavailable")
        XCTAssertFalse(app.buttons["Fast"].exists, "Fast must follow this model's published supportsFastMode=false")
        if model.thinkingLevels.count > 1 {
            XCTAssertTrue(app.descendants(matching: .any)["chat-effort-bar-slider"].exists, app.debugDescription)
        }
        XCTAssertFalse(app.buttons.matching(NSPredicate(format: "label ENDSWITH %@", "(override)")).firstMatch.exists)
        self.capture(app, named: "published-thinking-choices")
        app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.2)).tap()
        modelPicker.tap()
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
        XCTAssertTrue(opened.buttons["chat-model-picker-model-fixture/custom"].waitForExistence(timeout: 3))
        XCTAssertTrue(opened.buttons["chat-model-picker-model-fixture/primary"].waitForNonExistence(timeout: 3))
        self.assertNoPolicySelection(in: opened, failureID: "guest-model-policy:null:default-absent")
        self.capture(app, named: "guest-model-null-actions")

        _ = try await self.policyRequest(fixtureURL, path: "hold", method: "POST")
        let held = try await self.policyRequest(fixtureURL, path: "await-catalog")
        XCTAssertGreaterThan(held.heldReads, 0, "The real app must request the invalidated catalog")
        let openedChoices = opened.buttons.matching(NSPredicate(
            format: "identifier BEGINSWITH %@", "chat-model-picker-model-"))
        XCTAssertTrue(
            openedChoices.firstMatch.waitForNonExistence(timeout: 3),
            "guest-model-policy:held:open-choices-retired")
        XCTAssertFalse(
            opened.buttons["chat-model-picker-model-fixture/custom"].exists,
            "guest-model-policy:held:open-choice-retired")
        self.assertNoPolicySelection(in: opened, failureID: "guest-model-policy:held:default-absent")
        self.capture(app, named: "guest-model-held-actions")

        let failed = try await self.policyRequest(fixtureURL, path: "fail", method: "POST")
        XCTAssertTrue(failed.reads.contains { $0.phase == "held" && $0.outcome == "failed" })
        self.dismissPolicyModels(app)
        // The failure lives in the model sheet; nothing is drawn under the composer card.
        let inlineLoadError = app.staticTexts["Couldn’t load models."]
        XCTAssertFalse(inlineLoadError.waitForExistence(timeout: 3))
        self.assertGuestInlineModel(
            inlineModel,
            app: app,
            value: "excluded",
            hasChoices: false,
            failureID: "guest-model-policy:failed:current-selection")
        XCTAssertEqual(input.value as? String, draft)
        XCTAssertTrue(history.exists)
        self.capture(app, named: "guest-model-failed-inline")
        let failedMenu = self.openPolicyModels(app)
        XCTAssertEqual(
            failedMenu.buttons.matching(NSPredicate(
                format: "identifier BEGINSWITH %@", "chat-model-picker-model-")).count,
            0,
            "guest-model-policy:failed:choices-retired")
        self.assertNoPolicySelection(in: failedMenu, failureID: "guest-model-policy:failed:default-absent")
        self.capture(app, named: "guest-model-failed-actions")
        self.dismissPolicyModels(app)

        _ = try await self.policyRequest(fixtureURL, path: "recover", method: "POST")
        let recovered = try await self.policyRequest(fixtureURL, path: "await-catalog")
        self.assertGuestInlineModel(
            inlineModel, app: app, value: "primary", failureID: "guest-model-policy:recovered:current-selection")
        XCTAssertTrue(inlineLoadError.waitForNonExistence(timeout: 3))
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
        hasChoices: Bool = true,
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
        XCTAssertTrue(picker.buttons["chat-model-sign-in"].exists)
        let choices = picker.buttons.matching(NSPredicate(
            format: "identifier BEGINSWITH %@", "chat-model-picker-model-"))
        if hasChoices {
            XCTAssertGreaterThan(choices.count, 0, failureID)
        } else {
            XCTAssertEqual(choices.count, 0, failureID)
        }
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

    private func assertNoPolicySelection(in picker: XCUIElement, failureID: String) {
        let selected = picker.buttons.matching(NSPredicate(
            format: "identifier BEGINSWITH %@ AND selected == true", "chat-model-picker-model-"))
        XCTAssertEqual(selected.count, 0, failureID)
    }

    private func dismissPolicyModels(_ app: XCUIApplication) {
        let close = app.buttons["chat-model-picker-close"]
        XCTAssertTrue(close.waitForExistence(timeout: 3))
        close.tap()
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
