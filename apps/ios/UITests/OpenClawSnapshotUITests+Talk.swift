import XCTest

/// Talk in the chat composer, on the fixture: no microphone, voice provider or Gateway behind it.
extension OpenClawSnapshotUITests {
    private func launchTalkFixture(_ state: String, live: Bool, extra: [String] = []) throws -> XCUIApplication {
        self.launchApp(
            for: ScreenshotTarget(initialTab: "chat", initialDestination: "chat", name: "chat-talk-\(state)"),
            additionalArguments: ["--openclaw-talk-fixture", state] + (live ? ["--openclaw-talk-fixture-live"] : []) +
                extra)
        return try XCTUnwrap(self.app)
    }

    func testTalkStartsInTheComposerAndEndsBackToIt() throws {
        let app = try self.launchTalkFixture("listening", live: false)
        let input = self.chatMessageInput(in: app)
        XCTAssertTrue(input.waitForExistence(timeout: 8))
        let surface = app.otherElements["chat-composer-surface"]
        let restingHeight = surface.frame.height
        let add = app.buttons["chat-attachment-picker"]
        let restingRows = (add.frame.minY, input.frame.minY)
        let talk = app.buttons["chat-realtime-control"].firstMatch
        XCTAssertEqual(talk.label, "Start voice conversation")
        XCTAssertFalse(app.buttons["chat-send-message"].exists)
        XCTAssertTrue(app.buttons["chat-dictation-control"].exists)
        talk.tap()

        let status = app.staticTexts["chat-talk-status"].firstMatch
        XCTAssertTrue(status.waitForExistence(timeout: 3))
        XCTAssertEqual(status.label, "Listening")
        let end = app.buttons["chat-end-talk"].firstMatch
        XCTAssertEqual(end.label, "End voice conversation")
        XCTAssertEqual(end.value as? String, "Listening")
        XCTAssertFalse(talk.exists)
        // One place says the state: no strip above the card or idle sign-in row under it.
        XCTAssertFalse(app.otherElements["chat-talk-activity"].exists)
        XCTAssertFalse(app.buttons["chat-model-sign-in"].exists)
        XCTAssertEqual(add.frame.minY, restingRows.0, accuracy: 1, "Talk keeps the card's height")
        XCTAssertEqual(input.frame.minY, restingRows.1, accuracy: 1)
        self.assertMinimumTouchTarget(app.buttons["chat-talk-microphone"].firstMatch)
        self.assertMinimumTouchTarget(end)
        self.attachScreenshot(named: "talk-listening")
        XCTAssertEqual(app.buttons["chat-camera-flip"].exists, UIDevice.current.userInterfaceIdiom != .phone)

        end.tap()
        XCTAssertTrue(status.waitForNonExistence(timeout: 3))
        XCTAssertTrue(input.waitForExistence(timeout: 3))
        XCTAssertEqual(talk.label, "Start voice conversation")
        XCTAssertEqual(surface.frame.height, restingHeight, accuracy: 1)

        app.buttons["chat-attachment-picker"].tap()
        XCTAssertTrue(app.buttons["chat-composer-add-camera"].waitForExistence(timeout: 3))
        self.attachScreenshot(named: "talk-ended-attachment-camera")
    }

    func testTalkKeepsSignInOneTapAwayWhenModelAuthFails() throws {
        let app = try self.launchTalkFixture(
            "listening",
            live: false,
            extra: [
                "--openclaw-selected-model-auth-failure-fixture",
                "--openclaw-model-sign-in-fixture", "ordinary",
            ])
        let talk = app.buttons["chat-realtime-control"].firstMatch
        XCTAssertTrue(talk.waitForExistence(timeout: 8))
        talk.tap()
        XCTAssertTrue(app.staticTexts["chat-talk-status"].firstMatch.waitForExistence(timeout: 3))
        XCTAssertTrue(app.staticTexts["Sign-in failed for this model"].waitForExistence(timeout: 3))
        // Talk hides the model chip; the status strip above the composer keeps Sign in, with no second row.
        XCTAssertFalse(app.buttons["chat-composer-inline-model"].exists)
        XCTAssertFalse(app.buttons["chat-model-sign-in"].exists)
        let signIn = app.buttons["Sign in again"]
        XCTAssertTrue(signIn.waitForExistence(timeout: 3))
        XCTAssertEqual(signIn.label, "Sign in again")
        self.attachScreenshot(named: "talk-model-auth-failed")
        signIn.tap()
        XCTAssertTrue(app.navigationBars["Provider accounts"].waitForExistence(timeout: 5), app.debugDescription)
    }

    func testTalkSaysEachStateInOnePlace() throws {
        let expected: [(String, String)] = [
            ("connecting", "Connecting…"),
            ("listening", "Listening"),
            ("hearing", "Listening"),
            ("thinking", "Waiting for a reply"),
            ("speaking", "Speaking"),
            ("muted", "Muted"),
            ("mic-off", "No mic access"),
            ("offline", "Offline"),
            ("failed", "Couldn’t get a reply"),
        ]
        for (state, label) in expected {
            let app = try self.launchTalkFixture(state, live: true)
            let status = app.staticTexts["chat-talk-status"].firstMatch
            XCTAssertTrue(status.waitForExistence(timeout: 8), state)
            XCTAssertEqual(status.label, label, state)
            let end = app.buttons["chat-end-talk"].firstMatch
            // Even when there is a call issue, hanging up is available without an inert Stop.
            XCTAssertEqual(end.label, "End voice conversation", state)
            XCTAssertTrue(end.isEnabled, state)
            XCTAssertFalse(app.buttons["chat-stop-response"].exists, state)
            XCTAssertEqual(app.buttons["chat-talk-open-settings"].exists, state == "mic-off", state)
            self.attachScreenshot(named: "talk-\(state)")
            app.terminate()
        }
    }

    func testTalkSeparatesStopFromEndCall() throws {
        let app = try self.launchTalkFixture("listening", live: true, extra: ["--openclaw-external-run-fixture"])
        let row = app.otherElements["chat-talk-row"]
        let end = row.buttons["End voice conversation"]
        let stop = app.buttons["chat-stop-response"].firstMatch
        XCTAssertTrue(row.waitForExistence(timeout: 8))
        XCTAssertTrue(stop.waitForExistence(timeout: 10))
        XCTAssertTrue(stop.wait(for: \.isEnabled, toEqual: true, timeout: 3))
        XCTAssertEqual(end.label, "End voice conversation")
        let primaryX = stop.frame.midX
        self.attachScreenshot(named: "talk-live-running")

        end.tap()
        XCTAssertTrue(row.waitForNonExistence(timeout: 3))
        let detachedStop = app.buttons["chat-stop-response"].firstMatch
        let start = app.buttons["chat-realtime-control"].firstMatch
        XCTAssertTrue(detachedStop.exists)
        XCTAssertTrue(detachedStop.wait(for: \.isEnabled, toEqual: true, timeout: 3))
        XCTAssertFalse(start.exists, "Do not offer Start Talk beside Stop while accepted work is running")
        XCTAssertFalse(app.buttons["End voice conversation"].exists)
        XCTAssertFalse(app.buttons["chat-send-message"].exists)
        XCTAssertEqual(detachedStop.frame.midX, primaryX, accuracy: 1)
        self.attachScreenshot(named: "talk-ended-running")

        detachedStop.tap()
        XCTAssertTrue(detachedStop.waitForNonExistence(timeout: 3))
        XCTAssertTrue(start.waitForExistence(timeout: 3))
        XCTAssertEqual(start.frame.midX, primaryX, accuracy: 1)
    }

    func testStopCancelsTheReplyWithoutEndingTalk() throws {
        let app = try self.launchTalkFixture("listening", live: true, extra: ["--openclaw-external-run-fixture"])
        let row = app.otherElements["chat-talk-row"]
        let end = row.buttons["chat-end-talk"]
        let stop = app.buttons["chat-stop-response"].firstMatch
        XCTAssertTrue(end.waitForExistence(timeout: 8))
        let endX = end.frame.midX
        XCTAssertTrue(stop.waitForExistence(timeout: 10))
        XCTAssertTrue(stop.wait(for: \.isEnabled, toEqual: true, timeout: 3))
        XCTAssertGreaterThan(end.frame.midX, app.staticTexts["chat-talk-status"].firstMatch.frame.midX)
        XCTAssertFalse(app.buttons["chat-realtime-control"].exists)
        XCTAssertFalse(app.buttons["chat-send-message"].exists)
        self.attachScreenshot(named: "talk-before-stop")
        stop.tap()
        XCTAssertTrue(stop.waitForNonExistence(timeout: 3))
        XCTAssertEqual(end.value as? String, "Listening")
        XCTAssertEqual(end.frame.midX, endX, accuracy: 1)
        self.attachScreenshot(named: "talk-live-idle")
        end.tap()
        XCTAssertTrue(row.waitForNonExistence(timeout: 3))
        XCTAssertTrue(app.buttons["chat-realtime-control"].waitForExistence(timeout: 3))
    }

    func testMuteReadsAsSelectedAndLeavesTalkOn() throws {
        let app = try self.launchTalkFixture("listening", live: true)
        let mute = app.buttons["chat-talk-microphone"].firstMatch
        XCTAssertTrue(mute.waitForExistence(timeout: 8))
        XCTAssertEqual(mute.label, "Mute")
        XCTAssertFalse(mute.isSelected)
        mute.tap()
        let status = app.staticTexts["chat-talk-status"].firstMatch
        self.waitForLabel("Muted", of: status)
        XCTAssertTrue(mute.isSelected)
        self.attachScreenshot(named: "talk-microphone-muted")
        mute.tap()
        self.waitForLabel("Listening", of: status)
        XCTAssertEqual(app.buttons["chat-end-talk"].firstMatch.label, "End voice conversation")
    }

    func testTalkOverADraftKeepsTheDraft() throws {
        // Talk turns on from outside the composer a few seconds after launch, over the draft typed here.
        let app = try self.launchTalkFixture(
            "listening",
            live: false,
            extra: ["--openclaw-talk-fixture-start-after", "12"])
        let input = self.chatMessageInput(in: app)
        XCTAssertTrue(input.waitForExistence(timeout: 8))
        input.tap()
        input.typeText("Keep this draft")
        let status = app.staticTexts["chat-talk-status"].firstMatch
        XCTAssertTrue(status.waitForExistence(timeout: 20))
        XCTAssertTrue(app.keyboards.firstMatch.waitForNonExistence(timeout: 5), "Talk puts the keyboard away")
        self.attachScreenshot(named: "talk-over-draft")
        app.otherElements["chat-talk-row"].buttons["chat-end-talk"].tap()
        XCTAssertTrue(status.waitForNonExistence(timeout: 3))
        self.waitForValue("Keep this draft", of: input)
        XCTAssertTrue(app.buttons["chat-send-message"].waitForExistence(timeout: 3))
    }

    func testTalkKeepsAudioRetryButNotPlay() throws {
        let app = try self.launchTalkFixture(
            "listening",
            live: false,
            extra: ["--openclaw-resource-tile-fixture", "--openclaw-talk-fixture-start-after", "14"])
        let play = app.buttons.matching(NSPredicate(format: "label == %@", "Play"))
        XCTAssertTrue(play.element(boundBy: 1).waitForExistence(timeout: 8))
        play.element(boundBy: 1).tap()
        let retry = app.buttons.matching(NSPredicate(format: "label CONTAINS %@", "Audio unavailable")).firstMatch
        XCTAssertTrue(retry.waitForExistence(timeout: 8))
        XCTAssertTrue(app.staticTexts["chat-talk-status"].firstMatch.waitForExistence(timeout: 25))
        let notice = app.staticTexts.matching(
            NSPredicate(format: "label == %@", "Available after Talk mode or voice input finishes."))
        XCTAssertTrue(notice.firstMatch.waitForExistence(timeout: 3))
        XCTAssertEqual(notice.count, 1, "Only the playable tile explains the block")
        XCTAssertFalse(play.firstMatch.isEnabled)
        XCTAssertTrue(retry.isEnabled)
        self.attachScreenshot(named: "talk-audio-retry")
    }

    func testAMessageCanBeWrittenAndSentWithoutEndingTalk() throws {
        let app = try self.launchTalkFixture("listening", live: true)
        let bar = app.otherElements["chat-talk-row"]
        let end = bar.buttons["chat-end-talk"]
        let mute = bar.buttons["chat-talk-microphone"]
        let status = bar.staticTexts["chat-talk-status"]
        let input = self.chatMessageInput(in: app)
        let surface = app.otherElements["chat-composer-surface"]
        XCTAssertTrue(end.waitForExistence(timeout: 8))
        XCTAssertTrue(input.waitForExistence(timeout: 3), "Talk keeps the message field")
        XCTAssertTrue(input.isHittable)
        XCTAssertTrue(app.buttons["chat-attachment-picker"].isHittable)
        XCTAssertLessThanOrEqual(bar.frame.maxY, surface.frame.minY, "The call bar sits above the composer")
        XCTAssertLessThan(status.frame.maxX, mute.frame.minX, "State leads, call controls trail")
        XCTAssertLessThan(mute.frame.maxX, end.frame.midX)
        let send = app.buttons["chat-send-message"]
        XCTAssertFalse(send.exists, "Send appears only with something to send")
        let endFrame = end.frame
        self.attachScreenshot(named: "talk-field-idle")

        input.tap()
        XCTAssertTrue(app.keyboards.firstMatch.waitForExistence(timeout: 5))
        if UIDevice.current.userInterfaceIdiom == .phone {
            XCTAssertTrue(app.buttons["chat-composer-inline-model"].waitForExistence(timeout: 3), "Model stays")
        } else {
            XCTAssertTrue(app.buttons["chat-camera-flip"].exists, "Camera switching takes the model's place on iPad")
        }
        input.typeText("Pasted notes")
        self.waitForValue("Pasted notes", of: input)
        XCTAssertTrue(send.waitForExistence(timeout: 3))
        for control in [end, mute, send] {
            XCTAssertTrue(control.isHittable)
            XCTAssertLessThanOrEqual(control.frame.maxY, app.keyboards.firstMatch.frame.minY)
        }
        XCTAssertLessThanOrEqual(bar.frame.maxY, surface.frame.minY, "The draft never covers the call")
        XCTAssertEqual(end.frame.midX, endFrame.midX, accuracy: 1)
        self.attachScreenshot(named: "talk-field-keyboard")

        mute.tap()
        self.waitForLabel("Muted", of: status)
        XCTAssertTrue(mute.isSelected)
        self.attachScreenshot(named: "talk-field-muted")
        mute.tap()
        self.waitForLabel("Listening", of: status)

        app.buttons["chat-attachment-picker"].tap()
        XCTAssertTrue(app.buttons["chat-composer-add-photo-library"].waitForExistence(timeout: 4))
        XCTAssertFalse(app.buttons["chat-composer-add-camera"].exists)
        app.buttons["chat-composer-add-close"].tap()

        send.tap()
        XCTAssertTrue(send.waitForNonExistence(timeout: 5))
        XCTAssertTrue(end.isHittable, "Sending leaves Talk on")
        XCTAssertTrue(app.staticTexts["Pasted notes"].firstMatch.waitForExistence(timeout: 5))
        self.attachScreenshot(named: "talk-field-sent")
    }

    func testTheDraftSaysWhenItsReplyWillNotBeSpoken() throws {
        let app = try self.launchTalkFixture("chat-only", live: true)
        let input = self.chatMessageInput(in: app)
        XCTAssertTrue(input.waitForExistence(timeout: 8))
        let notice = app.staticTexts["chat-talk-chat-only"]
        XCTAssertFalse(notice.exists)
        input.tap()
        XCTAssertTrue(notice.waitForExistence(timeout: 3))
        self.attachScreenshot(named: "talk-draft-chat-only")
    }

    private func waitForLabel(_ label: String, of element: XCUIElement, timeout: TimeInterval = 3) {
        let predicate = NSPredicate(format: "label == %@", label)
        let expectation = XCTNSPredicateExpectation(predicate: predicate, object: element)
        XCTAssertEqual(XCTWaiter().wait(for: [expectation], timeout: timeout), .completed, label)
    }
}
