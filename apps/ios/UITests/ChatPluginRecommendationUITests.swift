import XCTest

@MainActor
final class ChatPluginRecommendationUITests: XCTestCase {
    func testAdminConfirmsInstallWithoutMovingTheNextTile() {
        let app = self.launch(readOnly: false)
        let install = app.buttons["chat-plugin-install-ch_github"]
        let next = app.buttons["chat-plugin-detail-ch_notes"]
        XCTAssertTrue(install.waitForExistence(timeout: 15))
        XCTAssertFalse(app.buttons["chat-plugin-install-ch_notes"].exists)
        XCTAssertFalse(app.buttons["chat-plugin-install-ch_slack"].exists)
        let baseline = next.frame.minY
        let confirm = app.buttons
            .matching(NSPredicate(format: "label == 'Install' AND identifier != %@", install.identifier)).firstMatch
        install.tap()
        XCTAssertTrue(confirm.waitForExistence(timeout: 5))
        app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.7)).tap()
        XCTAssertTrue(confirm.waitForNonExistence(timeout: 3))
        XCTAssertTrue(install.exists)
        install.tap()
        XCTAssertTrue(confirm.waitForExistence(timeout: 5))
        confirm.tap()
        XCTAssertTrue(app.activityIndicators.firstMatch.waitForExistence(timeout: 2))
        XCTAssertEqual(next.frame.minY, baseline, accuracy: 1)
        let result = app.buttons["chat-plugin-detail-ch_github"]
        let installed = NSPredicate(format: "label CONTAINS 'Installed'")
        expectation(for: installed, evaluatedWith: result)
        waitForExpectations(timeout: 8)
        XCTAssertFalse(install.exists)
        XCTAssertEqual(next.frame.minY, baseline, accuracy: 1)
    }

    func testInstalledStaysWhenTheCatalogRefreshFails() {
        let app = self.launch(readOnly: false, extra: ["--openclaw-clawhub-refresh-fails"])
        let install = app.buttons["chat-plugin-install-ch_github"]
        XCTAssertTrue(install.waitForExistence(timeout: 15))
        install.tap()
        let confirm = app.buttons
            .matching(NSPredicate(format: "label == 'Install' AND identifier != %@", install.identifier)).firstMatch
        XCTAssertTrue(confirm.waitForExistence(timeout: 5))
        confirm.tap()
        let result = app.buttons["chat-plugin-detail-ch_github"]
        expectation(for: NSPredicate(format: "label CONTAINS 'Installed'"), evaluatedWith: result)
        waitForExpectations(timeout: 8)
        XCTAssertTrue(result.label.contains("GitHub"))
        XCTAssertFalse(install.exists)
    }

    func testReplyWithOnlyARecommendationShowsItsTile() {
        let app = self.launch(readOnly: false, extra: ["--openclaw-clawhub-cards-only"])
        XCTAssertTrue(app.buttons["chat-plugin-detail-ch_github"].waitForExistence(timeout: 15))
        XCTAssertTrue(app.buttons["chat-plugin-install-ch_github"].waitForExistence(timeout: 5))
    }

    func testReaderCanOpenDetailsWithoutAnInstallAction() {
        let app = self.launch(readOnly: true)
        let github = app.buttons["chat-plugin-detail-ch_github"]
        XCTAssertTrue(github.waitForExistence(timeout: 15))
        github.tap()
        XCTAssertTrue(app.staticTexts["Follow issues and pull requests from your chat."].waitForExistence(timeout: 5))
        XCTAssertFalse(app.buttons["Install"].exists)
        app.buttons["Done"].tap()
        XCTAssertFalse(app.buttons["chat-plugin-install-ch_github"].exists)
    }

    private func launch(readOnly: Bool, extra: [String] = []) -> XCUIApplication {
        self.continueAfterFailure = false
        let app = XCUIApplication()
        setupSnapshot(app)
        app.launchArguments += [
            "--openclaw-initial-tab", "chat", "--openclaw-initial-destination", "chat",
            "--openclaw-sidebar-visibility", "hidden", "--openclaw-screenshot-mode", "--openclaw-clawhub-fixture",
        ]
        if readOnly { app.launchArguments.append("--openclaw-clawhub-read-only") }
        app.launchArguments += extra
        app.launch()
        return app
    }
}
