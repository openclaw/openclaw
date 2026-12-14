import XCTest

extension OpenClawSnapshotUITests {
    /// Victor's recording of a plain "Hi" turn: the line said "Thinking" before the startup phases, flashed
    /// a one-frame phase, and said "Thinking" again under the streamed answer.
    func testPlainTurnWorkingLineFollowsTheRunInOrder() throws {
        self.executionTimeAllowance = 120
        self.launchApp(
            for: Self.chatScreenshotTarget,
            additionalArguments: ["--openclaw-empty-chat-fixture", "--openclaw-working-line-fixture"])
        let app = try XCTUnwrap(self.app)
        let input = self.chatMessageInput(in: app)
        XCTAssertTrue(input.waitForExistence(timeout: 8))
        input.tap()
        input.typeText("Hi")
        app.buttons["chat-send-message"].tap()

        let line = app.descendants(matching: .any)["chat-working-status"].firstMatch
        XCTAssertTrue(line.waitForExistence(timeout: 5))
        XCTAssertNotEqual(line.label, "Thinking", "Thinking showed before the Gateway reported a phase")
        expectation(for: NSPredicate(format: "label == %@", "Waiting for a response…"), evaluatedWith: line)
        waitForExpectations(timeout: 5)
        self.attachScreenshot(named: "01-startup")

        expectation(for: NSPredicate(format: "label == %@", "Thinking"), evaluatedWith: line)
        waitForExpectations(timeout: 20)
        self.attachScreenshot(named: "02-thinking")

        let answer = app.staticTexts.matching(NSPredicate(format: "label BEGINSWITH %@", "Hi. I got")).firstMatch
        XCTAssertTrue(answer.waitForExistence(timeout: 20))
        // Under answer text the claw says Working, on screen and to VoiceOver, only on the working line.
        expectation(for: NSPredicate(format: "label == %@", "Working"), evaluatedWith: line)
        waitForExpectations(timeout: 12)
        let working = app.descendants(matching: .any).matching(NSPredicate(format: "label == %@", "Working"))
        for index in 0..<working.count {
            XCTAssertTrue(line.frame.contains(working.element(boundBy: index).frame), "Working shown outside the line")
        }
        self.attachScreenshot(named: "03-streaming")

        XCTAssertTrue(line.waitForNonExistence(timeout: 30), "The line stays after the run ended")
    }
}
