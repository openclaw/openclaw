import XCTest

@MainActor
final class BootstrapSetupFailureUITests: XCTestCase {
    func testOnboardingPreservesFailedBootstrapSetupForRetry() throws {
        try self.assertBootstrapRefusal(inSettings: false)
    }

    func testSettingsPreservesFailedBootstrapSetupForRetry() throws {
        try self.assertBootstrapRefusal(inSettings: true)
    }

    private func assertBootstrapRefusal(inSettings: Bool) throws {
        self.continueAfterFailure = false
        XCUIDevice.shared.orientation = .portrait
        self.addUIInterruptionMonitor(withDescription: "Local network access") { alert in
            let allow = alert.buttons["Allow"].firstMatch
            guard allow.exists else { return false }
            allow.tap()
            return true
        }
        let app = XCUIApplication()
        defer { app.terminate() }
        app.launchArguments += [
            "--openclaw-reset-onboarding",
            "-AppleLanguages", "(en)",
            "-AppleLocale", "en_US",
            "-node.instanceId", "bootstrap-refusal-\(UUID().uuidString)",
            // The argument domain survives launch reset. A malformed legacy queue must
            // refuse replacement rather than lose potentially recoverable Watch messages.
            "-watch.chat.command.queue.v1", "malformed-legacy-queue",
        ]
        if inSettings {
            app.launchArguments += [
                "--openclaw-initial-destination", "gateway",
                "-gateway.onboardingComplete", "YES",
                "-gateway.hasConnectedOnce", "YES",
                "-onboarding.completed", "YES",
                "-onboarding.quickSetupDismissed", "YES",
            ]
        }
        app.launch()
        if !inSettings {
            let continueButton = app.buttons["Continue"]
            XCTAssertTrue(continueButton.waitForExistence(timeout: 8))
            continueButton.tap()
            let manual = app.buttons["Connect Manually"]
            XCTAssertTrue(manual.waitForExistence(timeout: 8))
            manual.tap()
        }

        let setup: XCUIElement
        let originalManualEndpoint: (host: String, port: String)
        if inSettings {
            originalManualEndpoint = try self.settingsManualEndpoint(in: app)
            setup = self.openSettingsPairingCode(in: app)
        } else {
            setup = app.textFields["Enter setup code"]
            XCTAssertTrue(setup.waitForExistence(timeout: 8))
            let home = app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", "Home Network")).firstMatch
            for _ in 0..<12 where !home.isHittable {
                app.swipeUp()
            }
            XCTAssertTrue(home.exists)
            XCTAssertTrue(home.isHittable)
            home.tap()
            self.continueOnboarding(in: app)
            originalManualEndpoint = try self.manualEndpoint(in: app)
            let back = app.buttons["BackButton"]
            XCTAssertTrue(back.isHittable)
            back.tap()
            for _ in 0..<12 where !setup.isHittable {
                app.swipeDown()
            }
        }
        XCTAssertTrue(setup.exists)
        XCTAssertTrue(setup.isHittable)
        setup.tap()
        if inSettings {
            XCTAssertTrue(app.keyboards.firstMatch.waitForExistence(timeout: 3))
        }
        let code = #"{"url":"wss://bootstrap-refusal.invalid:443","bootstrapToken":"test-bootstrap-refusal"}"#
        setup.typeText(code)
        let entered = try XCTUnwrap(setup.value as? String)
        if inSettings {
            // The pairing sheet masks the code. A refusal below also verifies that it parsed.
            XCTAssertEqual(entered.count, code.count, "BOOTSTRAP_SETUP_INPUT_NOT_ENTERED")
        } else {
            XCTAssertEqual(entered, code, "BOOTSTRAP_SETUP_INPUT_NOT_ENTERED")
        }
        if !inSettings {
            app.buttons["Dismiss Keyboard"].tap()
        }
        let connect = app.buttons[inSettings ? "Connect" : "Apply"].firstMatch
        XCTAssertTrue(connect.isEnabled)
        connect.tap()

        let failure = inSettings
            ? "Could not remove offline data for this gateway"
            : "Could not safely replace the gateway's offline data. Try again."
        let failureVisible = app.staticTexts[failure].firstMatch.waitForExistence(timeout: 8)
        let capture = XCTAttachment(screenshot: app.screenshot())
        capture.name = inSettings ? "bootstrap-refusal-settings" : "bootstrap-refusal-onboarding"
        capture.lifetime = .keepAlways
        self.add(capture)
        XCTAssertTrue(failureVisible, "BOOTSTRAP_REFUSAL_NOT_PRESERVED")
        // A refused setup must remain editable; the old flow cleared this field
        // and continued into trust/connection after the preparation returned false.
        let retained = try XCTUnwrap(setup.value as? String)
        if inSettings {
            XCTAssertEqual(retained.count, entered.count, "BOOTSTRAP_SETUP_CODE_LOST")
        } else {
            XCTAssertEqual(retained, code, "BOOTSTRAP_SETUP_CODE_LOST")
        }
        XCTAssertTrue(connect.wait(for: \.isEnabled, toEqual: true, timeout: 5))
        let invalidMessage = inSettings
            ? "This setup code isn’t valid, or it uses an insecure ws:// address."
            : "Setup code not recognized or uses an insecure ws:// gateway URL."
        let invalid = app.staticTexts[invalidMessage].firstMatch
        // Replace only the closing brace. Both inputs have the same masked length.
        func replaceLastCharacter(with character: String) throws {
            setup.tap()
            setup.typeKey(.rightArrow, modifierFlags: .command)
            setup.typeText(XCUIKeyboardKey.delete.rawValue + character)
            let edited = try XCTUnwrap(setup.value as? String)
            XCTAssertEqual(edited.count, code.count)
            if !inSettings {
                XCTAssertEqual(edited, String(code.dropLast()) + character)
                app.buttons["Dismiss Keyboard"].tap()
            }
            connect.tap()
        }
        try replaceLastCharacter(with: "!")
        XCTAssertTrue(invalid.waitForExistence(timeout: 8))
        try replaceLastCharacter(with: "}")
        XCTAssertTrue(invalid.waitForNonExistence(timeout: 8))
        XCTAssertTrue(app.staticTexts[failure].firstMatch.waitForExistence(timeout: 8))
        XCTAssertFalse(app.alerts["Trust this gateway?"].exists)
        let refused: (host: String, port: String)
        if inSettings {
            app.navigationBars["Pair Gateway"].buttons["Close"].tap()
            refused = try self.settingsManualEndpoint(in: app)
        } else {
            self.continueOnboarding(in: app)
            refused = try self.manualEndpoint(in: app)
        }
        XCTAssertEqual(refused.host, originalManualEndpoint.host, "BOOTSTRAP_MANUAL_HOST_CHANGED")
        XCTAssertEqual(refused.port, originalManualEndpoint.port, "BOOTSTRAP_MANUAL_PORT_CHANGED")
    }

    private func settingsManualEndpoint(in app: XCUIApplication) throws -> (host: String, port: String) {
        let details = app.buttons["Connection details"]
        XCTAssertTrue(details.waitForExistence(timeout: 8))
        details.tap()
        let endpoint = try self.manualEndpoint(in: app)
        app.navigationBars["Connection details"].buttons["BackButton"].tap()
        return endpoint
    }

    private func openSettingsPairingCode(in app: XCUIApplication) -> XCUIElement {
        let pair = app.buttons["SettingsHub.PairGateway"]
        XCTAssertTrue(pair.waitForExistence(timeout: 8))
        pair.tap()
        let springboard = XCUIApplication(bundleIdentifier: "com.apple.springboard")
        let camera = springboard.alerts.containing(NSPredicate(format: "label CONTAINS[c] %@", "camera")).firstMatch
        if camera.waitForExistence(timeout: 4) {
            camera.buttons.matching(NSPredicate(format: "label IN %@", ["Don’t Allow", "Don't Allow"])).firstMatch.tap()
        }
        // The scanner can hand off to the code form while the sheet is appearing.
        // Tapping either the paste button or the secure field gets us to code entry.
        let entry = app.descendants(matching: .any).matching(NSPredicate(
            format: "identifier == %@ OR (elementType == %d AND label == %@)",
            "SettingsHub.SetupCode",
            XCUIElement.ElementType.button.rawValue,
            "Paste setup code")).firstMatch
        XCTAssertTrue(entry.wait(for: \.isHittable, toEqual: true, timeout: 8))
        entry.tap()
        let field = app.secureTextFields["SettingsHub.SetupCode"]
        XCTAssertTrue(field.wait(for: \.isHittable, toEqual: true, timeout: 8))
        return field
    }

    private func continueOnboarding(in app: XCUIApplication) {
        let next = app.buttons["Continue"]
        for _ in 0..<12 where !next.isHittable {
            app.swipeUp()
        }
        XCTAssertTrue(next.exists)
        XCTAssertTrue(next.isHittable)
        XCTAssertTrue(next.isEnabled)
        next.tap()
    }

    private func manualEndpoint(in app: XCUIApplication) throws -> (host: String, port: String) {
        let host = app.textFields["Host"]
        for _ in 0..<12 where !host.isHittable {
            app.swipeUp()
        }
        XCTAssertTrue(host.exists)
        XCTAssertTrue(host.isHittable)
        let hostValue = try XCTUnwrap(host.value as? String)
        let port = app.textFields["Port"]
        for _ in 0..<12 where !port.isHittable {
            app.swipeUp()
        }
        XCTAssertTrue(port.exists)
        XCTAssertTrue(port.isHittable)
        return try (hostValue, XCTUnwrap(port.value as? String))
    }
}
