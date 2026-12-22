import XCTest

extension OpenClawSnapshotUITests {
    func testRetryLoadsTheSelectedAlbumPageWithoutLeavingTheViewer() throws {
        let target = ScreenshotTarget(initialTab: "chat", initialDestination: "chat", name: "album-page-retry")
        self.launchApp(for: target, appearance: "light", additionalArguments: [
            "--openclaw-photo-album-fixture", "5", "--openclaw-photo-album-assistant",
            "--openclaw-photo-album-fail-original-once",
        ])
        let app = try XCTUnwrap(self.app)
        let album = app.buttons["5 images"]
        XCTAssertTrue(album.waitForExistence(timeout: 5))
        album.tap()
        let third = app.buttons["chat-image-viewer-thumbnail-2"]
        let fourth = app.buttons["chat-image-viewer-thumbnail-3"]
        let share = app.buttons["chat-image-viewer-share"]
        XCTAssertTrue(third.waitForExistence(timeout: 5))
        third.tap()
        XCTAssertTrue(share.waitForExistence(timeout: 5))
        XCTAssertTrue(third.isSelected)
        XCTAssertGreaterThan(third.frame.width, fourth.frame.width)
        self.attachScreenshot(named: "viewer-album")

        fourth.tap()
        let retry = app.buttons["Try again"]
        XCTAssertTrue(retry.waitForExistence(timeout: 4))
        self.attachScreenshot(named: "viewer-failed")
        XCTAssertTrue(fourth.isSelected)
        XCTAssertTrue(app.buttons["chat-image-viewer-close"].isHittable)
        XCTAssertFalse(share.exists)
        XCTAssertTrue(app.staticTexts["Couldn’t load image."].exists)
        retry.tap()
        XCTAssertTrue(share.waitForExistence(timeout: 5))
        XCTAssertFalse(retry.exists)
        XCTAssertTrue(fourth.isSelected)
        XCTAssertGreaterThan(fourth.frame.width, third.frame.width)
        self.attachScreenshot(named: "viewer-recovered")
    }

    func testFailedPageRestoresHiddenViewerControls() throws {
        let target = ScreenshotTarget(initialTab: "chat", initialDestination: "chat", name: "album-page-controls")
        self.launchApp(for: target, appearance: "dark", additionalArguments: [
            "--openclaw-photo-album-fixture", "5", "--openclaw-photo-album-assistant",
            "--openclaw-photo-album-fail-original-once",
            "-UIPreferredContentSizeCategoryName", "UICTContentSizeCategoryAccessibilityM",
        ])
        let app = try XCTUnwrap(self.app)
        let album = app.buttons["5 images"]
        XCTAssertTrue(album.waitForExistence(timeout: 5))
        album.tap()
        let third = app.buttons["chat-image-viewer-thumbnail-2"]
        XCTAssertTrue(third.waitForExistence(timeout: 5))
        third.tap()
        app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5)).tap()
        XCTAssertTrue(third.waitForNonExistence(timeout: 4))
        app.swipeLeft()
        let retry = app.buttons["Try again"]
        XCTAssertTrue(retry.waitForExistence(timeout: 5))
        XCTAssertTrue(retry.isHittable)
        XCTAssertTrue(app.buttons["chat-image-viewer-close"].isHittable)
        XCTAssertTrue(app.buttons["chat-image-viewer-thumbnail-3"].isSelected)
        self.attachScreenshot(named: "viewer-failed-dark-large")
    }

    func testCommentSendsOnlyTheSelectedPhotoAndPreservesTheComposer() throws {
        let target = ScreenshotTarget(initialTab: "chat", initialDestination: "chat", name: "image-comment")
        self.launchApp(for: target, appearance: "light", additionalArguments: [
            "--openclaw-photo-album-fixture", "5", "--openclaw-photo-album-assistant",
        ])
        let app = try XCTUnwrap(self.app)
        let draft = app.textViews["chat-message-input"]
        draft.tap()
        draft.typeText("Keep this draft")
        let album = app.buttons["Study 1"]
        XCTAssertTrue(album.waitForExistence(timeout: 5))
        album.tap()
        let second = app.buttons["chat-image-viewer-thumbnail-1"]
        XCTAssertTrue(second.waitForExistence(timeout: 5))
        second.tap()
        app.buttons["chat-image-comment-open"].tap()
        let field = app.descendants(matching: .any)["chat-image-comment-field"].firstMatch
        XCTAssertTrue(field.waitForExistence(timeout: 3))
        XCTAssertFalse(second.exists)
        field.typeText("Keep the orange version")
        // XCTest can hide the software keyboard after injecting text. Tap the field again and wait
        // for the footer to finish moving above it rather than tapping its previous coordinates.
        field.tap()
        let keyboard = app.keyboards.firstMatch
        XCTAssertTrue(keyboard.waitForExistence(timeout: 4))
        let send = app.buttons["chat-image-comment-send"]
        let aboveKeyboard = NSPredicate { _, _ in
            send.isHittable && send.frame.maxY <= keyboard.frame.minY
        }
        expectation(for: aboveKeyboard, evaluatedWith: send)
        waitForExpectations(timeout: 4)
        send.tap()
        XCTAssertTrue(field.waitForNonExistence(timeout: 8))
        XCTAssertTrue(app.staticTexts["Keep the orange version"].waitForExistence(timeout: 5))
        XCTAssertEqual(draft.value as? String, "Keep this draft")
        // Reopen the sent attachment: there must be only the second photo, not the whole album or its cover.
        app.buttons["Photo"].firstMatch.tap()
        XCTAssertTrue(app.staticTexts["Study 2.png"].waitForExistence(timeout: 4))
        XCTAssertFalse(app.buttons["chat-image-viewer-thumbnail-0"].exists)
    }

    func testConsecutiveAssistantImagesScrollHorizontallyInOrder() throws {
        let target = ScreenshotTarget(initialTab: "chat", initialDestination: "chat", name: "assistant-images")
        self.launchApp(for: target, appearance: "light", additionalArguments: [
            "--openclaw-photo-album-fixture", "5", "--openclaw-photo-album-assistant",
        ])
        let app = try XCTUnwrap(self.app)
        let first = app.buttons["Study 1"]
        let second = app.buttons["Study 2"]
        XCTAssertTrue(second.waitForExistence(timeout: 5))
        XCTAssertEqual(first.frame.minY, second.frame.minY, accuracy: 1)
        XCTAssertLessThan(first.frame.maxX, second.frame.minX)
        let caption = app.staticTexts["Compare the first image with the last one."]
        XCTAssertGreaterThan(caption.frame.minY, first.frame.maxY)
        let x = second.frame.minX
        first.swipeLeft()
        XCTAssertLessThan(second.frame.minX, x)
        XCTAssertTrue(app.buttons["Study 3"].waitForExistence(timeout: 5))
        self.attachScreenshot(named: "assistant-images")
    }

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

    func testMarkdownImageOpensThePhotoViewer() throws {
        let target = ScreenshotTarget(initialTab: "chat", initialDestination: "chat", name: "markdown-image")
        self.launchApp(for: target, appearance: "light", additionalArguments: ["--openclaw-markdown-image-fixture"])
        let app = try XCTUnwrap(self.app)
        let photo = app.buttons["Mountain view"]
        XCTAssertTrue(photo.waitForExistence(timeout: 5))
        photo.tap()
        XCTAssertTrue(app.buttons["chat-image-viewer-close"].waitForExistence(timeout: 5))
    }

    func testSentPhotosShowFourTilesAndOpenTheSelectedPhoto() throws {
        let target = ScreenshotTarget(initialTab: "chat", initialDestination: "chat", name: "user-images")
        self.launchApp(for: target, appearance: "light", additionalArguments: ["--openclaw-photo-album-fixture", "5"])
        let app = try XCTUnwrap(self.app)
        let tiles = (1...4).map { app.buttons["Study \($0)"] }
        XCTAssertTrue(tiles[3].waitForExistence(timeout: 5))
        XCTAssertEqual(tiles[3].value as? String, "5 images")
        XCTAssertFalse(app.buttons["Study 5"].exists)
        XCTAssertEqual(tiles[0].frame.minY, tiles[1].frame.minY, accuracy: 1)
        XCTAssertEqual(tiles[0].frame.minX, tiles[2].frame.minX, accuracy: 1)
        XCTAssertLessThan(tiles[0].frame.maxX, tiles[1].frame.minX)
        XCTAssertLessThan(tiles[0].frame.maxY, tiles[2].frame.minY)
        self.attachScreenshot(named: "user-images")
        tiles[3].tap()
        XCTAssertTrue(app.staticTexts["Study 4.png"].waitForExistence(timeout: 5))
    }

    func testPhotoGridRetriesFailedThumbnail() throws {
        let target = ScreenshotTarget(initialTab: "chat", initialDestination: "chat", name: "photo-album-retry")
        self.launchApp(for: target, appearance: "dark", additionalArguments: [
            "--openclaw-photo-album-fixture", "9", "--openclaw-photo-album-fail-cover-once",
        ])
        let app = try XCTUnwrap(self.app)
        let error = app.staticTexts["Couldn’t load image."]
        let retry = app.buttons["Try again"]
        XCTAssertTrue(error.waitForExistence(timeout: 5))
        XCTAssertTrue(retry.isHittable)
        XCTAssertTrue(app.buttons["Study 1"].isHittable, "The gallery must remain available on failure")
        self.attachScreenshot(named: "photo-grid-tile-failed")

        retry.tap()
        XCTAssertTrue(error.waitForNonExistence(timeout: 5), "The image must load after retry")
        XCTAssertFalse(retry.exists)
        self.attachScreenshot(named: "photo-grid-tile-recovered")
    }

    func testPhotoGridOpensAtFirstImageAndPagesThroughTheEntireMessage() throws {
        let target = ScreenshotTarget(initialTab: "chat", initialDestination: "chat", name: "photo-album")
        self.launchApp(for: target, appearance: "dark", additionalArguments: ["--openclaw-photo-album-fixture", "9"])
        let app = try XCTUnwrap(self.app)
        let opener = app.buttons["Study 1"]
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
