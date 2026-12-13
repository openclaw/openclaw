import UIKit
import XCTest

extension OpenClawSnapshotUITests {
    func testListenCancelsPreparationAndStopsPlaybackUnderReply() throws {
        let app = try self.launchSpeechFixture(appearance: "light")
        let action = app.buttons["chat-speech-action"]
        self.listenToReply(in: app)
        self.assertSpeechAction(action, label: "Cancel", status: "Preparing audio", in: app)
        self.attachScreenshot(named: "after-light-preparing")
        action.tap()
        XCTAssertTrue(action.waitForNonExistence(timeout: 2))
        self.attachScreenshot(named: "after-light-cancelled")

        self.listenToReply(in: app)
        self.assertSpeechAction(action, label: "Stop", status: "Speaking", in: app)
        self.attachScreenshot(named: "after-light-speaking")
        action.tap()
        XCTAssertTrue(action.waitForNonExistence(timeout: 2))
        self.attachScreenshot(named: "after-light-stopped")
    }

    func testListenClearsActionWhenPlaybackEnds() throws {
        let app = try self.launchSpeechFixture(appearance: "dark")
        let action = app.buttons["chat-speech-action"]
        self.listenToReply(in: app)
        self.assertSpeechAction(action, label: "Cancel", status: "Preparing audio", in: app)
        self.attachScreenshot(named: "after-dark-preparing")
        self.assertSpeechAction(action, label: "Stop", status: "Speaking", in: app)
        self.attachScreenshot(named: "after-dark-speaking")
        XCTAssertTrue(action.waitForNonExistence(timeout: 10))
        self.attachScreenshot(named: "after-dark-finished")
    }

    private func launchSpeechFixture(appearance: String) throws -> XCUIApplication {
        XCUIDevice.shared.orientation = .portrait
        self.launchApp(
            for: Self.chatScreenshotTarget,
            appearance: appearance,
            additionalArguments: ["--openclaw-speech-fixture", "--openclaw-no-reactions-fixture"])
        return try XCTUnwrap(self.app)
    }

    private func speechReply(in app: XCUIApplication) -> XCUIElement {
        app.staticTexts["Ready when you are. I can check a project, coordinate an agent, or prepare the next step."]
    }

    private func listenToReply(in app: XCUIApplication) {
        let reply = self.speechReply(in: app)
        XCTAssertTrue(reply.waitForExistence(timeout: 8))
        reply.press(forDuration: 0.8)
        let listen = app.buttons["Listen"]
        XCTAssertTrue(listen.waitForExistence(timeout: 4))
        listen.tap()
    }

    private func assertSpeechAction(_ action: XCUIElement, label: String, status: String, in app: XCUIApplication) {
        let predicate = NSPredicate(format: "label == %@ AND value == %@", label, status)
        let expected = XCTNSPredicateExpectation(predicate: predicate, object: action)
        XCTAssertEqual(XCTWaiter().wait(for: [expected], timeout: 9), .completed, label)
        XCTAssertTrue(action.isHittable)
        let frame = action.frame
        XCTAssertGreaterThanOrEqual(min(frame.width, frame.height), 44 - 0.01)
        let gap = frame.minY - self.speechReply(in: app).frame.maxY
        XCTAssertGreaterThanOrEqual(gap, 0)
        XCTAssertLessThan(gap, frame.height)
    }
}
