import UIKit
import XCTest

extension OpenClawSnapshotUITests {
    func testReadingPositionAndDraftSurvivePageReturn() throws {
        try XCTSkipIf(UIDevice.current.userInterfaceIdiom != .phone, "Phone reading-position proof only")
        self.launchApp(
            for: Self.chatScreenshotTarget,
            additionalArguments: ["--openclaw-chat-switch-fixture", "--openclaw-behavior-probe"])
        let app = try XCTUnwrap(self.app)
        XCTAssertTrue(app.staticTexts["OPENCLAW_SWITCH_A_LATEST"].waitForExistence(timeout: 15))
        let input = self.chatMessageInput(in: app)
        let draft = "Keep this draft while reviewing sessions"
        input.tap()
        input.typeText(draft)
        XCTAssertEqual(input.value as? String, draft)
        try self.dismissChatKeyboardThroughTranscript(in: app)

        let transcript = try self.chatTranscript(in: app)
        let composer = app.otherElements["chat-composer-surface"]
        let headerBottom = ["RootTabs.Sidebar.Show", "chat-agent-identity"]
            .map { app.descendants(matching: .any)[$0].firstMatch }
            .filter(\.exists).map(\.frame.maxY).max() ?? transcript.frame.minY
        var selected: XCUIElement?
        for _ in 0..<6 {
            transcript.swipeDown()
            selected = app.staticTexts.matching(NSPredicate(
                format: "label BEGINSWITH %@", "Next step ")).allElementsBoundByIndex.first {
                $0.isHittable && $0.frame.minY > headerBottom + 8 &&
                    $0.frame.maxY < composer.frame.minY - 20
            }
            if selected != nil { break }
        }
        let anchor = try XCTUnwrap(selected, "A historical turn must be visible before leaving the chat")
        let label = anchor.label
        let beforeY = anchor.frame.minY
        XCTAssertTrue(app.buttons["Jump to latest reply"].exists)
        self.attachScreenshot(named: "reading-state-before-page-return")

        try self.selectSidebarDestination("RootTabs.Sidebar.Destination.sessions")
        XCTAssertTrue(app.descendants(matching: .any)["Sessions.StatusScope"].waitForExistence(timeout: 8))
        try self.selectSidebarDestination("RootTabs.Sidebar.Destination.chat")
        XCTAssertTrue(input.waitForExistence(timeout: 8))
        let returnedAnchor = app.staticTexts[label].firstMatch
        let anchorVisible = returnedAnchor.exists && returnedAnchor.isHittable &&
            returnedAnchor.frame.minY > headerBottom + 8 &&
            returnedAnchor.frame.maxY < composer.frame.minY
        let afterY = returnedAnchor.exists ? returnedAnchor.frame.minY : -1
        let returnedDraft = input.value as? String
        let latest = app.staticTexts["OPENCLAW_SWITCH_A_LATEST"]
        let latestVisible = latest.exists && latest.isHittable
        let result = "READING_PAGE_RETURN anchor=\(label) beforeY=\(beforeY) afterY=\(afterY) " +
            "anchorVisible=\(anchorVisible) latestVisible=\(latestVisible) " +
            "draftPreserved=\(returnedDraft == draft) keyboardVisible=\(app.keyboards.firstMatch.exists)"
        print(result)
        let attachment = XCTAttachment(string: result)
        attachment.name = "reading-state-page-return-result"
        attachment.lifetime = .keepAlways
        self.add(attachment)
        self.attachScreenshot(named: "reading-state-after-page-return")
        XCTAssertEqual(returnedDraft, draft)
        XCTAssertTrue(anchorVisible, result)
        XCTAssertEqual(afterY, beforeY, accuracy: 1, result)

        let jump = app.buttons["Jump to latest reply"]
        XCTAssertTrue(jump.waitForExistence(timeout: 3))
        jump.tap()
        self.assertLatestReplyVisible(latest, in: transcript)
        try self.openSidebarWithSlowEdgeDrag()
        try self.selectSidebarDestination("RootTabs.Sidebar.Destination.sessions")
        try self.selectSidebarDestination("RootTabs.Sidebar.Destination.chat")
        self.assertLatestReplyVisible(latest, in: transcript)
        XCTAssertEqual(input.value as? String, draft)

        transcript.swipeDown()
        XCTAssertTrue(jump.waitForExistence(timeout: 3))
        try self.openSidebarWithSlowEdgeDrag()
        try self.selectSidebarDestination("Launch plan")
        let otherLatest = app.staticTexts["OPENCLAW_SWITCH_B_LATEST"]
        XCTAssertTrue(otherLatest.waitForExistence(timeout: 8))
        self.assertLatestReplyVisible(otherLatest, in: transcript)
        XCTAssertNotEqual(input.value as? String, draft)
        self.attachScreenshot(named: "reading-state-new-session-control")
    }
}
