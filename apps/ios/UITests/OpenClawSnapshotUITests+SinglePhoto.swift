import XCTest

extension OpenClawSnapshotUITests {
    func testLoadedPhotosWithoutDimensionsFollowTheirOwnBounds() throws {
        let target = ScreenshotTarget(initialTab: "chat", initialDestination: "chat", name: "single-photo")
        var failures: [String] = []
        for aspect in ["portrait", "landscape"] {
            let ratio = aspect == "portrait" ? 160.0 / 256 : 256.0 / 144
            for theme in ["light", "dark"] {
                self.launchApp(
                    for: target,
                    appearance: theme,
                    additionalArguments: ["--openclaw-single-photo-fixture", aspect])
                let app = try XCTUnwrap(self.app)
                let sent = app.buttons["Your print"]
                let reply = app.buttons["Returned print"]
                XCTAssertTrue(sent.waitForExistence(timeout: 8))
                XCTAssertTrue(reply.waitForExistence(timeout: 8))
                self.attachScreenshot(named: "single-photo-\(aspect)-\(theme)")
                for photo in [sent, reply] where abs(photo.frame.width / photo.frame.height - ratio) > 0.02 {
                    failures.append("\(aspect)/\(theme)/\(photo.label): \(photo.frame)")
                }
                XCTAssertGreaterThan(sent.frame.midX, reply.frame.midX)
            }
        }
        XCTAssertTrue(failures.isEmpty, failures.joined(separator: "\n"))
    }
}
