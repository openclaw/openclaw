import XCTest

extension OpenClawSnapshotUITests {
    func testDeletingPickedPersonKeepsTypedAtName() throws {
        var remaining: [String] = []
        for appearance in ["light", "dark"] {
            launchApp(for: Self.chatScreenshotTarget, appearance: appearance, additionalArguments: [
                "--openclaw-shared-chat-fixture", "--openclaw-mention-fixture",
                "--openclaw-composer-text", "@here ask @jo",
            ])
            let app = try XCTUnwrap(self.app)
            let candidate = app.buttons["chat-mention-mock-user-josh"]
            XCTAssertTrue(candidate.waitForExistence(timeout: 8))
            candidate.tap()
            XCTAssertTrue(candidate.waitForNonExistence(timeout: 5))
            attachScreenshot(named: "mention-\(appearance)")
            let field = chatMessageInput(in: app)
            field.coordinate(withNormalizedOffset: CGVector(dx: 0.95, dy: 0.5)).tap()
            field.typeText(XCUIKeyboardKey.delete.rawValue)
            field.typeText(XCUIKeyboardKey.delete.rawValue)
            try remaining.append(XCTUnwrap(field.value as? String))
        }
        XCTAssertEqual(remaining, ["@here ask ", "@here ask "])
    }
}
