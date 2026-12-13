import UIKit
import XCTest

extension OpenClawSnapshotUITests {
    func testListenCancelsPreparationAndStopsPlaybackUnderReply() throws {
        for appearance in ["light", "dark"] {
            let app = try self.launchSpeechFixture(appearance: appearance)
            let action = app.buttons["chat-speech-action"]
            self.listenToReply(in: app)
            self.assertSpeechAction(action, label: "Cancel", status: "Preparing audio", in: app)
            self.attachScreenshot(named: "after-\(appearance)-preparing")
            action.tap()
            XCTAssertTrue(action.waitForNonExistence(timeout: 2))
            self.attachScreenshot(named: "after-\(appearance)-cancelled")

            self.listenToReply(in: app)
            self.assertSpeechAction(action, label: "Stop", status: "Speaking", in: app)
            self.attachScreenshot(named: "after-\(appearance)-speaking")
            action.tap()
            XCTAssertTrue(action.waitForNonExistence(timeout: 2))
            self.attachScreenshot(named: "after-\(appearance)-stopped")
        }
    }

    func testListenClearsActionWhenPlaybackEnds() throws {
        let app = try self.launchSpeechFixture(appearance: "dark")
        let action = app.buttons["chat-speech-action"]
        self.listenToReply(in: app)
        self.assertSpeechAction(action, label: "Cancel", status: "Preparing audio", in: app)
        self.assertSpeechAction(action, label: "Stop", status: "Speaking", in: app)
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
        let centerBelowReply = frame.midY - self.speechReply(in: app).frame.maxY
        XCTAssertGreaterThan(centerBelowReply, 0)
        XCTAssertLessThan(centerBelowReply, frame.height)
    }
}
