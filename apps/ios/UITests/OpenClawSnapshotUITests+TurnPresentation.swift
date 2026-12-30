import Vision
import XCTest

extension OpenClawSnapshotUITests {
    func testShortDragAwayFromLatestKeepsReadingPosition() throws {
        self.launchApp(for: Self.chatScreenshotTarget, additionalArguments: ["--openclaw-chat-switch-fixture"])
        let app = try XCTUnwrap(self.app)
        let latest = app.staticTexts["OPENCLAW_SWITCH_A_LATEST"]
        XCTAssertTrue(latest.waitForExistence(timeout: 8))
        let transcript = try self.chatTranscript(in: app)
        let start = transcript.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5))
        let initialY = latest.frame.minY
        self.attachScreenshot(named: "short-drag-at-end")
        // Hold before lifting so the reader moves less than the jump button's 48-point threshold.
        start.press(
            forDuration: 0.05,
            thenDragTo: start.withOffset(CGVector(dx: 0, dy: 36)),
            withVelocity: 80,
            thenHoldForDuration: 0.4)
        let distance = latest.frame.minY - initialY
        self.attachScreenshot(named: "short-drag-released")
        XCTAssertGreaterThan(distance, 5, "Releasing the drag must not pull the reader back to the end")
        XCTAssertLessThan(distance, 48)
    }

    func testExpandingLongPromptKeepsVisibleListItemInPlace() throws {
        self.launchApp(for: Self.chatScreenshotTarget, additionalArguments: ["--openclaw-numbered-prompt-fixture"])
        let app = try XCTUnwrap(self.app)
        let toggle = app.buttons["chat-user-message-disclosure-toggle"]
        XCTAssertTrue(toggle.waitForExistence(timeout: 8))
        XCTAssertEqual(toggle.value as? String, "Collapsed")
        let item = app.staticTexts.matching(NSPredicate(format: "label BEGINSWITH %@", "Review item 3 ")).firstMatch
        XCTAssertTrue(item.exists)
        XCTAssertTrue(app.windows.firstMatch.frame.contains(item.frame), "Start with a visible paragraph")
        let before = item.frame.minY
        toggle.tap()
        XCTAssertEqual(toggle.value as? String, "Expanded")
        XCTAssertEqual(
            item.frame.minY,
            before,
            accuracy: 1,
            "Show more should reveal the tail, not skip past the reader")

        let latest = app.buttons["Jump to latest reply"]
        XCTAssertTrue(latest.waitForExistence(timeout: 5))
        latest.tap()
        XCTAssertTrue(toggle.isHittable)
        toggle.tap()
        XCTAssertEqual(toggle.value as? String, "Collapsed")
        XCTAssertTrue(
            app.windows.firstMatch.frame.contains(item.frame),
            "Do not leave the reader past the shorter prompt")
    }

    func testCountedActivityKeepsTheFailedCommandOutsideLaunches() throws {
        self.launchApp(for: Self.chatScreenshotTarget, additionalArguments: [
            "--openclaw-turn-presentation-fixture", "--openclaw-counted-activity-fixture",
        ])
        let app = try XCTUnwrap(self.app)
        XCTAssertTrue(app.staticTexts["One lint check needs attention."].waitForExistence(timeout: 8))
        let worked = app.buttons.matching(NSPredicate(
            format: "identifier BEGINSWITH %@ AND label BEGINSWITH %@", "chat-completed-work-", "Worked")).firstMatch
        XCTAssertTrue(worked.exists)
        worked.tap()
        let activity = app.buttons["Read 4 files, ran 4 commands"]
        XCTAssertTrue(activity.waitForExistence(timeout: 4))
        XCTAssertTrue(app.buttons["Started 3 subagents"].exists)
        self.attachScreenshot(named: "mixed-activity-summary")
        activity.tap()
        let command = app.buttons.matching(NSPredicate(format: "value CONTAINS %@", "swiftlint --strict")).firstMatch
        XCTAssertTrue(command.waitForExistence(timeout: 4))
        XCTAssertTrue((command.value as? String)?.contains("Exit 1") == true)
    }

    func testIndividualOutcomesStayNextToTheirOperation() throws {
        self.launchApp(for: Self.chatScreenshotTarget, appearance: "light", additionalArguments: [
            "--openclaw-activity-outcomes-fixture",
        ])
        let app = try XCTUnwrap(self.app)
        XCTAssertTrue(app.staticTexts["I checked the release files."].waitForExistence(timeout: 8))
        self.attachScreenshot(named: "individual-outcomes-light")
        for (id, outcome) in [("skipped", "Skipped"), ("timed", "Timed out"), ("failed", "Failed")] {
            let row = app.buttons["chat-tool-activity-" + id]
            XCTAssertTrue(row.exists)
            XCTAssertTrue((row.value as? String)?.contains(outcome) == true, "Missing \(outcome) for \(id)")
        }
        let change = app.buttons["chat-tool-activity-change"]
        XCTAssertTrue((change.value as? String)?.contains("+12 −4") == true)
        let skipped = app.buttons["chat-tool-activity-skipped"]
        let image = try XCTUnwrap(skipped.screenshot().image.cgImage)
        let request = VNRecognizeTextRequest()
        request.recognitionLevel = .accurate
        request.recognitionLanguages = ["en-US"]
        try VNImageRequestHandler(cgImage: image).perform([request])
        func bounds(_ text: String) throws -> CGRect {
            for result in request.results ?? [] {
                guard let candidate = result.topCandidates(1).first,
                      let range = candidate.string.range(of: text, options: .caseInsensitive),
                      let bounds = try candidate.boundingBox(for: range) else { continue }
                return bounds.boundingBox
            }
            throw NSError(domain: "Missing rendered text: " + text, code: 1)
        }
        let gap = try (bounds("Skipped").minX - bounds("Release.md").maxX) * skipped.frame.width
        XCTAssertGreaterThan(gap, 0, "The outcome must not touch its target")
        XCTAssertLessThanOrEqual(gap, 14, "The outcome belongs to its target, not the trailing edge")
    }

    func testCompletedCommandsExpandInsideTheirOwnStretch() throws {
        self.launchApp(for: Self.chatScreenshotTarget, additionalArguments: ["--openclaw-command-group-fixture"])
        let app = try XCTUnwrap(self.app)
        let answer = app.staticTexts["One service is ready. Two still need attention."]
        XCTAssertTrue(answer.waitForExistence(timeout: 8))
        let worked = app.buttons["Worked for 14s"]
        XCTAssertTrue(worked.exists)
        self.attachScreenshot(named: "worked-closed")
        worked.tap()
        let retry = app.buttons["chat-tool-activity-retry"]
        XCTAssertTrue(retry.waitForExistence(timeout: 4))
        self.attachScreenshot(named: "worked-open")
        let group = app.buttons["Ran 3 commands"]
        let failure = app.buttons["chat-tool-activity-second"]
        XCTAssertTrue(group.exists)
        XCTAssertFalse(failure.exists)
        group.tap()
        XCTAssertTrue(failure.waitForExistence(timeout: 3))
        XCTAssertTrue((failure.value as? String)?.contains("Exit 1") == true)
        XCTAssertTrue((retry.value as? String)?.contains("Exit 1") == true)
        XCTAssertTrue(app.staticTexts["I’ll probe the three local services first."].exists)
        XCTAssertTrue(app.staticTexts["I’ll retry the check with a longer timeout."].exists)
        self.attachScreenshot(named: "commands-open")
        failure.tap()
        XCTAssertTrue(app.staticTexts["Service unavailable"].waitForExistence(timeout: 4))
        self.attachScreenshot(named: "command-detail")
        let close = app.buttons["chat-tool-sheet-close"]
        if !close.isHittable { app.navigationBars.buttons["BackButton"].tap() }
        close.tap()
        XCTAssertTrue(failure.waitForExistence(timeout: 3))
        group.tap()
        XCTAssertTrue(failure.waitForNonExistence(timeout: 3))
        XCTAssertTrue(retry.exists)
        self.attachScreenshot(named: "commands-closed-again")
        worked.tap()
        XCTAssertTrue(retry.waitForNonExistence(timeout: 3))
        XCTAssertTrue(answer.exists)
        self.attachScreenshot(named: "worked-closed-again")
    }

    func testFinishedCommandsSeparatedByEmptyThinkingShareOneSheet() throws {
        self.launchApp(for: Self.chatScreenshotTarget, additionalArguments: ["--openclaw-image-review-tools-fixture"])
        let app = try XCTUnwrap(self.app)
        XCTAssertTrue(app.staticTexts["All three images are ready."].waitForExistence(timeout: 8))
        let worked = app.buttons.matching(NSPredicate(
            format: "identifier BEGINSWITH %@ AND label BEGINSWITH %@", "chat-completed-work-", "Worked")).firstMatch
        XCTAssertTrue(worked.exists)
        worked.tap()
        let groups = app.buttons.matching(NSPredicate(format: "label == %@", "Ran 5 commands"))
        XCTAssertTrue(groups.firstMatch.waitForExistence(timeout: 4))
        XCTAssertEqual(groups.count, 1)
        self.attachScreenshot(named: "finished-group-transcript")
        groups.firstMatch.tap()
        for index in 0..<5 {
            XCTAssertTrue(app.buttons["chat-tool-activity-image-check-\(index)"].waitForExistence(timeout: 3))
        }
        self.attachScreenshot(named: "finished-group-open")
    }

    /// Victor's iPhone, Nov 26: a running Claude CLI turn left its first command alone under the input and
    /// hid the launch the Control UI shows. Both commands share one row, and the launch keeps its own.
    func testRunningCLITurnGroupsCommandsAndShowsItsLaunch() throws {
        self.launchApp(for: Self.chatScreenshotTarget, additionalArguments: [
            "--openclaw-cli-live-turn-fixture",
            "--openclaw-goal-running-fixture",
        ])
        let app = try XCTUnwrap(self.app)
        let launch = app.staticTexts.containing(
            NSPredicate(format: "label BEGINSWITH %@", "Launched Port the reconnect fix")).firstMatch
        XCTAssertTrue(launch.waitForExistence(timeout: 8), "The launch keeps its own row while the turn runs")
        XCTAssertEqual(app.buttons.matching(identifier: "chat-tool-group").count, 1, "Both commands share one row")
        XCTAssertFalse(app.descendants(matching: .any)["chat-tool-activity-cli-e1"].exists, "No command stands alone")
        XCTAssertTrue(app.descendants(matching: .any)["chat-working-status"].exists, "The turn is still running")
        self.attachScreenshot(named: "running-cli-turn")
    }

    func testEveryFinishedTurnFoldsIntoWorked() throws {
        self.executionTimeAllowance = 60
        self.launchApp(
            for: Self.chatScreenshotTarget,
            appearance: "light",
            additionalArguments: ["--openclaw-turn-presentation-fixture"])
        let app = try XCTUnwrap(self.app)
        let answer = app.staticTexts.containing(
            NSPredicate(format: "label CONTAINS %@", "Fixing it now")).firstMatch
        XCTAssertTrue(answer.waitForExistence(timeout: 10), "Claude's note between tool calls is visible")
        XCTAssertTrue(app.staticTexts.containing(
            NSPredicate(format: "label CONTAINS %@", "check the latest build log first")).firstMatch.exists)
        let worked = app.buttons.matching(NSPredicate(
            format: "identifier BEGINSWITH %@ AND label BEGINSWITH %@", "chat-completed-work-", "Worked"))
        XCTAssertEqual(worked.count, 2, "Both finished turns fold")
        XCTAssertFalse(
            app.staticTexts.containing(
                NSPredicate(format: "label CONTAINS %@", "Checking the latest build log.")).firstMatch.exists,
            "GPT's commentary sits inside Worked")
        self.attachScreenshot(named: "turn-presentation")
    }

    func testStoppedAttemptStaysInterruptedBesideItsFinishedRetry() throws {
        self.launchApp(for: Self.chatScreenshotTarget, appearance: "light", additionalArguments: [
            "--openclaw-turn-presentation-fixture", "--openclaw-stopped-attempt-fixture",
        ])
        let app = try XCTUnwrap(self.app)
        XCTAssertTrue(app.staticTexts["The retry finished the check."].waitForExistence(timeout: 10))
        XCTAssertTrue(app.descendants(matching: .any)["chat-interrupted"].exists)
        let worked = app.buttons.matching(NSPredicate(
            format: "identifier BEGINSWITH %@ AND label BEGINSWITH %@", "chat-completed-work-", "Worked"))
        XCTAssertEqual(worked.count, 1, "Only the retry folds")
        self.attachScreenshot(named: "stopped-attempt")
    }
}
