import XCTest

extension OpenClawSnapshotUITests {
    func testAssistantImagesStayBetweenTheirCaptions() throws {
        let target = ScreenshotTarget(initialTab: "chat", initialDestination: "chat", name: "captioned-images")
        var ordered = true
        for appearance in ["light", "dark"] {
            self.launchApp(for: target, appearance: appearance, additionalArguments: [
                "--openclaw-photo-album-fixture", "5", "--openclaw-photo-album-assistant",
                "--openclaw-photo-album-captions",
            ])
            let app = try XCTUnwrap(self.app)
            let first = app.buttons["Banner 1"]
            // The chat opens at the bottom. Bring the beginning of the reply into view.
            app.swipeDown()
            let loaded = first.waitForExistence(timeout: 5)
            self.attachScreenshot(named: "captioned-images-\(appearance)")
            let captions = (1...2).map { number in
                app.staticTexts.matching(NSPredicate(format: "label CONTAINS %@", "Banner \(number):")).firstMatch
            }
            ordered = ordered && loaded && captions.allSatisfy(\.exists) &&
                captions[0].frame.maxY <= first.frame.minY && first.frame.maxY <= captions[1].frame.minY &&
                !app.buttons["5 images"].exists
        }
        XCTAssertTrue(ordered, "The first image must sit below its caption and above the next caption")
    }

    func testUserImagesStillAppearAsAnAlbum() throws {
        let target = ScreenshotTarget(initialTab: "chat", initialDestination: "chat", name: "user-images")
        self.launchApp(for: target, appearance: "light", additionalArguments: ["--openclaw-photo-album-fixture", "5"])
        let app = try XCTUnwrap(self.app)
        XCTAssertTrue(app.buttons["5 images"].waitForExistence(timeout: 5))
        self.attachScreenshot(named: "user-images")
    }

    func testPhotoStackRetriesFailedCoverThumbnail() throws {
        let target = ScreenshotTarget(initialTab: "chat", initialDestination: "chat", name: "photo-album-retry")
        self.launchApp(for: target, appearance: "dark", additionalArguments: [
            "--openclaw-photo-album-fixture", "9", "--openclaw-photo-album-fail-cover-once",
        ])
        let app = try XCTUnwrap(self.app)
        let error = app.staticTexts["Couldn’t load image."]
        let retry = app.buttons["Try again"]
        XCTAssertTrue(error.waitForExistence(timeout: 5))
        XCTAssertTrue(retry.isHittable)
        XCTAssertTrue(app.buttons["9 images"].isHittable, "The gallery must remain available on failure")
        self.attachScreenshot(named: "photo-stack-cover-failed")

        retry.tap()
        XCTAssertTrue(error.waitForNonExistence(timeout: 5), "The image must load after retry")
        XCTAssertFalse(retry.exists)
        self.attachScreenshot(named: "photo-stack-cover-recovered")
    }

    func testPhotoStackOpensAtFirstImageAndPagesThroughTheEntireMessage() throws {
        let target = ScreenshotTarget(initialTab: "chat", initialDestination: "chat", name: "photo-album")
        self.launchApp(for: target, appearance: "dark", additionalArguments: ["--openclaw-photo-album-fixture", "9"])
        let app = try XCTUnwrap(self.app)
        // On the base, tap the first tile instead: the actual viewer opens, but only has four pages.
        let album = app.buttons["9 images"]
        let opener = album.waitForExistence(timeout: 2) ? album : app.buttons["Study 1"]
        XCTAssertTrue(opener.waitForExistence(timeout: 5))
        opener.tap()
        // The bar's combined element shares the position text's identifier; match by label.
        let positions = app.staticTexts.matching(identifier: "chat-image-viewer-position")
        for page in 1...9 {
            if page > 1 { app.swipeLeft() }
            let position = positions.matching(NSPredicate(format: "label == %@", "\(page) of 9")).firstMatch
            XCTAssertTrue(position.waitForExistence(timeout: 3), "page \(page)")
        }
    }
}
