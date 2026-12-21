import UIKit
import XCTest

extension OpenClawSnapshotUITests {
    private static let activityTarget = ScreenshotTarget(
        initialTab: "chat", initialDestination: "chat", name: "chat-activity-pills")

    private func activityPill(_ id: String, in app: XCUIApplication) -> XCUIElement {
        app.buttons["chat-activity-pill-\(id)"]
    }

    private func revealStop(_ row: XCUIElement) {
        let start = row.coordinate(withNormalizedOffset: CGVector(dx: 0.86, dy: 0.5))
        let end = row.coordinate(withNormalizedOffset: CGVector(dx: 0.54, dy: 0.5))
        start.press(forDuration: 0.08, thenDragTo: end, withVelocity: .slow, thenHoldForDuration: 0.2)
    }

    func testReplyMovesActivityAsideUntilCancelled() throws {
        self.launchApp(for: Self.activityTarget, additionalArguments: [
            "--openclaw-activity-fixture", "--openclaw-activity-fixture-status-marks",
            "--openclaw-activity-fixture-working", "4", "-openclaw.chat.showTaskProgress", "NO",
        ])
        let app = try XCTUnwrap(self.app)
        let workers = self.activityPill("subagents", in: app)
        XCTAssertTrue(workers.waitForExistence(timeout: 8))
        let leading = workers.frame.minX
        let message = app.staticTexts[
            "Ready when you are. I can check a project, coordinate an agent, or prepare the next step.",
        ]
        message.press(forDuration: 0.8)
        app.buttons["Reply"].tap()
        let cancel = app.buttons["chat-reply-pill-cancel"]
        XCTAssertTrue(cancel.waitForExistence(timeout: 5))
        XCTAssertEqual(cancel.frame.midY, workers.frame.midY, accuracy: 1)
        XCTAssertLessThan(cancel.frame.maxX, workers.frame.minX)
        cancel.tap()
        XCTAssertTrue(cancel.waitForNonExistence(timeout: 5))
        XCTAssertEqual(workers.frame.minX, leading, accuracy: 1)
    }

    func testSwarmWorkerOpensItsChatAndReturnsToParent() throws {
        try XCTSkipUnless(UIDevice.current.userInterfaceIdiom == .phone, "iPhone activity dock")
        self.continueAfterFailure = false
        for appearance in ["light", "dark"] {
            self.launchApp(for: Self.activityTarget, appearance: appearance, additionalArguments: [
                "--openclaw-swarm-chat-fixture",
            ])
            let app = try XCTUnwrap(self.app)
            let pill = app.buttons.matching(NSPredicate(
                format: "identifier BEGINSWITH %@",
                "chat-activity-pill-swarm-"))
                .firstMatch
            XCTAssertTrue(pill.waitForExistence(timeout: 8))
            XCTAssertEqual(pill.label, "Swarm, research, 2 running · 1 failed")
            self.attachScreenshot(named: "swarm-pill-\(appearance)")
            pill.tap()
            let log = app.staticTexts["Comparing labor, education, health, trust, and media signals."]
            XCTAssertTrue(log.waitForExistence(timeout: 5))
            let media = app.buttons["chat-swarm-worker-agent:main:subagent:media"]
            XCTAssertTrue(media.isHittable)
            XCTAssertTrue(media.label.contains("Media signals"))
            XCTAssertTrue(media.label.contains("Failed"))
            self.attachScreenshot(named: "swarm-sheet-\(appearance)")
            media.tap()
            let title = app.descendants(matching: .any)["chat-header-title"].firstMatch
            XCTAssertTrue(title.waitForExistence(timeout: 8))
            XCTAssertEqual(title.label, "Media signals")
            XCTAssertFalse(pill.exists)
            self.attachScreenshot(named: "swarm-child-\(appearance)")
            app.coordinate(withNormalizedOffset: CGVector(dx: 0.002, dy: 0.55)).press(
                forDuration: 0.06, thenDragTo: app.coordinate(withNormalizedOffset: CGVector(dx: 0.9, dy: 0.55)))
            XCTAssertTrue(pill.waitForExistence(timeout: 6))
            XCTAssertFalse(media.exists)
        }
    }

    func testSubagentSheetOpensExpandedAndRemainsResizable() throws {
        try XCTSkipUnless(UIDevice.current.userInterfaceIdiom == .phone, "iPhone sheet detents")
        self.launchApp(for: Self.activityTarget, additionalArguments: [
            "--openclaw-activity-fixture", "--openclaw-activity-fixture-working", "12",
        ])
        let app = try XCTUnwrap(self.app)
        self.activityPill("subagents", in: app).tap()
        XCTAssertTrue(app.segmentedControls.buttons["Running 12"].waitForExistence(timeout: 5))
        let grabber = app.buttons["Sheet Grabber"]
        let initialY = grabber.frame.midY
        XCTAssertLessThan(initialY, app.frame.height * 0.25, "The list should open at the large detent")
        grabber.tap()
        XCTAssertGreaterThan(grabber.frame.midY, app.frame.height * 0.4)
        let start = grabber.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5))
        let top = app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.15))
        start.press(forDuration: 0.1, thenDragTo: top)
        XCTAssertEqual(grabber.frame.midY, initialY, accuracy: 2)
        let bottom = app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.9))
        start.press(forDuration: 0.1, thenDragTo: bottom)
        XCTAssertTrue(grabber.waitForNonExistence(timeout: 5))
    }

    func testSubagentModelRowsInBothAppearances() throws {
        self.continueAfterFailure = false
        for appearance in ["light", "dark"] {
            self.launchApp(for: Self.activityTarget, appearance: appearance, additionalArguments: [
                "--openclaw-reset-onboarding", "--openclaw-activity-fixture", "--openclaw-subagents-tabs-fixture",
            ])
            let app = try XCTUnwrap(self.app)
            self.activityPill("subagents", in: app).tap()
            let tabs = app.segmentedControls.firstMatch
            XCTAssertTrue(tabs.waitForExistence(timeout: 5))
            let cases = [("Running", ["flights", "hotels", "river"]), ("Finished", ["packing", "train", "tickets"])]
            for (tab, ids) in cases {
                tabs.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", tab)).firstMatch.tap()
                for (id, provider) in zip(ids, ["Anthropic", "OpenAI", "Local Test"]) {
                    let row = app.buttons["chat-activity-child-agent:main:subagent:activity-\(id)"]
                    XCTAssertEqual(row.value as? String, provider)
                }
                self.attachScreenshot(named: "subagent-models-\(appearance)-\(tab)")
            }
            app.terminate()
        }
    }

    func testSubagentPickerKeepsEqualWidthsAcrossDigitChanges() throws {
        self.continueAfterFailure = false
        self.launchApp(
            for: Self.activityTarget,
            additionalArguments: ["--openclaw-activity-fixture", "--openclaw-subagent-count-boundary"])
        let app = try XCTUnwrap(self.app)
        self.activityPill("subagents", in: app).tap()
        let tabs = app.segmentedControls.firstMatch
        let running = tabs.buttons["Running 10"], finished = tabs.buttons["Finished 99"]
        XCTAssertTrue(finished.waitForExistence(timeout: 5))
        let flight = app.buttons["chat-activity-child-agent:main:subagent:activity-flights"]
        let topRow = app.cells.containing(
            .button,
            identifier: "chat-activity-child-agent:main:subagent:activity-flights").firstMatch
        for _ in 0..<6 where !flight.isHittable {
            app.collectionViews.containing(
                .button,
                identifier: "chat-activity-child-agent:main:subagent:activity-route-0").firstMatch.swipeUp()
        }
        XCTAssertTrue(flight.isHittable)
        XCTAssertEqual(tabs.frame.minX, topRow.frame.minX, accuracy: 2)
        XCTAssertEqual(tabs.frame.maxX, topRow.frame.maxX, accuracy: 2)
        XCTAssertEqual(running.frame.width, finished.frame.width, accuracy: 2)
        let initial = [tabs.frame, running.frame, finished.frame]
        self.revealStop(flight)
        app.buttons["Stop"].firstMatch.tap()
        XCTAssertTrue(tabs.buttons["Finished 100"].waitForExistence(timeout: 6))
        let updated = [tabs.frame, tabs.buttons["Running 9"].frame, tabs.buttons["Finished 100"].frame]
        for (before, after) in zip(initial, updated) {
            XCTAssertEqual(before.minX, after.minX, accuracy: 1)
            XCTAssertEqual(before.width, after.width, accuracy: 1)
        }
    }

    func testSubagentHeaderUsesSessionChatControlFrames() throws {
        self.continueAfterFailure = false
        self.launchApp(for: Self.activityTarget, additionalArguments: ["--openclaw-chat-switch-fixture"])
        let normal = try XCTUnwrap(self.app)
        try self.openSidebarWithSlowEdgeDrag()
        let session = normal.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", "Launch plan")).firstMatch
        XCTAssertTrue(session.waitForExistence(timeout: 5))
        session.tap()
        XCTAssertTrue(normal.staticTexts["OPENCLAW_SWITCH_B_LATEST"].waitForExistence(timeout: 5))
        let leading = normal.buttons["RootTabs.Sidebar.Show"].frame
        let menu = normal.buttons["Chat actions"].frame
        self.attachScreenshot(named: "header-normal-scrolled")

        self.launchApp(for: Self.activityTarget, additionalArguments: ["--openclaw-activity-fixture"])
        let app = try XCTUnwrap(self.app)
        self.activityPill("subagents", in: app).tap()
        app.buttons["chat-activity-child-agent:main:subagent:activity-hotels"].tap()
        let title = app.staticTexts["chat-header-title"].firstMatch
        XCTAssertTrue(title.waitForExistence(timeout: 5))
        self.attachScreenshot(named: "header-child-single-line")
        XCTAssertEqual(app.buttons["Chat actions"].frame, menu)
        XCTAssertEqual(app.buttons["Back"].firstMatch.frame, leading)
        XCTAssertEqual(title.frame.minX, leading.maxX + 8, accuracy: 1)
        XCTAssertEqual(title.frame.midY, leading.midY, accuracy: 1)
        if #available(iOS 27.1, *) {
            defer { XCUIDevice.shared.orientation = .portrait }
            XCUIDevice.shared.orientation = .landscapeLeft
            XCTAssertTrue(app.frame.width > app.frame.height)
            XCTAssertTrue(title.exists)
            app.navigationBars.buttons["BackButton"].firstMatch.tap()
            XCTAssertTrue(self.activityPill("subagents", in: app).waitForExistence(timeout: 5))
        }
    }

    func testSubagentHeaderRemainsStableOnFailure() throws {
        self.continueAfterFailure = false
        self.launchApp(
            for: Self.activityTarget,
            appearance: "light",
            additionalArguments: [
                "--openclaw-activity-fixture",
                "--openclaw-native-child-chat-fixture",
                "--openclaw-subagent-header-failure",
            ])
        let app = try XCTUnwrap(self.app)
        self.activityPill("subagents", in: app).tap()
        app.buttons["chat-activity-child-agent:main:subagent:activity-flights"].tap()
        let menu = app.buttons["Chat actions"].firstMatch
        let title = app.descendants(matching: .any)["chat-header-title"].firstMatch
        let note = app.descendants(matching: .any)["chat-header-subtitle"].firstMatch
        XCTAssertTrue(title.waitForExistence(timeout: 5))
        XCTAssertFalse(note.exists)
        let running = title.frame, bounds = menu.frame
        XCTAssertGreaterThan(running.height, 30)
        XCTAssertTrue(note.waitForExistence(timeout: 16))
        XCTAssertTrue(note.label.contains("Failed"))
        XCTAssertLessThan(title.frame.height, 30)
        XCTAssertEqual(title.frame.minX, running.minX, accuracy: 1)
        XCTAssertEqual(bounds, menu.frame)
        self.attachScreenshot(named: "header-live-failed")
    }

    func testSubagentCodeScrollAndNativeEdgeBack() throws {
        self.continueAfterFailure = false
        self.launchApp(
            for: Self.activityTarget,
            additionalArguments: [
                "--openclaw-activity-fixture",
                "--openclaw-native-child-chat-fixture",
                "--openclaw-subagent-code-swipe",
                "-openclaw.chat.wrapCodeLines",
                "NO",
            ])
        let app = try XCTUnwrap(self.app)
        let input = self.chatMessageInput(in: app)
        XCTAssertTrue(input.waitForExistence(timeout: 8))
        input.tap()
        input.typeText("Parent draft")
        let activity = self.activityPill("subagents", in: app)
        XCTAssertTrue(activity.waitForExistence(timeout: 5))
        activity.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5)).tap()
        let tabs = app.segmentedControls.firstMatch
        XCTAssertTrue(tabs.waitForExistence(timeout: 6))
        tabs.buttons["Finished 2"].tap()
        app.buttons["chat-activity-child-agent:main:subagent:activity-packing"].tap()
        let code = app.staticTexts.matching(NSPredicate(format: "label CONTAINS %@", "let departureTimes")).firstMatch
        let title = app.descendants(matching: .any)["chat-header-title"].firstMatch
        XCTAssertTrue(code.waitForExistence(timeout: 8))
        XCTAssertTrue(title.exists)
        let y = code.frame.midY / app.frame.height
        XCTAssertGreaterThan(y, 0.15)
        XCTAssertLessThan(y, 0.9)
        func point(_ x: CGFloat) -> XCUICoordinate {
            app.coordinate(withNormalizedOffset: CGVector(dx: x, dy: y))
        }
        self.attachScreenshot(named: "edge-code-rest")
        point(0.72).press(forDuration: 0.06, thenDragTo: point(0.24), withVelocity: .slow, thenHoldForDuration: 0.25)
        XCTAssertTrue(title.exists)
        self.attachScreenshot(named: "edge-code-left")
        point(0.24).press(forDuration: 0.06, thenDragTo: point(0.72), withVelocity: .slow, thenHoldForDuration: 0.25)
        XCTAssertTrue(title.exists)
        self.attachScreenshot(named: "edge-code-right")
        point(0.002).press(forDuration: 0.06, thenDragTo: point(0.89))
        XCTAssertTrue(title.waitForNonExistence(timeout: 6))
        XCTAssertFalse(tabs.exists)
        XCTAssertEqual(input.value as? String, "Parent draft")
        let pill = self.activityPill("subagents", in: app)
        XCTAssertEqual(pill.label, "2 subagents working")
        pill.tap()
        XCTAssertTrue(tabs.buttons["Running 2"].waitForExistence(timeout: 5))
        XCTAssertFalse(app.buttons["Stop"].firstMatch.exists)
    }

    func testSubagentScrollEdgeDark() throws {
        try self.checkSubagentScrollEdge(appearance: "dark")
    }

    func testSubagentScrollEdgeLight() throws {
        try self.checkSubagentScrollEdge(appearance: "light")
    }

    private func checkSubagentScrollEdge(appearance: String) throws {
        self.continueAfterFailure = false
        self.launchApp(for: Self.activityTarget, appearance: appearance, additionalArguments: [
            "--openclaw-activity-fixture", "--openclaw-subagent-scroll-fixture",
        ])
        let app = try XCTUnwrap(self.app)
        self.activityPill("subagents", in: app).tap()
        let tabs = app.segmentedControls.firstMatch
        XCTAssertTrue(tabs.buttons["Running 2"].waitForExistence(timeout: 8))
        let header = tabs.frame
        let flight = app.buttons["chat-activity-child-agent:main:subagent:activity-flights"]
        let hotels = app.buttons["chat-activity-child-agent:main:subagent:activity-hotels"]
        XCTAssertTrue(flight.waitForExistence(timeout: 5))
        self.attachScreenshot(named: "edge-\(appearance)-short")
        let start = app.coordinate(withNormalizedOffset: CGVector(dx: 0.63, dy: 0.74))
        let end = app.coordinate(withNormalizedOffset: CGVector(dx: 0.63, dy: 0.47))
        func scroll() {
            start.press(forDuration: 0.12, thenDragTo: end, withVelocity: .slow, thenHoldForDuration: 0.25)
        }
        let resting = flight.frame
        scroll()
        XCTAssertEqual(flight.frame.minY, resting.minY, accuracy: 2)
        tabs.buttons["Finished 122"].tap()
        let first = app.buttons["chat-activity-child-agent:main:subagent:activity-visit-120"]
        XCTAssertTrue(first.waitForExistence(timeout: 5))
        self.attachScreenshot(named: "edge-\(appearance)-rest")
        let initial = first.frame
        scroll()
        XCTAssertEqual(tabs.frame, header)
        XCTAssertTrue(!first.exists || first.frame.minY < initial.minY - 30)
        self.attachScreenshot(named: "edge-\(appearance)-scrolled")
        tabs.buttons["Running 2"].tap()
        XCTAssertTrue(flight.isHittable)
        self.revealStop(flight)
        app.buttons["Stop"].firstMatch.tap()
        XCTAssertTrue(tabs.buttons["Finished 123"].waitForExistence(timeout: 5))
        hotels.press(forDuration: 1)
        app.buttons["Stop"].firstMatch.tap()
        XCTAssertTrue(tabs.buttons["Finished 124"].waitForExistence(timeout: 5))
    }

    func testNativeSubagentConversation() throws {
        self.continueAfterFailure = false
        self.launchApp(for: Self.activityTarget, additionalArguments: [
            "--openclaw-activity-fixture", "--openclaw-native-child-chat-fixture",
        ])
        let app = try XCTUnwrap(self.app)
        let tabs = app.segmentedControls.firstMatch
        let back = app.buttons["Back"].firstMatch
        let title = app.descendants(matching: .any)["chat-header-title"].firstMatch
        let stop = app.buttons["chat-stop-response"].firstMatch
        let transcript = app.collectionViews["chat-transcript"].firstMatch
        func row(_ name: String) -> XCUIElement {
            app
                .buttons["chat-activity-child-agent:main:subagent:activity-" + name]
        }
        func openList() {
            let pill = self.activityPill("subagents", in: app)
            XCTAssertTrue(pill.waitForExistence(timeout: 8))
            pill.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5)).tap()
            XCTAssertTrue(tabs.waitForExistence(timeout: 5))
        }
        func read(_ text: String) -> XCUIElement {
            app.staticTexts.matching(NSPredicate(format: "label CONTAINS %@", text)).firstMatch
        }
        func visible(_ text: XCUIElement) -> Bool {
            text.exists && text.frame.midY > app.buttons["Chat actions"].firstMatch.frame.maxY && text.frame.midY < app
                .frame
                .maxY - 90
        }
        openList()
        let flights = row("flights")
        XCTAssertTrue(flights.waitForExistence(timeout: 5))
        XCTAssertFalse(flights.label.contains("Checking the bag fee"))
        self.attachScreenshot(named: "native-child-01-list")
        self.revealStop(flights)
        XCTAssertTrue(app.buttons["Stop"].firstMatch.waitForExistence(timeout: 5))
        self.attachScreenshot(named: "native-child-02-swipe")
        flights.swipeRight(velocity: .slow)
        flights.press(forDuration: 1)
        XCTAssertTrue(app.buttons["Stop"].firstMatch.waitForExistence(timeout: 5))
        self.attachScreenshot(named: "native-child-03-menu")
        app.coordinate(withNormalizedOffset: CGVector(dx: 0.04, dy: 0.45)).tap()
        flights.tap()
        XCTAssertTrue(back.waitForExistence(timeout: 8))
        XCTAssertTrue(title.waitForExistence(timeout: 8))
        XCTAssertEqual(title.label, "Compare nonstop flights from San Francisco to Lisbon")
        XCTAssertGreaterThan(title.frame.height, 30, "The long name must actually wrap in the chat header")
        XCTAssertFalse(app.descendants(matching: .any)["chat-header-subtitle"].firstMatch.exists)
        XCTAssertTrue(stop.waitForExistence(timeout: 10))
        let order = read("Compare round-trip flights for May")
        for _ in 0..<5 where !visible(order) {
            transcript.swipeDown(velocity: .fast)
        }
        XCTAssertTrue(visible(order))
        self.attachScreenshot(named: "native-child-04-running-top")
        let titleAtTop = title.frame
        let menuAtTop = app.buttons["Chat actions"].firstMatch.frame
        let delta = read("The first fare includes a checked bag")
        for _ in 0..<5 where !visible(delta) {
            transcript.swipeUp(velocity: .fast)
        }
        XCTAssertTrue(visible(delta))
        XCTAssertFalse(visible(order))
        XCTAssertEqual(title.frame.midY, titleAtTop.midY, accuracy: 2)
        self.attachScreenshot(named: "native-child-05-running-scrolled")
        stop.tap()
        let mark = app.descendants(matching: .any)["chat-header-subtitle"].firstMatch
        XCTAssertTrue(mark.waitForExistence(timeout: 6))
        XCTAssertTrue(mark.label.contains("Stopped"))
        XCTAssertLessThan(title.frame.height, 30, "A terminal title must occupy one line above its status")
        XCTAssertEqual(title.frame.minX, titleAtTop.minX, accuracy: 1)
        XCTAssertEqual(app.buttons["Chat actions"].firstMatch.frame, menuAtTop)
        XCTAssertTrue(stop.waitForNonExistence(timeout: 6))
        self.attachScreenshot(named: "native-child-06-stopped")
        back.tap()
        XCTAssertTrue(title.waitForNonExistence(timeout: 5))
        XCTAssertFalse(tabs.exists)
        openList()
        tabs.buttons["Finished 3"].tap()
        XCTAssertTrue(flights.label.contains("Stopped"))
        row("packing").tap()
        XCTAssertTrue(read("Take the 7:41 from Rossio").waitForExistence(timeout: 8))
        XCTAssertTrue(read("Worked for 3m").waitForExistence(timeout: 5))
        XCTAssertFalse(mark.exists)
        XCTAssertFalse(stop.exists)
        self.attachScreenshot(named: "native-child-07-finished")
        let edge = app.coordinate(withNormalizedOffset: CGVector(dx: 0.002, dy: 0.54))
        edge.press(forDuration: 0.05, thenDragTo: app.coordinate(withNormalizedOffset: CGVector(dx: 0.9, dy: 0.54)))
        XCTAssertTrue(title.waitForNonExistence(timeout: 6), "Native edge-back must pop the child, not open the drawer")
        XCTAssertFalse(tabs.exists)
        openList()
        tabs.buttons["Finished 3"].tap()
        row("tickets").tap()
        XCTAssertTrue(read("Check whether two morning tickets").waitForExistence(timeout: 8))
        XCTAssertTrue(mark.label.contains("Failed"))
        XCTAssertEqual(title.frame.minX, titleAtTop.minX, accuracy: 1)
        XCTAssertEqual(mark.frame.minX, title.frame.minX, accuracy: 1)
        XCTAssertFalse(stop.exists)
        self.attachScreenshot(named: "native-child-08-failed")
        back.tap()
        openList()
        let hotels = row("hotels")
        hotels.press(forDuration: 1)
        app.buttons["Stop"].firstMatch.tap()
        XCTAssertTrue(tabs.buttons["Finished 4"].waitForExistence(timeout: 8))
    }

    func testSubagentBackKeepsActiveVoiceNoteInItsChat() throws {
        self.continueAfterFailure = false
        XCUIApplication().resetAuthorizationStatus(for: .microphone)
        self.launchApp(for: Self.activityTarget, additionalArguments: [
            "--openclaw-activity-fixture", "--openclaw-native-child-chat-fixture", "--openclaw-voice-note-fixture",
        ])
        let app = try XCTUnwrap(self.app)
        let pill = self.activityPill("subagents", in: app)
        XCTAssertTrue(pill.waitForExistence(timeout: 8))
        pill.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5)).tap()
        let flights = app.buttons["chat-activity-child-agent:main:subagent:activity-flights"]
        XCTAssertTrue(flights.waitForExistence(timeout: 5))
        flights.tap()
        let back = app.buttons["Back"].firstMatch
        XCTAssertTrue(back.waitForExistence(timeout: 8))
        let microphone = app.buttons["chat-dictation-control"]
        XCTAssertTrue(microphone.waitForExistence(timeout: 5))
        microphone.press(forDuration: 0.8)
        let record = app.buttons["Record Voice Note"]
        XCTAssertTrue(record.waitForExistence(timeout: 5))
        record.tap()
        let alert = XCUIApplication(bundleIdentifier: "com.apple.springboard").alerts.firstMatch
        let allow = alert.buttons["Allow"].firstMatch
        XCTAssertTrue(allow.wait(for: \.isHittable, toEqual: true, timeout: 8))
        allow.tap()
        let finish = app.buttons["Finish voice note"]
        XCTAssertTrue(finish.waitForExistence(timeout: 8))

        let title = app.descendants(matching: .any).matching(identifier: "chat-header-title")
            .matching(NSPredicate(format: "label == %@", "Compare nonstop flights from San Francisco to Lisbon"))
            .firstMatch
        XCTAssertTrue(title.exists)
        XCTAssertFalse(back.isEnabled, "Back must not pop while the child owns the recording")
        // Start across transcript text, not a tool row that can present a sheet when back is disabled.
        let toolSheet = app.descendants(matching: .any)["chat-tool-sheet"].firstMatch
        XCTAssertFalse(toolSheet.exists)
        let edge = app.coordinate(withNormalizedOffset: CGVector(dx: 0.002, dy: 0.25))
        let edgeEnd = app.coordinate(withNormalizedOffset: CGVector(dx: 0.9, dy: 0.25))
        let backCenter = back.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5))
        edge.press(forDuration: 0.05, thenDragTo: edgeEnd)
        XCTAssertTrue(title.exists, "Edge-back must also keep the child route while recording")
        XCTAssertFalse(toolSheet.exists)
        self.waitForHittable(true, of: finish)
        self.attachScreenshot(named: "subagent-edge-back-recording")
        finish.tap()
        let voiceNote = app.staticTexts["Voice note"]
        XCTAssertTrue(voiceNote.waitForExistence(timeout: 8))
        XCTAssertTrue(finish.waitForNonExistence(timeout: 5))
        // This offline fixture cannot persist the attachment in a durable session draft.
        XCTAssertFalse(back.isEnabled)
        backCenter.tap()
        XCTAssertTrue(title.exists, "Back must keep the child route with an unsaved attachment")
        edge.press(forDuration: 0.05, thenDragTo: edgeEnd)
        XCTAssertTrue(voiceNote.exists, "Edge-back must also preserve the unsaved attachment")
        XCTAssertTrue(title.exists)
        XCTAssertFalse(toolSheet.exists)
        let removeVoiceNote = app.buttons.matching(NSPredicate(
            format: "label BEGINSWITH %@", "Remove attachment: voice-note-")).firstMatch
        XCTAssertTrue(removeVoiceNote.waitForExistence(timeout: 5))
        removeVoiceNote.tap()
        XCTAssertTrue(voiceNote.waitForNonExistence(timeout: 5))
        self.waitForEnabled(back)
        edge.press(forDuration: 0.05, thenDragTo: edgeEnd)
        XCTAssertTrue(back.waitForNonExistence(timeout: 5))
        XCTAssertTrue(title.waitForNonExistence(timeout: 5))

        XCTAssertTrue(pill.waitForExistence(timeout: 5))
        pill.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5)).tap()
        XCTAssertTrue(flights.waitForExistence(timeout: 5))
        flights.tap()
        XCTAssertTrue(title.waitForExistence(timeout: 8))
        self.waitForEnabled(back)
        backCenter.tap()
        XCTAssertTrue(back.waitForNonExistence(timeout: 5))
        XCTAssertTrue(title.waitForNonExistence(timeout: 5))
    }

    func testWaitingSubagentRemainsInRunningAndOffersStop() throws {
        self.launchApp(for: Self.activityTarget, additionalArguments: [
            "--openclaw-activity-fixture", "--openclaw-native-child-chat-fixture",
            "--openclaw-subagent-waiting-fixture",
        ])
        let app = try XCTUnwrap(self.app)
        self.activityPill("subagents", in: app).tap()
        let tabs = app.segmentedControls.firstMatch
        XCTAssertTrue(tabs.buttons["Running 2"].waitForExistence(timeout: 5))
        XCTAssertTrue(tabs.buttons["Finished 2"].exists)
        let row = app.buttons["chat-activity-child-agent:main:subagent:activity-flights"]
        XCTAssertTrue(row.isHittable)
        XCTAssertTrue(row.label.contains("Waiting"))
        self.attachScreenshot(named: "waiting-child-listed")
        self.revealStop(row)
        let stop = app.buttons["Stop"].firstMatch
        XCTAssertTrue(stop.waitForExistence(timeout: 5))
        XCTAssertEqual(stop.label, "Stop")
        self.attachScreenshot(named: "waiting-child-swipe")
        stop.tap()
        XCTAssertTrue(tabs.buttons["Running 1"].waitForExistence(timeout: 5))
        XCTAssertFalse(row.exists)
        let hotel = app.buttons["chat-activity-child-agent:main:subagent:activity-hotels"]
        self.revealStop(hotel)
        XCTAssertTrue(stop.waitForExistence(timeout: 5))
        XCTAssertEqual(stop.label, "Stop")
        self.attachScreenshot(named: "one-line-child-swipe")
        hotel.swipeRight(velocity: .slow)
        tabs.buttons["Finished 3"].tap()
        XCTAssertTrue(row.label.contains("Stopped"))
    }

    func testNativeSubagentSwipeStopsWithoutLeavingList() throws {
        self.launchApp(
            for: Self.activityTarget, appearance: "light",
            additionalArguments: ["--openclaw-activity-fixture", "--openclaw-native-child-chat-fixture"])
        let app = try XCTUnwrap(self.app)
        self.activityPill("subagents", in: app).tap()
        let row = app.buttons["chat-activity-child-agent:main:subagent:activity-flights"]
        XCTAssertTrue(row.waitForExistence(timeout: 5))
        self.revealStop(row)
        let hotels = app.buttons["chat-activity-child-agent:main:subagent:activity-hotels"]
        XCTAssertTrue(hotels.exists)
        XCTAssertEqual(app.buttons["Stop"].firstMatch.label, "Stop")
        self.attachScreenshot(named: "light-child-swipe")
        app.buttons["Stop"].firstMatch.tap()
        let tabs = app.segmentedControls.firstMatch
        XCTAssertTrue(tabs.buttons["Finished 3"].waitForExistence(timeout: 5))
        XCTAssertFalse(row.exists)
        XCTAssertTrue(hotels.isHittable)
        tabs.buttons["Finished 3"].tap()
        XCTAssertTrue(row.label.contains("Stopped"))
        XCTAssertFalse(hotels.exists)
        tabs.buttons["Running 1"].tap()
        let start = hotels.coordinate(withNormalizedOffset: CGVector(dx: 0.98, dy: 0.5))
        let end = hotels.coordinate(withNormalizedOffset: CGVector(dx: 0.02, dy: 0.5))
        start.press(forDuration: 0.08, thenDragTo: end, withVelocity: .fast, thenHoldForDuration: 0.1)
        XCTAssertTrue(tabs.buttons["Finished 4"].waitForExistence(timeout: 6))
        XCTAssertFalse(hotels.exists)
        tabs.buttons["Finished 4"].tap()
        XCTAssertTrue(hotels.waitForExistence(timeout: 5))
        XCTAssertTrue(hotels.label.contains("Stopped"))
    }

    func testActivityPillsSitInOneRowAboveTheComposer() throws {
        launchApp(for: Self.activityTarget, additionalArguments: ["--openclaw-activity-fixture"])
        let app = try XCTUnwrap(self.app)
        let subagents = self.activityPill("subagents", in: app)
        let goal = self.activityPill("goal", in: app)
        let progress = self.activityPill("progress", in: app)
        XCTAssertTrue(progress.waitForExistence(timeout: 8))
        XCTAssertTrue(subagents.waitForExistence(timeout: 5))
        XCTAssertTrue(goal.exists)
        attachScreenshot(named: "activity-pills-row")
        // His web order: subagents, Goal, task progress; one line, never a second row.
        XCTAssertLessThan(subagents.frame.minX, goal.frame.minX)
        XCTAssertLessThan(goal.frame.minX, progress.frame.minX)
        XCTAssertLessThanOrEqual(abs(subagents.frame.midY - progress.frame.midY), 1)
        XCTAssertEqual(subagents.label, "2 subagents working")
        XCTAssertTrue(goal.label.hasPrefix("Goal active: Plan a week in Lisbon"))
        XCTAssertTrue(progress.label.hasPrefix(
            "Task progress, Compare flights and hotel reviews, 2 of 5 completed"))
        // The row rests on the composer, never under it.
        let surface = app.otherElements["chat-composer-surface"]
        XCTAssertTrue(surface.exists)
        XCTAssertLessThanOrEqual(progress.frame.maxY, surface.frame.minY)
        let leading = surface.frame.minX
        XCTAssertEqual(subagents.frame.minX, leading, accuracy: 1)
        assertMinimumTouchTarget(goal)
        // The old wide bar is gone above the composer.
        XCTAssertFalse(app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", "Plan, ")).firstMatch.exists)

        if UIDevice.current.userInterfaceIdiom == .phone {
            self.chatMessageInput(in: app).tap()
            XCTAssertTrue(app.keyboards.firstMatch.waitForExistence(timeout: 5))
            XCTAssertEqual(surface.frame.minX, leading, accuracy: 1)
            XCTAssertEqual(subagents.frame.minX, leading, accuracy: 1)
        }
    }

    func testActivityPillsOpenTheirSheetsAndKeepTheDraft() throws {
        launchApp(for: Self.activityTarget, additionalArguments: ["--openclaw-activity-fixture"])
        let app = try XCTUnwrap(self.app)
        let input = chatMessageInput(in: app)
        XCTAssertTrue(input.waitForExistence(timeout: 8))
        input.tap()
        input.typeText("Parent draft")
        let goal = self.activityPill("goal", in: app)
        XCTAssertTrue(goal.waitForExistence(timeout: 5))
        goal.tap()

        let close = app.buttons["chat-activity-sheet-close"]
        XCTAssertTrue(close.waitForExistence(timeout: 5))
        XCTAssertTrue(app.staticTexts["chat-activity-goal-objective"].exists)
        // Close sits on the leading side of the bar.
        XCTAssertLessThan(close.frame.midX, app.frame.midX)
        attachScreenshot(named: "activity-sheet-goal")
        close.tap()
        XCTAssertTrue(close.waitForNonExistence(timeout: 5))

        self.activityPill("progress", in: app).tap()
        XCTAssertTrue(app.staticTexts["2 of 5 completed"].waitForExistence(timeout: 5))
        app.buttons["Sheet Grabber"].swipeUp()
        XCTAssertTrue(app.staticTexts["Outline each day"].waitForExistence(timeout: 5))
        attachScreenshot(named: "activity-sheet-progress")
        close.tap()
        XCTAssertTrue(close.waitForNonExistence(timeout: 5))

        self.activityPill("subagents", in: app).tap()
        let tabs = app.segmentedControls.firstMatch
        XCTAssertTrue(tabs.buttons["Running 2"].waitForExistence(timeout: 5))
        let tabFrame = tabs.frame
        tabs.buttons["Finished 1"].tap()
        let packing = app.buttons["chat-activity-child-agent:main:subagent:activity-packing"]
        XCTAssertTrue(packing.exists)
        // A finished row says how it ended and how long it ran.
        XCTAssertTrue(packing.label.contains("Done"))
        XCTAssertTrue(packing.label.contains("2m 30s"))
        XCTAssertEqual(tabs.frame, tabFrame)
        tabs.buttons["Running 2"].tap()
        attachScreenshot(named: "activity-sheet-subagents")
        let child = app.buttons["chat-activity-child-agent:main:subagent:activity-flights"]
        XCTAssertTrue(child.waitForExistence(timeout: 5))
        child.tap()
        let order = app.staticTexts.matching(NSPredicate(
            format: "label BEGINSWITH %@",
            "Compare round-trip fares from SFO to Lisbon")).firstMatch
        XCTAssertTrue(order.waitForExistence(timeout: 8))
        XCTAssertTrue(app.descendants(matching: .any)["chat-header-title"].firstMatch.exists)
        XCTAssertFalse(close.exists)
        app.buttons["Back"].firstMatch.tap()
        XCTAssertTrue(self.activityPill("subagents", in: app).waitForExistence(timeout: 5))
        XCTAssertFalse(tabs.exists)

        XCTAssertTrue((input.value as? String ?? "").contains("Parent draft"))
    }

    func testTaskProgressActionsFloatInOneRow() throws {
        launchApp(for: Self.activityTarget, additionalArguments: ["--openclaw-activity-fixture"])
        let app = try XCTUnwrap(self.app)
        let pill = self.activityPill("progress", in: app)
        XCTAssertTrue(pill.waitForExistence(timeout: 8))
        pill.tap()
        let clear = app.buttons["chat-activity-progress-clear"]
        let refresh = app.buttons["chat-activity-progress-refresh"]
        let dismiss = app.buttons["chat-activity-progress-dismiss"]
        XCTAssertTrue(dismiss.waitForExistence(timeout: 5))
        XCTAssertTrue(clear.exists && refresh.exists)
        // One row as on the Goal sheet: the destructive action alone on the leading side.
        XCTAssertLessThanOrEqual(abs(clear.frame.midY - dismiss.frame.midY), 1)
        XCTAssertLessThanOrEqual(abs(refresh.frame.midY - dismiss.frame.midY), 1)
        XCTAssertLessThan(clear.frame.maxX, app.frame.midX)
        XCTAssertLessThan(refresh.frame.maxX, dismiss.frame.minX)
        XCTAssertEqual(clear.label, "Clear saved plan for everyone")
        XCTAssertEqual(refresh.label, "Refresh plan")
        XCTAssertEqual(dismiss.label, "Hide plan")
        assertMinimumTouchTarget(clear)
        attachScreenshot(named: "activity-sheet-progress-actions")
        clear.tap()
        XCTAssertTrue(app.staticTexts["Clear the saved plan for everyone in this chat?"].waitForExistence(timeout: 5))
        // A popover drops its Cancel button; a tap outside it does the same.
        let cancel = app.buttons["Cancel"].firstMatch
        if cancel.exists {
            cancel.tap()
        } else {
            app.navigationBars.staticTexts["Task progress"].firstMatch.tap()
        }
        XCTAssertTrue(dismiss.waitForExistence(timeout: 5))
        // The count sits under the title.
        XCTAssertTrue(app.staticTexts["2 of 5 completed"].exists)
        // A refresh in progress holds the Refresh button until the plan settles.
        XCTAssertTrue(refresh.isEnabled)
        refresh.tap()
        let busy = XCTNSPredicateExpectation(predicate: NSPredicate(format: "isEnabled == false"), object: refresh)
        XCTAssertEqual(XCTWaiter.wait(for: [busy], timeout: 5), .completed)
        dismiss.tap()
        XCTAssertTrue(pill.waitForNonExistence(timeout: 5))
    }

    func testTaskProgressPillMenuRefreshesOnceAndHidesOnlyThePlan() throws {
        self.launchApp(for: Self.activityTarget, additionalArguments: [
            "--openclaw-activity-fixture", "--openclaw-activity-fixture-status-marks",
        ])
        let app = try XCTUnwrap(self.app)
        let pill = self.activityPill("progress", in: app)
        XCTAssertTrue(pill.waitForExistence(timeout: 8))
        pill.press(forDuration: 1)
        let hide = app.buttons["Hide"]
        let refresh = app.buttons["Refresh"]
        let turnOff = app.buttons["Don’t Show Again"]
        XCTAssertTrue(turnOff.waitForExistence(timeout: 5))
        XCTAssertLessThan(hide.frame.midY, refresh.frame.midY)
        XCTAssertLessThan(refresh.frame.midY, turnOff.frame.midY)
        XCTAssertFalse(app.buttons["chat-activity-progress-clear"].exists)
        refresh.tap()
        XCTAssertTrue(turnOff.waitForNonExistence(timeout: 5))
        XCTAssertTrue(pill.label.contains("Updating saved progress"))
        pill.press(forDuration: 1)
        XCTAssertTrue(hide.waitForExistence(timeout: 5))
        XCTAssertFalse(refresh.isEnabled)
        hide.tap()
        XCTAssertTrue(pill.waitForNonExistence(timeout: 5))
        XCTAssertTrue(self.activityPill("subagents", in: app).exists)
    }

    func testTaskProgressMenuTurnsTheFeatureOff() throws {
        launchApp(for: Self.activityTarget, additionalArguments: ["--openclaw-activity-fixture"])
        let app = try XCTUnwrap(self.app)
        let pill = self.activityPill("progress", in: app)
        XCTAssertTrue(pill.waitForExistence(timeout: 8))
        pill.tap()
        let menu = app.buttons["chat-activity-progress-menu"]
        XCTAssertTrue(menu.waitForExistence(timeout: 5))
        // Top right, as on the web chat's task progress.
        XCTAssertGreaterThan(menu.frame.minX, app.frame.midX)
        menu.tap()
        let turnOff = app.buttons["Don’t show task progress again"]
        XCTAssertTrue(turnOff.waitForExistence(timeout: 5))
        turnOff.tap()
        XCTAssertTrue(pill.waitForNonExistence(timeout: 5))
        XCTAssertTrue(self.activityPill("goal", in: app).exists)
    }

    func testGoalPillMenuChangesOnlyConfirmedGoals() throws {
        self.continueAfterFailure = false
        self.launchApp(for: Self.activityTarget, additionalArguments: [
            "--openclaw-activity-fixture", "--openclaw-activity-fixture-goal-only", "--openclaw-goal-controls-fixture",
        ])
        let app = try XCTUnwrap(self.app)
        let pill = self.activityPill("goal", in: app)
        XCTAssertTrue(pill.waitForExistence(timeout: 8))
        pill.press(forDuration: 1)
        self.attachScreenshot(named: "goal-pill-menu")
        XCTAssertTrue(app.buttons["Pause"].waitForExistence(timeout: 3))
        XCTAssertFalse(app.buttons["Resume"].exists)
        app.buttons["Pause"].tap()
        XCTAssertTrue(self.waitForLabelPrefix("Goal paused:", on: pill))
        pill.press(forDuration: 1)
        XCTAssertFalse(app.buttons["Pause"].exists)
        self.attachScreenshot(named: "goal-pill-resume")
        app.buttons["Resume"].tap()
        XCTAssertTrue(self.waitForLabelPrefix("Goal active:", on: pill))
        pill.tap()
        XCTAssertTrue(app.staticTexts["chat-activity-goal-objective"].waitForExistence(timeout: 3))
        app.buttons["chat-activity-sheet-close"].tap()
        let question = app.staticTexts["Delete this goal?"]
        pill.press(forDuration: 1)
        app.buttons["Clear Goal"].tap()
        XCTAssertTrue(question.waitForExistence(timeout: 3))
        if app.buttons["Cancel"].exists {
            app.buttons["Cancel"].tap()
        } else {
            app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.15)).tap()
        }
        XCTAssertTrue(question.waitForNonExistence(timeout: 3))
        XCTAssertTrue(pill.exists)
        pill.press(forDuration: 1)
        app.buttons["Clear Goal"].tap()
        app.buttons["Delete goal"].tap()
        XCTAssertTrue(pill.waitForNonExistence(timeout: 5))
    }

    func testFailedGoalPillActionKeepsConfirmedStatus() throws {
        self.launchApp(for: Self.activityTarget, appearance: "light", additionalArguments: [
            "--openclaw-activity-fixture", "--openclaw-activity-fixture-goal-only", "--openclaw-goal-controls-fixture",
            "--openclaw-activity-fixture-failures",
        ])
        let app = try XCTUnwrap(self.app)
        let pill = self.activityPill("goal", in: app)
        pill.press(forDuration: 1)
        app.buttons["Pause"].tap()
        XCTAssertTrue(app.alerts.staticTexts["Couldn’t change the goal. Review its status and try again."]
            .waitForExistence(timeout: 5))
        self.attachScreenshot(named: "goal-pill-error")
        app.alerts.buttons["OK"].tap()
        XCTAssertTrue(self.waitForLabelPrefix("Goal active:", on: pill))
    }

    func testGoalControlsReflectConfirmedChanges() throws {
        let flags = [
            "--openclaw-activity-fixture",
            "--openclaw-activity-fixture-goal-only",
            "--openclaw-goal-controls-fixture",
        ]
        self.launchApp(for: Self.activityTarget, additionalArguments: flags)
        let app = try XCTUnwrap(self.app)
        let pill = self.activityPill("goal", in: app)
        XCTAssertTrue(pill.waitForExistence(timeout: 8))
        pill.tap()
        app.buttons["Pause goal"].tap()
        let status = app.staticTexts["chat-goal-status"]
        XCTAssertTrue(self.waitForLabelPrefix("Paused · ", on: status))
        self.attachScreenshot(named: "goal-proof-paused")
        app.buttons["Resume goal"].tap()
        XCTAssertTrue(self.waitForLabelPrefix("Active · ", on: status))
        self.attachScreenshot(named: "goal-proof-sheet-after")
        app.buttons["chat-activity-sheet-close"].tap()
        self.chatMessageInput(in: app).tap()
        XCTAssertTrue(pill.label.hasPrefix("Goal active:"))
        self.attachScreenshot(named: "goal-proof-pill-after")
        pill.tap()
        let objective = app.staticTexts["chat-activity-goal-objective"]
        let restingTop = objective.frame.minY
        app.buttons["Edit goal"].tap()
        let save = app.buttons["Save"]
        XCTAssertFalse(save.isEnabled)
        let field = app.descendants(matching: .any)["Goal text"].firstMatch
        XCTAssertTrue(app.keyboards.firstMatch.waitForExistence(timeout: 5))
        field.typeText(" Discard this.")
        app.buttons["Cancel"].tap()
        XCTAssertFalse(objective.label.contains("Discard this"))
        XCTAssertEqual(objective.frame.minY, restingTop, accuracy: 12, "Cancel restores the compact Goal sheet")
        app.buttons["Edit goal"].tap()
        field.typeText(" Keep it concise.")
        XCTAssertTrue(save.isEnabled)
        XCTAssertTrue(app.keyboards.firstMatch.waitForExistence(timeout: 5))
        let editing = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
        editing.name = "goal-proof-edit"
        editing.lifetime = .keepAlways
        add(editing)
        save.tap()
        XCTAssertTrue(objective.label.contains("Keep it concise"))
        // Saving a longer prompt can grow the fitted sheet; the editor does not stay on screen.
        XCTAssertTrue(field.waitForNonExistence(timeout: 5))
        XCTAssertTrue(app.buttons["Edit goal"].isHittable)
        let delete = app.buttons["chat-goal-delete"]
        delete.tap()
        let question = app.staticTexts["Delete this goal?"]
        XCTAssertTrue(question.waitForExistence(timeout: 5))
        self.attachScreenshot(named: "goal-proof-delete-confirm")
        // A compact confirmation can be dismissed by tapping outside it.
        if app.buttons["Cancel"].exists {
            app.buttons["Cancel"].tap()
        } else {
            app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.15)).tap()
        }
        delete.tap()
        app.buttons.matching(NSPredicate(format: "label == %@ AND identifier != %@", "Delete goal", "chat-goal-delete"))
            .firstMatch.tap()
        XCTAssertTrue(pill.waitForNonExistence(timeout: 5))
        XCTAssertFalse(app.buttons["chat-activity-sheet-close"].exists)
    }

    private func waitForLabelPrefix(_ prefix: String, on element: XCUIElement) -> Bool {
        let condition = XCTNSPredicateExpectation(
            predicate: NSPredicate(format: "label BEGINSWITH %@", prefix),
            object: element)
        return XCTWaiter.wait(for: [condition], timeout: 5) == .completed
    }

    func testGoalRequestFailuresKeepTheGoalAndDraft() throws {
        self.launchApp(for: Self.activityTarget, appearance: "light", additionalArguments: [
            "--openclaw-activity-fixture", "--openclaw-activity-fixture-goal-only", "--openclaw-goal-controls-fixture",
            "--openclaw-activity-fixture-failures",
        ])
        let app = try XCTUnwrap(self.app)
        self.activityPill("goal", in: app).tap()
        self.attachScreenshot(named: "goal-proof-light")
        app.buttons["Pause goal"].tap()
        XCTAssertTrue(app.staticTexts["Couldn’t change the goal. Review its status and try again."]
            .waitForExistence(timeout: 5))
        XCTAssertTrue(self.waitForLabelPrefix("Active · ", on: app.staticTexts["chat-goal-status"]))
        app.buttons["Edit goal"].tap()
        let field = app.descendants(matching: .any)["Goal text"].firstMatch
        field.typeText(" Keep this draft.")
        app.buttons["Save"].tap()
        XCTAssertTrue(app.staticTexts["Couldn’t save the goal. Try again."].waitForExistence(timeout: 5))
        XCTAssertTrue((field.value as? String)?.contains("Keep this draft") == true)
    }

    func testActivitySheetsShowFailuresInPlace() throws {
        launchApp(
            for: Self.activityTarget,
            additionalArguments: ["--openclaw-activity-fixture", "--openclaw-activity-fixture-failures"])
        let app = try XCTUnwrap(self.app)
        let subagents = self.activityPill("subagents", in: app)
        XCTAssertTrue(subagents.waitForExistence(timeout: 8))
        subagents.tap()
        // The roster still shows the children; only the full list failed, and says so where it would be.
        XCTAssertTrue(app.staticTexts["Couldn’t load every subagent."].waitForExistence(timeout: 5))
        XCTAssertTrue(app.buttons["chat-activity-try-again"].exists)
        app.buttons["chat-activity-child-agent:main:subagent:activity-hotels"].tap()
        XCTAssertTrue(app.descendants(matching: .any)["chat-header-title"].firstMatch
            .waitForExistence(timeout: 5))
        XCTAssertFalse(app.buttons["chat-activity-sheet-close"].exists)
        XCTAssertTrue(app.buttons["Back"].firstMatch.isHittable)
    }

    func testBrowseLinkedPullRequestsFromPill() throws {
        let date = try Date.ISO8601FormatStyle().parse("2026-03-18T12:00:00Z")
        let dateLabel = date.formatted(.dateTime.month(.abbreviated).day())
        let overview = try JSONSerialization.data(withJSONObject: [[
            "url": "https://github.com/paper-trail/review-notes/pull/148", "createdAt": date.ISO8601Format(),
        ]])
        let fixture = try [
            "--openclaw-reset-onboarding",
            "--openclaw-activity-fixture",
            "--openclaw-activity-fixture-pr-only",
            "--pr-reader-fixtures",
            XCTUnwrap(String(bytes: overview, encoding: .utf8)),
        ]
        for style in ["light", "dark"] {
            self.launchApp(for: Self.activityTarget, appearance: style, additionalArguments: fixture)
            let app = try XCTUnwrap(self.app)
            let first = self.activityPill("pr-paper-trail/review-notes#148", in: app)
            XCTAssertTrue(first.waitForExistence(timeout: 8))
            first.tap()
            let title = app.staticTexts["chat-activity-pr-title"]
            XCTAssertTrue(title.waitForExistence(timeout: 5))
            XCTAssertTrue(app.staticTexts[dateLabel].waitForExistence(timeout: 5))
            self.attachScreenshot(named: "pr-entry-" + style)
            let back = app.navigationBars["Pull request"].buttons.element(boundBy: 0)
            XCTAssertNotEqual(back.identifier, "chat-activity-sheet-close")
            back.tap()
            let rows = app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH %@", "chat-pr-list-"))
            let draft = rows["chat-pr-list-paper-trail/review-notes#32"]
            XCTAssertTrue(draft.waitForExistence(timeout: 5))
            XCTAssertTrue(draft.label.contains("Draft"))
            XCTAssertTrue(draft.label.contains("paperbird"))
            let visited = rows["chat-pr-list-paper-trail/review-notes#148"]
            XCTAssertTrue(visited.label.contains("Open") && visited.label.contains("Checks passed"))
            XCTAssertTrue(visited.label.contains("paperbird") && visited.label.contains("Opened \(dateLabel)"))
            XCTAssertFalse(draft.label.contains(dateLabel))
            XCTAssertTrue(rows["chat-pr-list-paper-trail/review-notes#9"].label.contains("Merged"))
            let failing = rows["chat-pr-list-paper-trail/review-notes#7"]
            XCTAssertTrue(failing.label.contains("Checks failed") && failing.label.contains("603 lines added"))
            XCTAssertFalse(draft.label.contains("Checks"))
            XCTAssertTrue(draft.label.contains("12 lines added"))
            // The longest title stops at two lines, the same height as a title that just wraps once.
            XCTAssertEqual(
                failing.frame.height,
                rows["chat-pr-list-paper-trail/review-notes#148"].frame.height,
                accuracy: 1)
            self.attachScreenshot(named: "pr-list-" + style)
            draft.tap()
            XCTAssertEqual(title.label, "Describe the review preview")
            self.attachScreenshot(named: "pr-next-" + style)
            if style == "dark" {
                app.buttons["chat-activity-pr-menu"].tap()
                app.buttons["Hide"].tap()
                XCTAssertTrue(first.wait(for: \.isHittable, toEqual: true, timeout: 5))
                XCTAssertFalse(self.activityPill("pr-paper-trail/review-notes#32", in: app).exists)
                first.tap()
                back.tap()
                XCTAssertTrue(draft.waitForExistence(timeout: 5))
                app.buttons["chat-activity-sheet-close"].tap()
                app.buttons["Chat actions"].tap()
                app.buttons["Hidden Pull Requests"].tap()
                app.buttons["Show #32"].tap()
                XCTAssertTrue(self.activityPill("pr-paper-trail/review-notes#32", in: app).waitForExistence(timeout: 5))
            }
        }
        self.launchApp(
            for: Self.activityTarget,
            additionalArguments: fixture + ["--openclaw-activity-fixture-pr-alternate"])
        let alternate = try XCTUnwrap(self.app)
        let running = self.activityPill("pr-paper-trail/review-notes#148", in: alternate)
        XCTAssertTrue(running.waitForExistence(timeout: 8))
        running.tap()
        alternate.navigationBars["Pull request"].buttons.element(boundBy: 0).tap()
        let runningRow = alternate.buttons["chat-pr-list-paper-trail/review-notes#148"]
        XCTAssertTrue(runningRow.waitForExistence(timeout: 5))
        XCTAssertTrue(runningRow.label.contains("Checks running"))
        XCTAssertFalse(alternate.buttons["chat-pr-list-paper-trail/review-notes#9"].label.contains("Checks"))
        self.attachScreenshot(named: "pr-list-running")
        self.launchApp(
            for: Self.activityTarget,
            additionalArguments: fixture + ["--openclaw-activity-fixture-single-pr"])
        let app = try XCTUnwrap(self.app)
        let only = self.activityPill("pr-paper-trail/review-notes#148", in: app)
        XCTAssertTrue(only.waitForExistence(timeout: 8))
        only.tap()
        let close = app.buttons["chat-activity-sheet-close"]
        XCTAssertTrue(close.waitForExistence(timeout: 5))
        close.tap()
        XCTAssertTrue(only.isHittable)
    }

    func testReopeningPullRequestKeepsReaderDetails() throws {
        let numbers = [148, 32, 32, 7, 148]
        let date = try Date.ISO8601FormatStyle().parse("2026-03-18T12:00:00Z")
        let avatar = UIGraphicsImageRenderer(size: CGSize(width: 24, height: 24)).pngData { context in
            UIColor.systemIndigo.setFill()
            context.fill(CGRect(x: 0, y: 0, width: 24, height: 24))
            UIColor.white.setFill()
            context.cgContext.fillEllipse(in: CGRect(x: 7, y: 7, width: 10, height: 10))
        }
        let docs = Set(numbers).map { [
            "url": "https://github.com/paper-trail/review-notes/pull/\($0)", "author": "paperbird",
            "createdAt": date.ISO8601Format(), "imageUrl": "data:image/png;base64," + avatar.base64EncodedString(),
        ] }
        let overview = try JSONSerialization.data(withJSONObject: docs)
        self.launchApp(for: Self.activityTarget, additionalArguments: [
            "--openclaw-activity-fixture", "--openclaw-activity-fixture-pr-only", "--openclaw-activity-fixture-slow",
            "--pr-reader-fixtures", String(decoding: overview, as: UTF8.self),
        ])
        let app = try XCTUnwrap(self.app)
        let dateLabel = app.staticTexts[date.formatted(.dateTime.month(.abbreviated).day())]
        var seen = Set<Int>()
        var missingOnRevisit: [Int] = []
        for (index, number) in numbers.enumerated() {
            let pill = self.activityPill("pr-paper-trail/review-notes#\(number)", in: app)
            XCTAssertTrue(pill.waitForExistence(timeout: 8))
            pill.tap()
            XCTAssertTrue(app.staticTexts["chat-activity-pr-title"].waitForExistence(timeout: 5))
            if !seen.insert(number).inserted, !dateLabel.exists { missingOnRevisit.append(number) }
            if index == 2 { self.attachScreenshot(named: "pr-revisit") }
            XCTAssertTrue(dateLabel.waitForExistence(timeout: 8))
            app.navigationBars["Pull request"].buttons.element(boundBy: 0).tap()
            app.buttons["chat-activity-sheet-close"].tap()
        }
        XCTAssertEqual(missingOnRevisit, [], "Opening a previously read PR should include its date immediately")
    }

    func testHideMergedAndClosedPullRequestPills() throws {
        var missingAction: [String] = []
        let fixture = [
            "--openclaw-reset-onboarding",
            "--openclaw-activity-fixture",
            "--openclaw-activity-fixture-pr-only",
            "--openclaw-activity-fixture-bulk-prs",
        ]
        for style in ["light", "dark"] {
            func launch() throws -> XCUIApplication {
                self.launchApp(for: Self.activityTarget, appearance: style, additionalArguments: fixture)
                return try XCTUnwrap(self.app)
            }
            var app = try launch()
            func pill(_ number: Int) -> XCUIElement {
                self
                    .activityPill("pr-paper-trail/review-notes#\(number)", in: app)
            }
            XCTAssertTrue(pill(11).waitForExistence(timeout: 8))
            let stale = [13, 14].filter { !pill($0).exists }
            if let first = stale.first {
                app.buttons["Chat actions"].tap()
                app.buttons["Hidden Pull Requests"].tap()
                app.buttons[stale.count == 2 ? "Show all" : "Show #\(first)"].tap()
                app = try launch()
                XCTAssertTrue(pill(11).waitForExistence(timeout: 8))
            }
            for number in 12...15 {
                XCTAssertTrue(pill(number).exists, "Missing initial PR #\(number)")
            }
            if style == "light" {
                pill(11).press(forDuration: 1)
            } else {
                pill(11).tap()
                app.buttons["chat-activity-pr-menu"].tap()
            }
            self.attachScreenshot(named: "bulk-menu-" + style)
            let bulk = app.buttons["Hide merged and closed"]
            guard bulk.waitForExistence(timeout: 5) else {
                missingAction.append(style)
                continue
            }
            bulk.tap()
            XCTAssertTrue(pill(13).waitForNonExistence(timeout: 5))
            XCTAssertFalse(pill(14).exists)
            XCTAssertTrue(pill(11).exists && pill(12).exists && pill(15).exists)
            self.attachScreenshot(named: "bulk-result-" + style)
            app = try launch()
            XCTAssertTrue(pill(11).waitForExistence(timeout: 8))
            XCTAssertTrue(pill(12).exists && pill(15).exists)
            XCTAssertFalse(pill(13).exists || pill(14).exists)
            app.buttons["Chat actions"].tap()
            app.buttons["Hidden Pull Requests"].tap()
            let show = app.buttons["Show all"]
            XCTAssertTrue(show.waitForExistence(timeout: 5))
            self.attachScreenshot(named: "bulk-restore-" + style)
            show.tap()
            XCTAssertTrue(pill(13).waitForExistence(timeout: 5))
            XCTAssertTrue(pill(11).exists && pill(12).exists && pill(14).exists && pill(15).exists)
            self.attachScreenshot(named: "bulk-restored-" + style)
        }
        XCTAssertEqual(missingAction, [], "Both PR menus must offer bulk hiding with two eligible pills")
        self.launchApp(for: Self.activityTarget, additionalArguments: Array(fixture.dropLast()))
        let app = try XCTUnwrap(self.app)
        let open = self.activityPill("pr-paper-trail/review-notes#148", in: app)
        XCTAssertTrue(open.waitForExistence(timeout: 8))
        open.press(forDuration: 1)
        let hide = app.buttons["Hide"]
        XCTAssertTrue(hide.waitForExistence(timeout: 5))
        XCTAssertFalse(app.buttons["Hide merged and closed"].exists)
        let copy = app.buttons["Copy link"]
        let github = app.buttons["Open on GitHub"]
        XCTAssertTrue(copy.exists && github.exists)
        XCTAssertLessThan(hide.frame.maxY, copy.frame.minY)
        XCTAssertLessThan(copy.frame.midY, github.frame.midY)
    }

    func testTranscriptPRChipOpensTheFullRepositoryTarget() throws {
        self.launchApp(for: Self.chatScreenshotTarget, additionalArguments: [
            "--openclaw-pr-links-fixture", "--openclaw-activity-fixture",
        ])
        let app = try XCTUnwrap(self.app)
        let chip = app.links["itinerary#4182"]
        XCTAssertTrue(chip.waitForExistence(timeout: 8))
        chip.tap()
        XCTAssertTrue(app.staticTexts["chat-activity-pr-title"].waitForExistence(timeout: 5))
    }

    func testPullRequestPillsOpenTheirSheet() throws {
        let checks = (1...16).map { ["name": "Check \($0)", "state": "success"] }
        let overview = try JSONSerialization.data(withJSONObject: [[
            "url": "https://github.com/lisbon-trip/itinerary/pull/4182", "checks": ["items": checks],
        ]])
        launchApp(for: Self.activityTarget, additionalArguments: [
            "--openclaw-activity-fixture", "--pr-reader-fixtures", String(decoding: overview, as: UTF8.self),
        ])
        let app = try XCTUnwrap(self.app)
        let open = self.activityPill("pr-lisbon-trip/itinerary#4182", in: app)
        let merged = self.activityPill("pr-lisbon-trip/itinerary#4170", in: app)
        XCTAssertTrue(open.waitForExistence(timeout: 8))
        XCTAssertTrue(merged.exists)
        // Open before merged, after the other pills.
        XCTAssertLessThan(open.frame.minX, merged.frame.minX)
        XCTAssertTrue(open.label.hasPrefix("Pull request #4182 in lisbon-trip/itinerary"))
        open.tap()
        XCTAssertTrue(app.staticTexts["chat-activity-pr-title"].waitForExistence(timeout: 5))
        let action = app.buttons["chat-activity-pr-open"]
        XCTAssertTrue(app.buttons["chat-activity-pr-menu"].exists)
        XCTAssertEqual(app.buttons["chat-activity-pr-menu"].frame.midY, action.frame.midY, accuracy: 2)
        let settled = app.buttons["chat-activity-pr-checks-settled"]
        XCTAssertTrue(settled.waitForExistence(timeout: 5))
        XCTAssertTrue(settled.label.contains("16 passed"))
        XCTAssertFalse(app.staticTexts["Check 1"].exists)
        settled.tap()
        let rows = app.scrollViews.containing(.staticText, identifier: "Check 16").firstMatch
        XCTAssertTrue(rows.waitForExistence(timeout: 5))
        XCTAssertGreaterThan(rows.frame.maxY, action.frame.maxY)
        let last = rows.staticTexts["Check 16"]
        let frame = action.frame
        for _ in 0..<6 where last.frame.maxY >= frame.minY {
            rows.swipeUp()
        }
        XCTAssertLessThan(last.frame.maxY, frame.minY)
        XCTAssertTrue(last.isHittable)
        XCTAssertEqual(action.frame, frame)
        attachScreenshot(named: "activity-sheet-pr")
        app.navigationBars["Pull request"].buttons.element(boundBy: 0).tap()
        app.buttons["chat-activity-sheet-close"].tap()
    }
}
