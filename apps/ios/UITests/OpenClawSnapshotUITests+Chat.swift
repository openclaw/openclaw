import UIKit
import Vision
import XCTest

extension OpenClawSnapshotUITests {
    func testFirstSendStaysBelowHeaderWhileWaitingForReply() throws {
        self.launchApp(for: Self.chatScreenshotTarget, appearance: "light", additionalArguments: [
            "--openclaw-empty-chat-fixture", "--openclaw-hold-initial-chat-run",
        ])
        let app = try XCTUnwrap(self.app)
        try self.startNewChatFromSidebar()
        let input = self.chatMessageInput(in: app)
        let keyboard = app.keyboards.firstMatch
        XCTAssertTrue(keyboard.waitForExistence(timeout: 5))
        let prompt = "What should I prepare for the project review next week?"
        input.typeText(prompt)
        let send = app.buttons["chat-send-message"]
        self.waitForEnabled(send)
        send.tap()

        let sent = app.staticTexts[prompt].firstMatch
        let working = app.descendants(matching: .any)["chat-working-status"].firstMatch
        XCTAssertTrue(sent.waitForExistence(timeout: 5))
        XCTAssertTrue(working.waitForExistence(timeout: 5))
        XCTAssertTrue(keyboard.waitForNonExistence(timeout: 5))
        let header = app.buttons["RootTabs.Sidebar.Show"]
        XCTAssertTrue(header.exists)
        self.attachScreenshot(named: "first-send-waiting")
        XCTAssertGreaterThanOrEqual(sent.frame.minY, header.frame.maxY)
        XCTAssertLessThan(sent.frame.minY, header.frame.maxY + header.frame.height * 2)
        XCTAssertGreaterThanOrEqual(working.frame.minY, sent.frame.maxY)
    }

    func testPendingSendStaysNearActivityPillsWithKeyboardOpen() throws {
        var gaps: [CGFloat] = []
        for (history, appearance) in [("shared-chat", "dark"), ("empty-chat", "light")] {
            launchApp(for: Self.chatScreenshotTarget, appearance: appearance, additionalArguments: [
                "--openclaw-reset-onboarding", "--openclaw-activity-fixture", "--openclaw-\(history)-fixture",
                "--openclaw-activity-fixture-working", "8",
                "--openclaw-hold-initial-chat-run",
            ])
            let app = try XCTUnwrap(self.app)
            let pills = app.buttons["chat-activity-pill-subagents"]
            XCTAssertTrue(pills.waitForExistence(timeout: 8))
            let input = chatMessageInput(in: app)
            waitForEnabled(input)
            input.tap()
            let keyboard = app.keyboards.firstMatch
            XCTAssertTrue(keyboard.waitForExistence(timeout: 5))
            let prompt = history == "empty-chat" ? "What are the options?" :
                "Please review the settings for opening a pull request. " +
                "Compare opening it in the app with opening it in the browser. " +
                "Tell me which option makes sense as the default, and where someone could change it later. " +
                "Think about using the app while traveling, or accessing the same conversation later on a laptop. " +
                "Would the same preference work for both devices?"
            UIPasteboard.general.string = prompt
            input.press(forDuration: 0.8)
            let paste = app.descendants(matching: .any).matching(NSPredicate(format: "label == %@", "Paste")).firstMatch
            XCTAssertTrue(paste.waitForExistence(timeout: 5))
            paste.tap()
            XCTAssertEqual(input.value as? String, prompt)
            let send = app.buttons["chat-send-message"]
            let qKey = keyboard.keys.matching(NSPredicate(format: "label ==[c] %@", "q")).firstMatch
            XCTAssertTrue(qKey.exists && app.frame.contains(qKey.frame))
            XCTAssertLessThan(keyboard.frame.minY, app.frame.maxY - 150)
            XCTAssertLessThanOrEqual(send.frame.maxY, keyboard.frame.minY)
            send.tap()
            let sent = app.staticTexts.matching(NSPredicate(format: "label == %@", prompt)).firstMatch
            XCTAssertTrue(sent.waitForExistence(timeout: 5))
            let working = app.descendants(matching: .any)["chat-working-status"].firstMatch
            XCTAssertTrue(working.waitForExistence(timeout: 5))
            attachScreenshot(named: "pending-send-\(history)-\(appearance)")
            let gap = pills.frame.minY - working.frame.maxY
            let promptGap = pills.frame.minY - sent.frame.maxY
            print("PENDING_SEND \(history) \(appearance) workingToDock=\(gap) promptToDock=\(promptGap) " +
                "prompt=\(sent.frame) working=\(working.frame) pills=\(pills.frame) keyboard=\(keyboard.frame)")
            XCTAssertTrue(keyboard.keys.firstMatch.exists)
            XCTAssertGreaterThanOrEqual(keyboard.frame.minY, pills.frame.maxY)
            gaps.append(gap)
        }
        XCTAssertTrue(gaps.allSatisfy { (-1...20).contains($0) }, "Pending response gaps: \(gaps)")
    }

    func testSlashSuggestionsScrollWithoutMovingChat() throws {
        try XCTSkipUnless(UIDevice.current.userInterfaceIdiom == .phone, "Phone composer")
        self.launchApp(for: Self.chatScreenshotTarget, additionalArguments: [
            "--openclaw-slash-catalog-fixture", "--openclaw-numbered-prompt-fixture",
        ])
        let app = try XCTUnwrap(self.app)
        let input = self.chatMessageInput(in: app)
        input.tap()
        input.typeText("/")
        let row = app.buttons["/dashboard"]
        XCTAssertTrue(row.waitForExistence(timeout: 5))
        let reply = app.staticTexts["The observations are ready for review."]
        XCTAssertTrue(reply.exists)
        let replyY = reply.frame.minY
        let rowY = row.frame.minY
        let start = row.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5))
        let end = app.buttons["/commands"].coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5))
        start.press(forDuration: 0.05, thenDragTo: end, withVelocity: .slow, thenHoldForDuration: 0.25)
        XCTAssertLessThan(row.frame.minY, rowY - row.frame.height)
        XCTAssertEqual(reply.frame.minY, replyY, accuracy: 1)
        XCTAssertTrue(app.keyboards.firstMatch.exists)
        row.tap()
        XCTAssertEqual(input.value as? String, "/dashboard ")
        XCTAssertFalse(row.exists)
    }

    func testLiveGatewayNewChatDraftAndSlashCommandCompletion() throws {
        try XCTSkipUnless(UIDevice.current.userInterfaceIdiom == .phone, "Phone drawer")
        let app = try self.launchPairedLiveGatewayApp(initialTab: "chat", initialDestination: "chat")
        let input = self.chatMessageInput(in: app)
        XCTAssertTrue(input.waitForExistence(timeout: 8))
        try self.startNewChatFromSidebar()
        XCTAssertTrue(app.keyboards.firstMatch.waitForExistence(timeout: 5))
        print("NEW_CHAT_PROOF sidebar draft is open without sending")
        input.typeText("/ne")
        XCTAssertEqual(input.value as? String, "/ne")
        let newCommand = app.buttons["/new"]
        XCTAssertTrue(newCommand.waitForExistence(timeout: 8))
        input.typeText("w")
        XCTAssertEqual(input.value as? String, "/new")
        self.attachScreenshot(named: "new-command-completion")
        XCTAssertTrue(newCommand.waitForExistence(timeout: 5), "The standard /new suggestion stays visible")
    }

    /// The accessibility label is unabridged even when the toolbar only draws an ellipsis.
    /// Read the pixels between the leading and trailing controls, on their center line.
    private func assertCompactHeaderRenders(
        _ name: String,
        in app: XCUIApplication,
        beside leading: XCUIElement,
        attachment: String) throws
    {
        let left = leading.frame, right = app.buttons["Chat actions"].firstMatch.frame
        let row = CGRect(x: left.maxX, y: left.minY, width: right.minX - left.maxX, height: left.height)
        XCTAssertGreaterThan(row.width, 0)
        // The app's geometry updates before the system finishes its rotation animation.
        let deadline = Date.now.addingTimeInterval(4)
        repeat {
            let screenshot = XCUIScreen.main.screenshot()
            let image = UIGraphicsImageRenderer(size: row.size).image { _ in
                screenshot.image.draw(in: CGRect(origin: CGPoint(x: -row.minX, y: -row.minY), size: app.frame.size))
            }
            let recognize = VNRecognizeTextRequest()
            recognize.recognitionLevel = .accurate
            try VNImageRequestHandler(cgImage: XCTUnwrap(image.cgImage)).perform([recognize])
            let lines = (recognize.results ?? []).compactMap { $0.topCandidates(1).first?.string }
            let visible = lines.contains { $0.contains(name) }
            if visible || Date.now >= deadline {
                let frame = XCTAttachment(screenshot: screenshot)
                frame.name = attachment
                frame.lifetime = .keepAlways
                self.add(frame)
                XCTAssertTrue(visible, "Expected one visible line for \(name); rendered: \(lines)")
                return
            }
        } while true
    }

    func testLandscapeNormalHeaderShowsNameBesideAvatar() throws {
        guard #available(iOS 27.1, *) else { throw XCTSkip("Requires the compact chat toolbar") }
        try XCTSkipUnless(UIDevice.current.userInterfaceIdiom == .phone, "Compact landscape chat")
        XCUIDevice.shared.orientation = .portrait
        defer { XCUIDevice.shared.orientation = .portrait }
        self.launchApp(for: Self.chatScreenshotTarget, additionalArguments: ["--openclaw-chat-switch-fixture"])
        let app = try XCTUnwrap(self.app)
        XCTAssertTrue(self.agentIdentity(in: app).waitForExistence(timeout: 6))
        let identity = self.agentIdentity(in: app)
        for orientation in [UIDeviceOrientation.landscapeLeft, .landscapeRight] {
            XCUIDevice.shared.orientation = orientation
            XCTAssertGreaterThan(app.frame.width, app.frame.height)
            let sidebar = app.buttons["RootTabs.Sidebar.Show"]
            XCTAssertTrue(sidebar.waitForExistence(timeout: 5))
            try self.assertCompactHeaderRenders(
                "Molty", in: app, beside: sidebar, attachment: "main-title-\(orientation.rawValue)")
            XCTAssertEqual(identity.frame.midX, app.frame.midX, accuracy: 2)
            XCTAssertEqual(identity.frame.midY, sidebar.frame.midY, accuracy: 2)
        }
    }

    func testLandscapeLongProjectChatTitleFitsBetweenControls() throws {
        guard #available(iOS 27.1, *) else { throw XCTSkip("Requires the compact chat toolbar") }
        try XCTSkipUnless(UIDevice.current.userInterfaceIdiom == .phone, "Compact landscape chat")
        XCUIDevice.shared.orientation = .portrait
        defer { XCUIDevice.shared.orientation = .portrait }
        self.launchApp(for: Self.chatScreenshotTarget, additionalArguments: [
            "--openclaw-chat-switch-fixture", "--openclaw-long-project-title-fixture",
        ])
        let app = try XCTUnwrap(self.app)
        try self.openSidebarWithSlowEdgeDrag()
        let regular = app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", "Launch plan")).firstMatch
        XCTAssertTrue(regular.waitForExistence(timeout: 5))
        regular.tap()
        XCTAssertTrue(app.staticTexts["OPENCLAW_SWITCH_B_LATEST"].waitForExistence(timeout: 5))
        let identity = self.agentIdentity(in: app)
        XCTAssertTrue(identity.label.contains("Fieldnotes"))
        for orientation in [UIDeviceOrientation.landscapeLeft, .landscapeRight] {
            XCUIDevice.shared.orientation = orientation
            XCTAssertGreaterThan(app.frame.width, app.frame.height)
            let leading = app.buttons["RootTabs.Sidebar.Show"]
            XCTAssertTrue(leading.waitForExistence(timeout: 5))
            let trailing = app.buttons["Chat actions"]
            try self.assertCompactHeaderRenders(
                "Launch plan", in: app, beside: leading, attachment: "project-title-\(orientation.rawValue)")
            XCTAssertGreaterThan(identity.frame.minX, leading.frame.maxX)
            XCTAssertLessThan(identity.frame.maxX, trailing.frame.minX)
            XCTAssertEqual(identity.frame.midX, (leading.frame.maxX + trailing.frame.minX) / 2, accuracy: 5)
        }
    }

    func testLandscapeSubagentHeaderShowsTitleOnOneLine() throws {
        guard #available(iOS 27.1, *) else { throw XCTSkip("Requires the compact chat toolbar") }
        try XCTSkipUnless(UIDevice.current.userInterfaceIdiom == .phone, "Compact landscape chat")
        XCUIDevice.shared.orientation = .portrait
        defer { XCUIDevice.shared.orientation = .portrait }
        self.launchApp(for: Self.chatScreenshotTarget, additionalArguments: [
            "--openclaw-activity-fixture", "--openclaw-native-child-chat-fixture",
        ])
        let app = try XCTUnwrap(self.app)
        app.buttons["chat-activity-pill-subagents"].tap()
        app.buttons["chat-activity-child-agent:main:subagent:activity-flights"].tap()
        let title = app.staticTexts["chat-header-title"].firstMatch
        XCTAssertTrue(title.waitForExistence(timeout: 5))
        let back = app.navigationBars.buttons["BackButton"].firstMatch
        for orientation in [UIDeviceOrientation.landscapeLeft, .landscapeRight] {
            XCUIDevice.shared.orientation = orientation
            XCTAssertGreaterThan(app.frame.width, app.frame.height)
            XCTAssertTrue(back.waitForExistence(timeout: 5))
            try self.assertCompactHeaderRenders(
                "Compare nonstop flights from San Francisco to Lisbon",
                in: app,
                beside: back,
                attachment: "child-title-\(orientation.rawValue)")
            XCTAssertEqual(title.frame.midX, app.frame.midX, accuracy: 2)
            XCTAssertEqual(title.frame.midY, back.frame.midY, accuracy: 2)
        }
        app.buttons["chat-stop-response"].firstMatch.tap()
        let status = app.staticTexts["chat-header-subtitle"].firstMatch
        XCTAssertTrue(status.waitForExistence(timeout: 6))
        XCTAssertTrue(status.label.contains("Stopped"))
        XCTAssertGreaterThan(status.frame.midY, title.frame.maxY)
        XCTAssertEqual(status.frame.midX, title.frame.midX, accuracy: 1)
        XCTAssertEqual(title.frame.union(status.frame).midY, back.frame.midY, accuracy: 2)
        let stopped = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
        stopped.name = "compact-stopped-title"
        stopped.lifetime = .keepAlways
        self.add(stopped)
    }

    func testLandscapeChatHeaderKeepsFirstMessageClear() throws {
        guard #available(iOS 27.1, *) else { throw XCTSkip("Requires the compact chat toolbar") }
        try XCTSkipUnless(UIDevice.current.userInterfaceIdiom == .phone, "Compact landscape chat")
        defer { XCUIDevice.shared.orientation = .portrait }

        // Both destinations use the compact system toolbar. Its height can differ on a pushed chat.
        func check(_ app: XCUIApplication, first: XCUIElement, control: XCUIElement, name: String) throws -> CGFloat {
            let transcript = try self.chatTranscript(in: app)
            XCTAssertGreaterThan(app.frame.width, app.frame.height)
            XCTAssertTrue(control.waitForExistence(timeout: 5))
            for _ in 0..<16 where !first.isHittable {
                transcript.swipeDown(velocity: .fast)
            }
            transcript.swipeDown(velocity: .fast)
            XCTAssertTrue(first.isHittable)
            XCTAssertGreaterThanOrEqual(first.frame.minY, control.frame.maxY)
            let start = app.coordinate(withNormalizedOffset: CGVector(dx: 0.55, dy: 0.69))
            let end = app.coordinate(withNormalizedOffset: CGVector(dx: 0.55, dy: name == "child" ? 0.17 : 0.23))
            start.press(forDuration: 0.05, thenDragTo: end, withVelocity: .slow, thenHoldForDuration: 0.25)
            let capture = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
            capture.name = "compact-header-" + name
            capture.lifetime = .keepAlways
            self.add(capture)
            return transcript.frame.minY - control.frame.midY
        }

        XCUIDevice.shared.orientation = .landscapeLeft
        self.launchApp(for: Self.chatScreenshotTarget, additionalArguments: ["--openclaw-chat-switch-fixture"])
        let normal = try XCTUnwrap(self.app)
        let normalCutoff = try check(
            normal,
            first: normal.staticTexts["OPENCLAW_SWITCH_A_FIRST"],
            control: normal.buttons["RootTabs.Sidebar.Show"],
            name: "normal")

        XCUIDevice.shared.orientation = .portrait
        self.launchApp(for: Self.chatScreenshotTarget, additionalArguments: [
            "--openclaw-activity-fixture", "--openclaw-native-child-chat-fixture",
        ])
        let child = try XCTUnwrap(self.app)
        let pill = child.buttons["chat-activity-pill-subagents"]
        XCTAssertTrue(pill.waitForExistence(timeout: 8))
        pill.tap()
        child.buttons["chat-activity-child-agent:main:subagent:activity-flights"].tap()
        XCTAssertTrue(child.staticTexts["chat-header-title"].firstMatch.waitForExistence(timeout: 8))
        XCUIDevice.shared.orientation = .landscapeLeft
        let order = child.staticTexts.matching(NSPredicate(
            format: "label BEGINSWITH %@",
            "Compare round-trip flights for May")).firstMatch
        let childCutoff = try check(
            child,
            first: order,
            control: child.navigationBars.buttons["BackButton"].firstMatch,
            name: "child")
        XCTAssertLessThan(
            max(normalCutoff, childCutoff),
            0,
            "Both transcripts must scroll beneath their controls (normal: \(normalCutoff), child: \(childCutoff))")
    }

    func testNewChatFromSidebarFocusesDraft() throws {
        try XCTSkipUnless(UIDevice.current.userInterfaceIdiom == .phone, "Phone drawer")
        self.launchApp(for: Self.chatScreenshotTarget, appearance: "light", additionalArguments: [
            "--openclaw-empty-chat-fixture",
        ])
        let app = try XCTUnwrap(self.app)
        let input = self.chatMessageInput(in: app)
        XCTAssertTrue(input.waitForExistence(timeout: 8))
        XCTAssertFalse(app.keyboards.firstMatch.exists)
        try self.startNewChatFromSidebar()
        XCTAssertTrue(app.keyboards.firstMatch.waitForExistence(timeout: 5))
        self.attachScreenshot(named: "01-new-chat-teclado")
        app.typeText("Hello")
        XCTAssertEqual(input.value as? String, "Hello")
    }

    func testChatComposerAccessibilityControls() throws {
        self.launchApp(for: ScreenshotTarget(
            initialTab: "chat", initialDestination: "chat", name: "chat-accessibility-controls"))
        let app = try XCTUnwrap(self.app)
        let input = self.chatMessageInput(in: app)
        XCTAssertTrue(input.waitForExistence(timeout: 8))
        let model = self.inlineModelChip(in: app)
        XCTAssertTrue(model.waitForExistence(timeout: 3))
        XCTAssertEqual(model.value as? String, "GPT-5.6")
        self.assertMinimumTouchTarget(model)
        self.assertMinimumTouchTarget(app.buttons["chat-realtime-control"])
        self.assertMinimumTouchTarget(app.buttons["RootTabs.Sidebar.Show"])
        self.assertMinimumTouchTarget(app.buttons["Chat actions"])
        self.attachScreenshot(named: "accessibility-empty-composer-and-header")
        model.tap()
        let alternative = self.pickerModelRow("anthropic/claude-opus-4-1", provider: "anthropic", in: app)
        XCTAssertTrue(alternative.isEnabled)
        self.attachScreenshot(named: "accessibility-model-choice-visible")
        alternative.tap()
        self.dismissModelPicker(in: app)
        self.waitForValue("Claude Opus 4.1", of: model)
        input.tap()
        input.typeText("Accessible draft")
        XCTAssertTrue((input.value as? String ?? "").contains("Accessible draft"))
        let send = app.buttons["chat-send-message"]
        XCTAssertTrue(send.waitForExistence(timeout: 3))
        self.assertMinimumTouchTarget(send)
        let controls = [
            app.buttons["chat-attachment-picker"],
            app.buttons["chat-composer-inline-permissions"],
            model,
            app.buttons["chat-dictation-control"],
            send,
        ]
        let surface = app.otherElements["chat-composer-surface"]
        for control in controls {
            XCTAssertTrue(control.exists)
            self.assertMinimumTouchTarget(control)
            XCTAssertGreaterThanOrEqual(control.frame.minX, surface.frame.minX)
            XCTAssertLessThanOrEqual(control.frame.maxX, surface.frame.maxX)
            XCTAssertLessThanOrEqual(abs(control.frame.midY - send.frame.midY), 1)
        }
        self.assertNoHorizontalOverlap(controls)
        self.attachScreenshot(named: "accessibility-model-and-send-controls")
    }

    func testChatComposerPermissionsOpensWithKeyboardVisible() throws {
        try XCTSkipUnless(UIDevice.current.userInterfaceIdiom == .phone, "Phone composer")
        self.launchApp(for: Self.chatScreenshotTarget)
        let app = try XCTUnwrap(self.app)
        let input = self.chatMessageInput(in: app)
        XCTAssertTrue(input.waitForExistence(timeout: 8))
        input.tap()
        XCTAssertTrue(app.keyboards.firstMatch.waitForExistence(timeout: 5))
        let permissions = app.buttons["chat-composer-inline-permissions"]
        XCTAssertTrue(permissions.wait(for: \.isHittable, toEqual: true, timeout: 5))
        permissions.tap()

        let defaultMode = app.buttons["chat-composer-permission-default"]
        XCTAssertTrue(defaultMode.wait(for: \.isHittable, toEqual: true, timeout: 5))
    }

    func testColdCatalogRevealsModelWithoutMovingControls() {
        let app = self.configuredApp(
            for: Self.chatScreenshotTarget,
            appearance: "dark",
            screenshotMode: true,
            additionalArguments: ["--openclaw-empty-chat-fixture", "--openclaw-slow-model-catalog-fixture"])
        self.app = app
        app.launch()
        let input = self.chatMessageInput(in: app)
        XCTAssertTrue(input.waitForExistence(timeout: 8))
        input.tap()
        let model = app.buttons["chat-composer-inline-model"]
        let gauge = app.buttons["chat-composer-inline-effort"]
        let fixed = [
            self.chatMessageInput(in: app), app.buttons["chat-attachment-picker"],
            app.buttons["chat-composer-inline-permissions"], app.buttons["chat-dictation-control"],
            app.buttons["chat-realtime-control"],
        ]
        XCTAssertFalse(model.exists, "The cold fixture must reach the unresolved catalog state")
        XCTAssertFalse(gauge.exists, "Don't present provisional options ahead of their model")
        let frames = fixed.map(\.frame)
        self.waitForValue("GPT-5.6", of: model, timeout: 12)
        XCTAssertTrue(model.isHittable)
        XCTAssertFalse(gauge.exists)
        XCTAssertEqual(fixed.map(\.frame), frames)
    }

    func testComposerProviderMarkLight() throws {
        try self.captureComposerProviderMarks(appearance: "light", size: "default")
    }

    func testComposerProviderMarkDark() throws {
        try self.captureComposerProviderMarks(appearance: "dark", size: "default")
    }

    func testComposerProviderMarkDarkLargeText() throws {
        try self.captureComposerProviderMarks(
            appearance: "dark",
            size: "ax-large",
            arguments: ["-UIPreferredContentSizeCategoryName", "UICTContentSizeCategoryAccessibilityL"])
    }

    /// Picks a routed Gemini, a direct Anthropic and a direct OpenAI model and captures the composer for each,
    /// then the picker's root and ClawRouter page at the default text size.
    private func captureComposerProviderMarks(
        appearance: String,
        size: String,
        arguments: [String] = []) throws
    {
        let models = [
            ("clawrouter/google/gemini-4-neon", "clawrouter", "Gemini 4 Neon", "gemini"),
            ("anthropic/claude-opus-5-5", "anthropic", "Claude Opus 5.5", "opus"),
            ("openai/gpt-6.2-astra", "openai", "GPT-6.2 Astra", "astra"),
        ]
        self.launchApp(
            for: Self.chatScreenshotTarget,
            appearance: appearance,
            initialSidebarVisible: true,
            additionalArguments: ["--openclaw-empty-chat-fixture", "--openclaw-provider-marks-fixture"] + arguments)
        let app = try XCTUnwrap(self.app)
        try self.startNewChatFromSidebar()
        // A new chat opens with the draft focused; tapping it again would raise the edit menu over the controls.
        let model = app.buttons["chat-composer-inline-model"]
        XCTAssertTrue(model.waitForExistence(timeout: 8))
        self.waitForValue("GPT-5.6", of: model)
        for (selectionID, provider, name, slug) in models {
            model.tap()
            self.pickerModelRow(selectionID, provider: provider, in: app).tap()
            self.dismissModelPicker(in: app)
            self.waitForValue(name, of: model)
            self.attachScreenshot(named: "composer-\(appearance)-\(size)-\(slug)")
        }
        guard size == "default" else { return }
        model.tap()
        let routed = app.buttons["chat-model-picker-provider-clawrouter"]
        XCTAssertTrue(routed.waitForExistence(timeout: 3))
        self.attachScreenshot(named: "picker-\(appearance)-root")
        routed.tap()
        XCTAssertTrue(app.buttons["chat-model-picker-model-clawrouter/google/gemini-4-neon"]
            .waitForExistence(timeout: 3))
        self.attachScreenshot(named: "picker-\(appearance)-clawrouter")
    }

    func testAllModelsOpensPickerAtFullHeight() throws {
        try XCTSkipUnless(UIDevice.current.userInterfaceIdiom == .phone, "Compact model picker sheet")
        XCUIDevice.shared.orientation = .portrait
        self.launchApp(for: Self.chatScreenshotTarget, additionalArguments: ["-openclaw.chat.modelFavorites", ""])
        let app = try XCTUnwrap(self.app)
        self.inlineModelChip(in: app).tap()
        let picker = app.descendants(matching: .any)["chat-model-picker"].firstMatch
        XCTAssertTrue(picker.waitForExistence(timeout: 5), app.debugDescription)
        let isFull = NSPredicate { _, _ in picker.frame.minY < app.frame.height * 0.15 }
        let isCompact = NSPredicate { _, _ in picker.exists && picker.frame.minY > app.frame.height * 0.3 }
        func settles(_ predicate: NSPredicate) -> XCTWaiter.Result {
            XCTWaiter.wait(for: [XCTNSPredicateExpectation(predicate: predicate, object: nil)], timeout: 5)
        }
        XCTAssertEqual(settles(isCompact), .completed, "\(picker.frame)")

        app.buttons["chat-model-picker-more"].tap()
        app.buttons["chat-model-picker-all"].tap()
        XCTAssertEqual(settles(isFull), .completed, "\(picker.frame)")

        let otherProvider = app.buttons["chat-model-picker-model-openai/gpt-5.6-sol"]
        XCTAssertTrue(otherProvider.exists)
        _ = self.pickerModelRow("anthropic/claude-opus-4-1", provider: "anthropic", in: app)
        XCTAssertTrue(otherProvider.waitForNonExistence(timeout: 3))
        XCTAssertTrue(isFull.evaluate(with: nil), "Changing tabs keeps the height: \(picker.frame)")

        picker.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.015)).press(
            forDuration: 0.1,
            thenDragTo: app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.55)))
        XCTAssertEqual(settles(isCompact), .completed, "\(picker.frame)")
    }

    func testLongModelPreservesComposerControlsAcrossFirstSend() throws {
        self.launchApp(for: Self.chatScreenshotTarget, additionalArguments: [
            "--openclaw-empty-chat-fixture", "--openclaw-composer-model-layout-fixture",
        ])
        let app = try XCTUnwrap(self.app)
        try self.startNewChatFromSidebar()
        let model = app.buttons["chat-composer-inline-model"]
        self.waitForValue("GPT-5.6", of: model)
        let gauge = app.buttons["chat-composer-inline-effort"]
        let mic = app.buttons["chat-dictation-control"]
        let primary = app.buttons["chat-realtime-control"]
        let fixed = [
            app.buttons["chat-attachment-picker"],
            app.buttons["chat-composer-inline-permissions"],
            mic,
            primary,
        ]
        let input = self.chatMessageInput(in: app)
        let keyboard = app.keyboards.firstMatch
        XCTAssertTrue(keyboard.waitForExistence(timeout: 3))
        let fixedFrames = fixed.map(\.frame)
        let inputFrame = input.frame
        func checkRow() {
            XCTAssertEqual(input.frame, inputFrame)
            XCTAssertEqual(fixed.map(\.frame), fixedFrames)
            XCTAssertFalse(gauge.exists)
            XCTAssertTrue(model.isHittable)
            self.assertMinimumTouchTarget(model)
            self.assertNoHorizontalOverlap([fixed[0], fixed[1], model, mic, primary])
        }
        func pick(_ id: String, name: String) {
            model.tap()
            self.pickerModelRow("openai/\(id)", provider: "openai", in: app).tap()
            self.dismissModelPicker(in: app)
            self.waitForValue(name, of: model)
        }
        pick("atlas-extended", name: "Atlas Extended Context Research Preview")
        checkRow()
        self.attachScreenshot(named: "composer-long-speed")
        // Type on the visible software keyboard; XCTest typeText can replace it with hardware input.
        XCTAssertTrue(keyboard.exists)
        let letter = keyboard.keys.matching(NSPredicate(format: "label ==[c] %@", "h")).firstMatch
        XCTAssertTrue(letter.waitForExistence(timeout: 3))
        letter.tap()
        let send = app.buttons["chat-send-message"]
        XCTAssertEqual(send.frame, fixedFrames[3])
        send.tap()
        XCTAssertTrue(primary.waitForExistence(timeout: 8))
        XCTAssertTrue(keyboard.waitForNonExistence(timeout: 3))
        input.tap()
        XCTAssertTrue(keyboard.waitForExistence(timeout: 3))
        self.waitForValue("Atlas Extended Context Research Preview", of: model)
        checkRow()
        // The far edge of the advertised 44 pt hit target must open Speed, not dictation.
        model.coordinate(withNormalizedOffset: CGVector(dx: 0.95, dy: 0.5)).tap()
        XCTAssertTrue(app.buttons["chat-model-picker-speed"].waitForExistence(timeout: 3))
        self.dismissModelPicker(in: app)
        pick("nova-extended", name: "Nova Extended Context Research Preview")
        checkRow()
        self.attachScreenshot(named: "composer-long-no-options")
    }

    func testAddingRecentPhotosFocusesDraft() throws {
        XCUIApplication().resetAuthorizationStatus(for: .photos)
        self.launchApp(for: Self.chatScreenshotTarget, appearance: "light", additionalArguments: [
            "--openclaw-empty-chat-fixture",
        ])
        let app = try XCTUnwrap(self.app)
        XCTAssertTrue(self.chatMessageInput(in: app).waitForExistence(timeout: 8))
        let keyboard = app.keyboards.firstMatch
        XCTAssertFalse(keyboard.exists)
        self.openRecentPhotos(in: app)
        for index in 0..<2 {
            let photo = app.buttons.matching(identifier: "chat-composer-add-photo-\(index)").firstMatch
            XCTAssertTrue(photo.waitForExistence(timeout: 5), "Requires two simulator photos")
            photo.coordinate(withNormalizedOffset: CGVector(dx: 0.85, dy: 0.2)).tap()
        }
        let add = app.buttons["chat-composer-add-marked"]
        XCTAssertTrue(add.isHittable)
        add.tap()
        XCTAssertTrue(add.waitForNonExistence(timeout: 5))
        let tiles = app.descendants(matching: .any).matching(NSPredicate(format: "label BEGINSWITH %@", "photo-"))
        let second = tiles.element(boundBy: 1)
        XCTAssertTrue(second.waitForExistence(timeout: 8))
        XCTAssertTrue(keyboard.waitForExistence(timeout: 5))
        // On a fresh simulator iOS can show its one-time QuickPath introduction in the keyboard.
        let introduction = keyboard.buttons["Continue"]
        if introduction.exists { introduction.tap() }
        XCTAssertTrue(keyboard.keys.firstMatch.waitForExistence(timeout: 5))
        XCTAssertLessThan(second.frame.maxY, keyboard.frame.minY)
        self.attachScreenshot(named: "02-add-fotos-teclado")
    }

    private func openRecentPhotos(in app: XCUIApplication) {
        app.buttons["chat-attachment-picker"].tap()
        let access = app.buttons["chat-composer-add-photos-access"]
        if access.exists {
            access.tap()
            let alert = XCUIApplication(bundleIdentifier: "com.apple.springboard").alerts.firstMatch
            let allow = alert.buttons.matching(identifier: "Allow Full Access").firstMatch
            XCTAssertTrue(allow.waitForExistence(timeout: 5))
            allow.tap()
        }
    }

    func testHoldingAnotherRecentPhotoOpensItsOwnMenu() throws {
        XCUIApplication().resetAuthorizationStatus(for: .photos)
        self.launchApp(for: Self.chatScreenshotTarget, additionalArguments: ["--openclaw-empty-chat-fixture"])
        let app = try XCTUnwrap(self.app)
        self.openRecentPhotos(in: app)
        let first = app.buttons.matching(identifier: "chat-composer-add-photo-0").firstMatch
        let second = app.buttons.matching(identifier: "chat-composer-add-photo-1").firstMatch
        XCTAssertTrue(second.waitForExistence(timeout: 5), "Requires two simulator photos")
        first.coordinate(withNormalizedOffset: CGVector(dx: 0.85, dy: 0.2)).tap()
        XCTAssertEqual(app.buttons["chat-composer-add-marked"].label, "Add 1 photo")
        let heldPhotoLabel = second.label
        second.coordinate(withNormalizedOffset: CGVector(dx: 0.4, dy: 0.65)).press(forDuration: 1)
        // The first photo's menu offers just the marked photo; the second offers both.
        XCTAssertTrue(app.descendants(matching: .any).matching(
            NSPredicate(format: "label == %@", "Add 2 photos")).firstMatch.waitForExistence(timeout: 5))
        let preview = app.descendants(matching: .any)["chat-composer-recent-photo-preview"]
        XCTAssertTrue(preview.waitForExistence(timeout: 5))
        XCTAssertEqual(preview.label, heldPhotoLabel)
        XCTAssertGreaterThan(preview.frame.width, second.frame.width)
    }

    func testAddSheetKeepsItsPositionWhenSkillsArrive() throws {
        var changes: [CGFloat] = []
        for appearance in ["light", "dark"] {
            self.launchApp(
                for: Self.chatScreenshotTarget,
                appearance: appearance,
                additionalArguments: ["--openclaw-add-slow-catalog"])
            let app = try XCTUnwrap(self.app)
            let add = app.buttons["chat-attachment-picker"]
            let close = app.buttons["chat-composer-add-close"]
            let skills = app.buttons["chat-composer-add-skills"]
            add.tap()
            XCTAssertTrue(close.waitForExistence(timeout: 4))
            XCTAssertFalse(skills.exists && skills.isEnabled, "The first opening must precede the reply")
            let before = close.frame.midY
            self.attachScreenshot(named: "add-\(appearance)-loading")
            XCTAssertTrue(skills.wait(for: \.isEnabled, toEqual: true, timeout: 15))
            let after = close.frame.midY
            self.attachScreenshot(named: "add-\(appearance)-loaded")
            close.tap()
            add.tap()
            XCTAssertTrue(skills.waitForExistence(timeout: 4))
            self.attachScreenshot(named: "add-\(appearance)-reopened")
            changes += [abs(after - before), abs(close.frame.midY - after)]
        }
        XCTAssertTrue(changes.allSatisfy { $0 <= 1 }, "Close-button displacement in points: \(changes)")
    }

    func testAddSheetOmitsKnownEmptyCatalog() throws {
        var showsEmptyPages = false
        for appearance in ["light", "dark"] {
            self.launchApp(
                for: Self.chatScreenshotTarget,
                appearance: appearance,
                additionalArguments: ["--openclaw-add-empty-catalog"])
            let app = try XCTUnwrap(self.app)
            app.buttons["chat-attachment-picker"].tap()
            XCTAssertTrue(app.buttons["chat-composer-add-files"].waitForExistence(timeout: 4))
            self.attachScreenshot(named: "add-\(appearance)-empty")
            showsEmptyPages = showsEmptyPages || app.buttons["chat-composer-add-skills"].exists
                || app.buttons["chat-composer-add-connectors"].exists
        }
        XCTAssertFalse(showsEmptyPages)
    }

    func testChatComposerAddSheetReachesSkillsAndConnectorTools() throws {
        self.launchApp(for: ScreenshotTarget(
            initialTab: "chat", initialDestination: "chat", name: "chat-composer-add-pages"))
        let app = try XCTUnwrap(self.app)
        XCTAssertTrue(self.chatMessageInput(in: app).waitForExistence(timeout: 8))
        self.verifyComposerAddSheet(in: app)
    }

    func testAddSheetCloseRestoresOnlyPriorDraftFocus() throws {
        self.launchApp(for: Self.chatScreenshotTarget, additionalArguments: ["--openclaw-empty-chat-fixture"])
        let app = try XCTUnwrap(self.app)
        let input = self.chatMessageInput(in: app)
        let keyboard = app.keyboards.firstMatch
        let add = app.buttons["chat-attachment-picker"]
        let close = app.buttons["chat-composer-add-close"]
        XCTAssertTrue(input.waitForExistence(timeout: 8))
        XCTAssertFalse(keyboard.exists)

        add.tap()
        XCTAssertTrue(close.waitForExistence(timeout: 3))
        close.tap()
        XCTAssertTrue(close.waitForNonExistence(timeout: 3))
        XCTAssertFalse(keyboard.waitForExistence(timeout: 2), "Closing Add must not create draft focus")
        self.attachScreenshot(named: "add-close-without-prior-focus")

        input.tap()
        XCTAssertTrue(keyboard.waitForExistence(timeout: 3))
        let introduction = keyboard.buttons["Continue"]
        if introduction.exists { introduction.tap() }
        input.typeText("Test ")
        add.tap()
        XCTAssertTrue(close.waitForExistence(timeout: 3))
        XCTAssertTrue(keyboard.waitForNonExistence(timeout: 3))
        self.attachScreenshot(named: "add-close-before-x")
        close.tap()
        XCTAssertTrue(close.waitForNonExistence(timeout: 3))
        XCTAssertTrue(keyboard.waitForExistence(timeout: 3))
        self.attachScreenshot(named: "add-close-after-x")
        let letter = keyboard.keys["q"]
        XCTAssertTrue(letter.waitForExistence(timeout: 3))
        letter.tap()
        self.waitForValue("Test q", of: input)
    }

    func testChatComposerAddSheetPutsASkillInFrontOfTheDraft() throws {
        self.launchApp(for: ScreenshotTarget(
            initialTab: "chat", initialDestination: "chat", name: "chat-composer-add-skill"))
        let app = try XCTUnwrap(self.app)
        let input = self.chatMessageInput(in: app)
        XCTAssertTrue(input.waitForExistence(timeout: 8))
        input.tap()
        input.typeText("Check the release")
        XCTAssertTrue(app.keyboards.firstMatch.waitForExistence(timeout: 3))

        app.buttons["chat-attachment-picker"].tap()
        let addSheet = app.descendants(matching: .any)["chat-composer-add-sheet"]
        XCTAssertTrue(addSheet.waitForExistence(timeout: 3))
        XCTAssertTrue(
            app.keyboards.firstMatch.waitForNonExistence(timeout: 3),
            "The sheet opens with the keyboard down")
        app.buttons["chat-composer-add-skills"].tap()
        let skill = app.buttons["chat-composer-skill-release"]
        XCTAssertTrue(skill.waitForExistence(timeout: 3))
        skill.tap()

        XCTAssertTrue(addSheet.waitForNonExistence(timeout: 3))
        self.waitForValue("/release Check the release", of: input)
        XCTAssertTrue(app.keyboards.firstMatch.waitForExistence(timeout: 3), "The draft gets the keyboard back")
        self.attachScreenshot(named: "chat-composer-add-skill-inserted")
    }

    func testChatComposerReturnInsertsNewlineWithoutSending() throws {
        self.launchApp(for: ScreenshotTarget(
            initialTab: "chat",
            initialDestination: "chat",
            name: "chat-composer-return"))

        let app = try XCTUnwrap(self.app)
        let input = self.chatMessageInput(in: app)
        XCTAssertTrue(input.waitForExistence(timeout: 8))
        input.tap()
        input.typeText("first line\nsecond line")

        XCTAssertEqual(input.value as? String, "first line\nsecond line")
        XCTAssertTrue(app.buttons["chat-send-message"].waitForExistence(timeout: 3))
        XCTAssertFalse(app.staticTexts["first line\nsecond line"].exists)
        self.attachScreenshot(named: "chat-composer-return")
    }

    func testChatComposerPastesClipboardImageAsAttachment() throws {
        self.launchApp(for: ScreenshotTarget(
            initialTab: "chat",
            initialDestination: "chat",
            name: "chat-composer-paste-image"))

        let app = try XCTUnwrap(self.app)
        let input = self.chatMessageInput(in: app)
        XCTAssertTrue(input.waitForExistence(timeout: 8))
        // Match a cropped screenshot shared with "Copy and Delete": an image with no text.
        UIPasteboard.general.image = UIGraphicsImageRenderer(size: CGSize(width: 64, height: 64)).image { context in
            UIColor.systemOrange.setFill()
            context.fill(CGRect(x: 0, y: 0, width: 64, height: 64))
        }
        input.tap()
        input.press(forDuration: 1)
        self.attachScreenshot(named: "chat-composer-paste-menu")

        let paste = app.menuItems["Paste"]
        XCTAssertTrue(paste.waitForExistence(timeout: 5), "PASTE_MENU_MISSING")
        paste.tap()
        // A pasted photo is a thumbnail, not a text chip. Its remove button names the staged file.
        let attachment = app.buttons.matching(NSPredicate(
            format: "label BEGINSWITH %@", "Remove pasted-image-1.")).firstMatch
        XCTAssertTrue(attachment.waitForExistence(timeout: 5), "PASTED_IMAGE_MISSING")
        XCTAssertTrue(app.buttons["chat-send-message"].waitForExistence(timeout: 3))
        XCTAssertFalse(app.buttons["chat-realtime-control"].exists, "An attachment-only draft uses Send, not Talk")
        self.attachScreenshot(named: "chat-composer-paste-image")
    }

    func testStopIgnoresTapsForAMomentAfterItReplacesSend() throws {
        self.launchApp(
            for: ScreenshotTarget(
                initialTab: "chat",
                initialDestination: "chat",
                name: "chat-stop-guard"),
            additionalArguments: ["--openclaw-hold-initial-chat-run"])

        let app = try XCTUnwrap(self.app)
        let input = self.chatMessageInput(in: app)
        XCTAssertTrue(input.waitForExistence(timeout: 8))
        input.tap()
        input.typeText("Keep this response running.")

        let send = app.buttons["chat-send-message"]
        XCTAssertTrue(send.waitForExistence(timeout: 5))
        self.waitForEnabled(send)
        // Synthesize both taps in one event. Separate tap() calls wait for the app to idle
        // between taps and can exceed the short protection window.
        let sendFrame = send.frame
        let sendPosition = app.coordinate(withNormalizedOffset: .zero).withOffset(
            CGVector(dx: sendFrame.midX, dy: sendFrame.midY))
        sendPosition.doubleTap()

        let stop = app.buttons["Stop response"]
        XCTAssertTrue(
            stop.waitForExistence(timeout: 5),
            "STOP_GUARD_MISSING: double-tapping Send cancelled the response")
        self.waitForEnabled(stop)
        self.attachScreenshot(named: "stop-guard-response-survived-double-tap")

        // The held fixture cannot finish by itself, so disappearance proves deliberate cancellation.
        stop.tap()
        XCTAssertTrue(stop.waitForNonExistence(timeout: 8))
        self.attachScreenshot(named: "stop-guard-deliberate-stop-cancelled-response")
    }

    func testNotSentMenuReturnsTheMessageToTheComposer() throws {
        self.launchApp(for: Self.chatScreenshotTarget, additionalArguments: [
            "--openclaw-hold-initial-chat-run", "--openclaw-queue-menu-fixture", "--openclaw-empty-chat-fixture",
        ])
        let app = try XCTUnwrap(self.app)
        let input = self.chatMessageInput(in: app)
        input.tap()
        input.typeText("Plan a weekend in Lisbon.")
        let send = app.buttons["chat-send-message"].firstMatch
        self.waitForEnabled(send)
        send.tap()
        XCTAssertTrue(app.buttons["chat-stop-response"].waitForExistence(timeout: 8))
        let followUp = "Include a walk along the river."
        input.tap()
        input.typeText(followUp)
        self.waitForEnabled(send)
        send.press(forDuration: 0.8)
        app.buttons["Queue next"].firstMatch.tap()

        let status = app.descendants(matching: .any)["Not sent"].firstMatch
        XCTAssertTrue(status.waitForExistence(timeout: 5))
        status.tap()
        XCTAssertTrue(app.buttons["Try Again"].firstMatch.waitForExistence(timeout: 5))
        XCTAssertTrue(app.buttons["Discard"].firstMatch.exists)
        app.buttons["Edit"].firstMatch.tap()
        XCTAssertTrue(status.waitForNonExistence(timeout: 5))
        XCTAssertEqual(input.value as? String, followUp)
    }

    func testSendLongPressKeepsKeyboardUpDuringActiveResponse() throws {
        self.launchApp(
            for: ScreenshotTarget(initialTab: "chat", initialDestination: "chat", name: "chat-send-menu"),
            additionalArguments: [
                "--openclaw-hold-initial-chat-run",
                "--openclaw-queue-menu-fixture",
                "--openclaw-empty-chat-fixture",
            ])
        let app = try XCTUnwrap(self.app)
        let input = self.chatMessageInput(in: app)
        XCTAssertTrue(input.waitForExistence(timeout: 8))
        input.tap()
        input.typeText("Keep the reply running.")
        let send = app.buttons["chat-send-message"].firstMatch
        self.waitForEnabled(send)
        send.tap()
        let stop = app.buttons["chat-stop-response"].firstMatch
        XCTAssertTrue(stop.waitForExistence(timeout: 8))
        input.tap()
        input.typeText("Send this next.")
        self.waitForEnabled(send)
        let keyboard = app.keyboards.firstMatch
        XCTAssertTrue(keyboard.exists)
        let inputBottom = input.frame.maxY
        self.attachScreenshot(named: "send-menu-before-press")
        send.press(forDuration: 0.8)
        let queueNext = app.buttons["Queue Next"].firstMatch
        XCTAssertTrue(queueNext.waitForExistence(timeout: 5))
        self.attachScreenshot(named: "send-menu-open")
        XCTAssertTrue(queueNext.isHittable, "Queue Next must be available in the menu")
        // UIKit retains an accessibility keyboard even after its keys slide offscreen.
        // A dismissed keyboard also drops the composer to the bottom safe area.
        XCTAssertTrue(keyboard.exists)
        XCTAssertEqual(input.frame.maxY, inputBottom, accuracy: 2, "The composer dropped when the keyboard closed")

        // Dismiss the options, then use the same menu-backed Send with an ordinary tap.
        app.coordinate(withNormalizedOffset: CGVector(dx: 0.1, dy: 0.35)).tap()
        XCTAssertTrue(queueNext.waitForNonExistence(timeout: 3))
        send.tap()
        XCTAssertTrue(send.waitForNonExistence(timeout: 5), "A plain tap must submit the follow-up draft")
        XCTAssertFalse(queueNext.exists, "A plain tap must not open the menu")
    }

    func testTextDraftKeepsOnePrimaryButtonDuringActiveResponse() throws {
        self.launchApp(
            for: ScreenshotTarget(
                initialTab: "chat",
                initialDestination: "chat",
                name: "chat-text-draft-stop-active-response"),
            additionalArguments: ["--openclaw-hold-initial-chat-run"])

        let app = try XCTUnwrap(self.app)
        let input = self.chatMessageInput(in: app)
        XCTAssertTrue(input.waitForExistence(timeout: 8))
        input.tap()
        input.typeText("Keep this response running.")
        let send = app.buttons["chat-send-message"]
        self.waitForEnabled(send)
        send.tap()

        let stop = app.buttons["Stop response"]
        XCTAssertTrue(stop.waitForExistence(timeout: 8))
        self.waitForEnabled(stop)
        input.tap()
        input.typeText("Keep this follow-up draft")
        self.attachScreenshot(named: "text-draft-during-active-response")
        // One primary button. This fixture has no outbox, so the draft cannot go out during the reply:
        // Send shows disabled, and a tap never stops the reply.
        XCTAssertTrue(send.waitForExistence(timeout: 8))
        XCTAssertFalse(send.isEnabled)
        XCTAssertFalse(stop.exists, "Stop and Send must never show together")
        self.assertMinimumTouchTarget(send)

        input.typeText(String(repeating: XCUIKeyboardKey.delete.rawValue, count: "Keep this follow-up draft".count))
        XCTAssertTrue(stop.waitForExistence(timeout: 8), "Clearing the draft must bring back Stop")
        self.waitForEnabled(stop)
        stop.tap()
        XCTAssertTrue(stop.waitForNonExistence(timeout: 8))
        input.tap()
        input.typeText("Keep this follow-up draft")
        self.waitForEnabled(send)
        send.tap()
        XCTAssertTrue(app.staticTexts["Keep this follow-up draft"].waitForExistence(timeout: 8))
    }

    func testVoiceNoteSendsFromRecording() throws {
        self.continueAfterFailure = false
        for appearance in ["light", "dark"] {
            XCUIApplication().resetAuthorizationStatus(for: .microphone)
            self.launchApp(
                for: Self.chatScreenshotTarget,
                appearance: appearance,
                additionalArguments: ["--openclaw-hold-initial-chat-run", "--openclaw-voice-note-fixture"])
            let app = try XCTUnwrap(self.app)
            let mic = app.buttons["chat-dictation-control"]
            let record = app.buttons["Record Voice Note"]
            let send = app.buttons["Send voice note"]
            let cancel = app.buttons["Cancel voice note"]
            XCTAssertTrue(mic.waitForExistence(timeout: 8))
            mic.press(forDuration: 0.8)
            record.tap()
            let alert = XCUIApplication(bundleIdentifier: "com.apple.springboard").alerts.firstMatch
            let allow = alert.buttons["Allow"].firstMatch
            XCTAssertTrue(allow.wait(for: \.isHittable, toEqual: true, timeout: 8))
            allow.tap()
            self.waitForHittable(true, of: send)
            XCTAssertLessThan(cancel.frame.maxX, send.frame.minX)
            XCTAssertEqual(send.frame.width, 44, accuracy: 1)
            XCTAssertEqual(send.frame.height, send.frame.width, accuracy: 1)
            XCTAssertEqual(send.frame.midY, cancel.frame.midY, accuracy: 1)
            let timer = app.staticTexts["Recording"]
            XCTAssertTrue(timer.waitForExistence(timeout: 5))
            XCTAssertEqual(send.frame.midY, timer.frame.midY, accuracy: 1)
            XCTAssertLessThan(timer.frame.maxX, send.frame.minX)
            XCUIDevice.shared.press(.home)
            XCTAssertTrue(app.wait(for: .runningBackground, timeout: 8) || app.state == .runningBackgroundSuspended)
            app.activate()
            self.waitForHittable(true, of: send)
            XCTAssertFalse(timer.exists)
            XCTAssertTrue(app.staticTexts["Voice note"].exists)
            XCTAssertFalse(app.buttons["Stop response"].exists)
            self.attachScreenshot(named: "voice-note-interrupted-" + appearance)
            cancel.tap()
            XCTAssertTrue(mic.waitForExistence(timeout: 8))
            XCTAssertFalse(app.buttons["Stop response"].exists)

            mic.press(forDuration: 0.8)
            record.tap()
            self.waitForHittable(true, of: send)
            self.attachScreenshot(named: "voice-note-recording-" + appearance)
            send.tap()
            XCTAssertTrue(send.waitForNonExistence(timeout: 8))
            let note = app.descendants(matching: .any).matching(NSPredicate(
                format: "label CONTAINS[c] %@ OR label CONTAINS[c] %@", "Voice note", ".m4a")).firstMatch
            XCTAssertTrue(note.waitForExistence(timeout: 8))
            let stop = app.buttons["Stop response"]
            XCTAssertTrue(stop.waitForExistence(timeout: 8))
            self.waitForEnabled(stop)
            XCTAssertFalse(app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", "Remove attachment:"))
                .firstMatch.exists)
            self.attachScreenshot(named: "voice-note-sent-" + appearance)
            mic.press(forDuration: 0.8)
            record.tap()
            XCTAssertTrue(send.waitForExistence(timeout: 5))
            XCTAssertFalse(send.isEnabled)
            self.attachScreenshot(named: "voice-note-send-unavailable-" + appearance)
            cancel.tap()
            self.waitForEnabled(stop)
            stop.tap()
        }
    }

    func testHoldMicForVoiceNote() throws {
        self.continueAfterFailure = false
        XCUIApplication().resetAuthorizationStatus(for: .microphone)
        let holdArgs = [
            "--openclaw-empty-chat-fixture",
            "--openclaw-hold-initial-chat-run",
            "--openclaw-voice-note-fixture",
            "-openclaw.chat.holdMicForVoiceNote",
            "YES",
        ]
        self.launchApp(for: Self.chatScreenshotTarget, appearance: "light", additionalArguments: holdArgs)
        var app = try XCTUnwrap(self.app)
        var mic = app.buttons["chat-dictation-control"]
        var send = app.buttons["Send voice note"]
        var cancel = app.buttons["Cancel voice note"]
        var stop = app.buttons["Stop response"]
        XCTAssertTrue(mic.waitForExistence(timeout: 8))
        XCTAssertEqual(mic.label, "Hold to Record Voice Note")

        // First-use tap grants Microphone without Speech Recognition, opens hands-free recording,
        // and keeps the note available after background interruption.
        mic.tap()
        let alert = XCUIApplication(bundleIdentifier: "com.apple.springboard").alerts.firstMatch
        let allow = alert.buttons["Allow"].firstMatch
        XCTAssertTrue(allow.wait(for: \.isHittable, toEqual: true, timeout: 8))
        allow.tap()
        self.waitForHittable(true, of: send)
        XCUIDevice.shared.press(.home)
        XCTAssertTrue(app.wait(for: .runningBackground, timeout: 8) || app.state == .runningBackgroundSuspended)
        app.activate()
        self.waitForHittable(true, of: send)
        XCTAssertTrue(app.staticTexts["Voice note"].exists)
        XCTAssertFalse(stop.exists)
        self.attachScreenshot(named: "hold-voice-note-interrupted")
        cancel.tap()
        XCTAssertTrue(mic.waitForExistence(timeout: 8))
        XCTAssertFalse(stop.exists)

        // Holding and sliding left past 90pt (red "Release to cancel") discards without sending.
        let start = mic.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5))
        start.press(
            forDuration: 1.0,
            thenDragTo: start.withOffset(CGVector(dx: -115, dy: 0)),
            withVelocity: .slow,
            thenHoldForDuration: 0.8)
        XCTAssertTrue(mic.waitForExistence(timeout: 5))
        XCTAssertFalse(send.exists)
        XCTAssertFalse(stop.exists)

        // Holding with an existing draft stops into the review row instead of auto-sending,
        // and explicit Send leaves the draft intact.
        let input = app.textViews["chat-message-input"]
        XCTAssertTrue(input.waitForExistence(timeout: 5))
        input.tap()
        input.typeText("Keep this draft")
        mic.press(forDuration: 1.4)
        self.waitForHittable(true, of: send)
        XCTAssertTrue(app.staticTexts["Voice note"].exists)
        XCTAssertFalse(stop.exists)
        self.attachScreenshot(named: "hold-voice-note-draft-review")
        send.tap()
        XCTAssertTrue(send.waitForNonExistence(timeout: 8))
        let notePredicate = NSPredicate(format: "label CONTAINS[c] %@ OR label CONTAINS[c] %@", "Voice note", ".m4a")
        XCTAssertTrue(app.descendants(matching: .any).matching(notePredicate).firstMatch.waitForExistence(timeout: 8))
        XCTAssertTrue(stop.waitForExistence(timeout: 8))
        self.waitForEnabled(stop)
        stop.tap()
        XCTAssertTrue(stop.waitForNonExistence(timeout: 8))
        XCTAssertEqual(input.value as? String, "Keep this draft")

        // Holding on an empty connected chat (even starting with keyboard open) auto-sends on release.
        self.launchApp(for: Self.chatScreenshotTarget, appearance: "light", additionalArguments: holdArgs)
        app = try XCTUnwrap(self.app)
        let emptyInput = app.textViews["chat-message-input"]
        XCTAssertTrue(emptyInput.waitForExistence(timeout: 8))
        emptyInput.tap()
        mic = app.buttons["chat-dictation-control"]
        stop = app.buttons["Stop response"]
        XCTAssertTrue(mic.waitForExistence(timeout: 8))
        mic.press(forDuration: 1.4)
        XCTAssertTrue(app.descendants(matching: .any).matching(notePredicate).firstMatch.waitForExistence(timeout: 8))
        XCTAssertTrue(stop.waitForExistence(timeout: 8))
        self.attachScreenshot(named: "hold-voice-note-auto-sent")
        self.waitForEnabled(stop)
        stop.tap()
    }

    func testVoiceRenditionsStayVisibleBesideConsultAnswers() throws {
        self.launchApp(
            for: ScreenshotTarget(
                initialTab: "chat",
                initialDestination: "chat",
                name: "voice-consult-rows"),
            additionalArguments: ["--openclaw-voice-consult-rows-fixture"])
        let app = try XCTUnwrap(self.app)
        let latest = app.staticTexts
            .matching(NSPredicate(format: "label BEGINSWITH %@", "VOICE_SPOKEN_AFTER"))
            .firstMatch
        XCTAssertTrue(latest.waitForExistence(timeout: 8))
        let question = app.staticTexts["Which build is on my phone?"]
        for _ in 0..<6 where !question.isHittable {
            app.swipeDown()
        }
        self.attachScreenshot(named: "voice-consult-rows")
        let spokenFirst = app.staticTexts
            .matching(NSPredicate(format: "label BEGINSWITH %@", "VOICE_SPOKEN_FIRST"))
            .firstMatch
        XCTAssertTrue(spokenFirst.exists, "SPOKEN_ROW_FOLDED_INTO_WORK")
    }

    func testTemplatePluginReceipts() throws {
        self.launchApp(
            for: ScreenshotTarget(initialTab: "chat", initialDestination: "chat", name: "template-plugin-receipts"),
            additionalArguments: ["--openclaw-template-plugin-receipts-fixture", "--openclaw-no-reactions-fixture"])
        let app = try XCTUnwrap(self.app)
        XCTAssertTrue(app.staticTexts["Set up the weekly report template."].waitForExistence(timeout: 8))
        self.attachScreenshot(named: "template-plugin-receipts")
        XCTAssertTrue(app.staticTexts["Installed Calendar Notes"].waitForExistence(timeout: 5))
        let failed = app.staticTexts.matching(NSPredicate(format: "label CONTAINS %@", "Install Report Export"))
            .firstMatch
        XCTAssertTrue(failed.label.contains("Failed"))
        XCTAssertTrue(failed.label.contains("Package version unavailable."))
        XCTAssertFalse(app.buttons["Installed Calendar Notes"].exists)
    }

    func testRestartNotices() throws {
        self.launchApp(
            for: ScreenshotTarget(initialTab: "chat", initialDestination: "chat", name: "restart-notices"),
            additionalArguments: ["--openclaw-restart-notices-fixture", "--openclaw-no-reactions-fixture"])
        let app = try XCTUnwrap(self.app)
        XCTAssertTrue(app.staticTexts["Export the review notes when the build finishes."].waitForExistence(timeout: 8))
        self.attachScreenshot(named: "restart-notices")
        XCTAssertTrue(app.buttons["Background task"].exists)
        XCTAssertTrue(app.staticTexts["Gateway restarted after installing an update."].exists)
        XCTAssertTrue(app.staticTexts["Gateway restarted mid-reply. Molty was asked to finish the response."].exists)
        app.buttons["Background task"].tap()
        XCTAssertTrue(app.staticTexts["The background export finished. The review notes are ready."]
            .waitForExistence(timeout: 5))
        self.attachScreenshot(named: "restart-notices-open")
    }

    func testCatalogTruncation() throws {
        self.launchApp(
            for: ScreenshotTarget(initialTab: "chat", initialDestination: "chat", name: "catalog-truncation"),
            additionalArguments: ["--openclaw-catalog-truncation-fixture", "--openclaw-no-reactions-fixture"])
        let app = try XCTUnwrap(self.app)
        XCTAssertTrue(app.staticTexts["Which tools did that session have?"].waitForExistence(timeout: 8))
        self.attachScreenshot(named: "catalog-truncation")
        XCTAssertTrue(app.staticTexts["Output truncated"].waitForExistence(timeout: 5))
        XCTAssertFalse(app.buttons["Output truncated"].exists)
    }

    func testSystemNoticesExpandAndCollapseWithoutLosingTheirBody() throws {
        self.launchApp(
            for: ScreenshotTarget(
                initialTab: "chat", initialDestination: "chat", name: "system-notices"),
            additionalArguments: ["--openclaw-system-notices-fixture", "--openclaw-no-reactions-fixture"])
        let app = try XCTUnwrap(self.app)
        XCTAssertTrue(app.staticTexts["Notice fixture ready."].waitForExistence(timeout: 8))
        self.attachScreenshot(named: "system-notices-collapsed")

        let context = app.buttons.matching(NSPredicate(format: "label CONTAINS[c] %@", "injected context"))
        XCTAssertFalse(context.firstMatch.exists)
        let disclosure = app.buttons.matching(NSPredicate(format: "label CONTAINS[c] %@", "background task")).firstMatch
        let body = app.staticTexts.matching(NSPredicate(format: "label BEGINSWITH %@", "TASK_START")).firstMatch
        XCTAssertTrue(disclosure.waitForExistence(timeout: 5))
        XCTAssertFalse(body.exists)
        disclosure.tap()
        XCTAssertTrue(body.waitForExistence(timeout: 5))
        XCTAssertTrue(body.label.contains("TASK_END"))
        disclosure.tap()
        XCTAssertTrue(body.waitForNonExistence(timeout: 5))
        self.attachScreenshot(named: "system-notices-recollapsed")
    }

    func testRejectedSendKeepsKeyboardAndDraft() throws {
        self.launchApp(for: Self.chatScreenshotTarget, additionalArguments: ["--openclaw-empty-chat-fixture"])
        let app = try XCTUnwrap(self.app)
        let input = self.chatMessageInput(in: app)
        XCTAssertTrue(input.waitForExistence(timeout: 8))
        input.tap()
        input.typeText("/")
        let send = app.buttons["chat-send-message"]
        self.waitForEnabled(send)
        send.tap()
        self.waitForValue("/", of: input)
        XCTAssertTrue(app.keyboards.firstMatch.exists)
        input.typeText("more")
        XCTAssertEqual(input.value as? String, "/more")
    }

    func testKeyboardOpenPreservesTranscriptAndFollowsLiveEdgeAfterSend() throws {
        try XCTSkipIf(UIDevice.current.userInterfaceIdiom != .phone, "Phone keyboard proof only")
        self.launchApp(
            for: ScreenshotTarget(
                initialTab: "chat",
                initialDestination: "chat",
                name: "keyboard-follow"),
            additionalArguments: ["--openclaw-long-chat-fixture"])
        let app = try XCTUnwrap(self.app)

        let latestSeededReply = app.staticTexts["OPENCLAW_LONG_CHAT_LATEST"]
        XCTAssertTrue(latestSeededReply.waitForExistence(timeout: 8))
        let transcript = try self.chatTranscript(in: app)
        let work = app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", "Worked")).firstMatch
        XCTAssertTrue(work.waitForExistence(timeout: 5))
        work.tap()
        let result = app.buttons["chat-tool-activity-fixture-long-review"]
        XCTAssertTrue(result.waitForExistence(timeout: 5))
        result.tap()
        let earlier = app.staticTexts.matching(NSPredicate(
            format: "label BEGINSWITH %@", "Earlier response context.")).firstMatch
        XCTAssertTrue(earlier.waitForExistence(timeout: 5))
        let closeDetails = app.buttons["chat-tool-sheet-close"]
        if !closeDetails.isHittable { app.navigationBars.buttons["BackButton"].tap() }
        closeDetails.tap()
        XCTAssertTrue(earlier.waitForNonExistence(timeout: 5))
        // A visible text leaf can be unhittable inside its accessible message container.
        // This setup needs the reply's pixels in the viewport, not a tap target.
        for _ in 0..<12 where !latestSeededReply.exists || !transcript.frame.contains(latestSeededReply.frame) {
            transcript.swipeUp()
        }
        XCTAssertTrue(transcript.frame.contains(latestSeededReply.frame))
        self.assertElementHasRenderedContent(latestSeededReply, named: "seeded reply after expanding work")

        // Revealing the reply after expanding work does not establish live-edge following.
        let initialJumpToLatest = app.buttons["Jump to latest reply"]
        if initialJumpToLatest.exists {
            initialJumpToLatest.tap()
        }
        XCTAssertTrue(initialJumpToLatest.waitForNonExistence(timeout: 3))

        let input = self.chatMessageInput(in: app)
        XCTAssertTrue(input.waitForExistence(timeout: 8))
        self.waitForEnabled(input)
        input.tap()
        let keyboard = app.keyboards.firstMatch
        XCTAssertTrue(keyboard.waitForExistence(timeout: 3))
        func visibleAreaAboveKeyboard() -> CGRect {
            transcript.frame.intersection(CGRect(
                x: app.frame.minX,
                y: app.frame.minY,
                width: app.frame.width,
                height: keyboard.frame.minY - app.frame.minY))
        }
        XCTAssertTrue(latestSeededReply.exists)
        XCTAssertTrue(latestSeededReply.frame.intersects(visibleAreaAboveKeyboard()))
        XCTAssertLessThanOrEqual(latestSeededReply.frame.maxY, keyboard.frame.minY + 1)
        self.assertElementHasRenderedContent(latestSeededReply, named: "seeded reply after keyboard opens")

        let promptPrefix = "Check the "
        let promptSuffix = "release plan."
        let prompt = promptPrefix + promptSuffix
        input.typeText(promptPrefix)
        XCTAssertTrue(latestSeededReply.exists)
        XCTAssertTrue(latestSeededReply.frame.intersects(visibleAreaAboveKeyboard()))
        self.assertElementHasRenderedContent(latestSeededReply, named: "seeded reply while typing")
        input.typeText(promptSuffix)
        XCTAssertEqual(input.value as? String, prompt)
        XCTAssertTrue(latestSeededReply.exists)
        XCTAssertTrue(latestSeededReply.frame.intersects(visibleAreaAboveKeyboard()))
        XCTAssertLessThanOrEqual(latestSeededReply.frame.maxY, keyboard.frame.minY + 1)
        self.attachScreenshot(named: "keyboard-transcript-visible-while-typing")

        let send = app.buttons["chat-send-message"]
        XCTAssertTrue(send.waitForExistence(timeout: 5))
        XCTAssertTrue(send.isEnabled)
        send.tap()

        XCTAssertTrue(keyboard.waitForNonExistence(timeout: 3))
        let sentPrompt = app.staticTexts.matching(
            NSPredicate(format: "label == %@", prompt))
            .firstMatch
        XCTAssertTrue(sentPrompt.waitForExistence(timeout: 8))
        let reply = app.staticTexts.matching(
            NSPredicate(format: "label CONTAINS %@", "keep the mobile workflow connected to the gateway"))
            .firstMatch
        XCTAssertTrue(reply.waitForExistence(timeout: 8))
        XCTAssertTrue(app.descendants(matching: .any)["chat-working-status"].waitForNonExistence(timeout: 1))
        XCTAssertTrue(reply.frame.intersects(transcript.frame))
        XCTAssertLessThanOrEqual(reply.frame.maxY, input.frame.minY + 1)
        self.assertElementHasRenderedContent(reply, named: "reply after send")
        XCTAssertFalse(app.buttons["Jump to latest reply"].exists)
        self.attachScreenshot(named: "keyboard-transcript-visible-after-send")

        // Keep repeated typing and reader positioning on the real editor with deterministic history.
        // With the keyboard closed, keep the question and start of its answer in view.
        let anchoredPrompt = String(
            repeating: "Reader context keeps the question anchored as the reply arrives.\n",
            count: 9) + "Keep this reply anchored."
        self.waitForEnabled(input)
        input.tap()
        input.typeText(anchoredPrompt)
        XCTAssertTrue(keyboard.waitForExistence(timeout: 3))
        try self.dismissChatKeyboardThroughTranscript(in: app)
        XCTAssertTrue(sentPrompt.frame.intersects(transcript.frame))
        self.assertElementHasRenderedContent(sentPrompt, named: "sent prompt after keyboard dismissal")
        XCTAssertEqual(input.value as? String, anchoredPrompt)
        XCTAssertTrue(send.isEnabled)
        send.tap()
        let submitted = app.staticTexts.matching(NSPredicate(format: "label == %@", anchoredPrompt)).firstMatch
        XCTAssertTrue(submitted.waitForExistence(timeout: 5))
        let response = app.staticTexts.matching(NSPredicate(
            format: "label CONTAINS %@ AND label CONTAINS %@",
            "I can help with",
            "Keep this reply anchored.")).firstMatch
        XCTAssertTrue(response.waitForExistence(timeout: 8))
        XCTAssertTrue(app.descendants(matching: .any)["chat-working-status"].waitForNonExistence(timeout: 5))

        let jumpToLatest = app.buttons["Jump to latest reply"]
        let questionAndReplyStartVisible = XCTNSPredicateExpectation(
            predicate: NSPredicate { _, _ in
                let viewport = transcript.frame
                return submitted.exists && response.exists &&
                    submitted.frame.minY >= viewport.minY && submitted.frame.minY < viewport.midY &&
                    response.frame.minY >= viewport.minY && response.frame.minY < viewport.maxY
            },
            object: nil)
        XCTAssertEqual(XCTWaiter.wait(for: [questionAndReplyStartVisible], timeout: 5), .completed)
        XCTAssertTrue(jumpToLatest.waitForExistence(timeout: 3))
        let finalReply = response
        self.assertElementHasRenderedContent(submitted, named: "anchored question with keyboard closed")
        self.assertElementHasRenderedContent(finalReply, named: "start of anchored reply")
        self.attachScreenshot(named: "keyboard-closed-question-and-reply-start")

        transcript.swipeDown()
        XCTAssertTrue(jumpToLatest.waitForExistence(timeout: 3))
        self.attachScreenshot(named: "reader-manual-departure")
        jumpToLatest.tap()
        XCTAssertTrue(jumpToLatest.waitForNonExistence(timeout: 3))
        let replyVisible = XCTNSPredicateExpectation(
            predicate: NSPredicate { _, _ in
                finalReply.exists && finalReply.frame.intersects(transcript.frame)
            },
            object: nil)
        XCTAssertEqual(XCTWaiter.wait(for: [replyVisible], timeout: 5), .completed)
        self.assertElementHasRenderedContent(finalReply, named: "reply after explicit Jump")
        self.attachScreenshot(named: "reader-returned-to-latest")

        self.assertStatusBarScroll(in: app, transcript: transcript, reply: finalReply, jumpToLatest: jumpToLatest)
    }

    private func assertStatusBarScroll(
        in app: XCUIApplication, transcript: XCUIElement, reply finalReply: XCUIElement, jumpToLatest: XCUIElement)
    {
        // Target the actual system clock AX element without activating SpringBoard.
        XCTAssertEqual(app.state, .runningForeground)
        self.attachScreenshot(named: "reader-before-system-clock")
        let springboard = XCUIApplication(bundleIdentifier: "com.apple.springboard")
        let clock = springboard.statusBars.staticTexts.firstMatch
        XCTAssertTrue(clock.waitForExistence(timeout: 3))
        XCTAssertEqual(app.state, .runningForeground)
        clock.tap()
        guard app.state == .runningForeground else {
            XCTFail("Status-bar input left the app; this is not native-navigation evidence")
            return
        }
        self.attachScreenshot(named: "reader-after-status-bar-input")
        let readerDepartedLatest = XCTNSPredicateExpectation(
            predicate: NSPredicate { _, _ in
                app.state == .runningForeground &&
                    (!finalReply.exists || !finalReply.frame.intersects(transcript.frame))
            },
            object: nil)
        XCTAssertEqual(XCTWaiter.wait(for: [readerDepartedLatest], timeout: 5), .completed)
        XCTAssertEqual(app.state, .runningForeground)
        XCTAssertTrue(jumpToLatest.waitForExistence(timeout: 3))
        self.assertElementHasRenderedContent(transcript, named: "transcript after status bar scroll")
        self.attachScreenshot(named: "reader-status-bar-navigation")
        jumpToLatest.tap()
        XCTAssertTrue(jumpToLatest.waitForNonExistence(timeout: 3))
        self.assertLatestReplyVisible(finalReply, in: transcript)
        self.attachScreenshot(named: "reader-latest-after-clock-jump")
    }

    private func assertLatestReplyVisible(_ reply: XCUIElement, in transcript: XCUIElement) {
        let visible = XCTNSPredicateExpectation(
            predicate: NSPredicate { _, _ in
                reply.exists && !reply.frame.isEmpty && reply.frame.intersects(transcript.frame)
            },
            object: nil)
        XCTAssertEqual(XCTWaiter.wait(for: [visible], timeout: 5), .completed)
        self.assertElementHasRenderedContent(reply, named: "latest reply after Jump")
    }

    func testAnthropicWorkChunksKeepNarrationVisibleInOrder() throws {
        self.launchApp(
            for: Self.chatScreenshotTarget,
            additionalArguments: ["--openclaw-anthropic-work-chunks-fixture", "--openclaw-no-reactions-fixture"])
        let app = try XCTUnwrap(self.app)
        let first = app.staticTexts["I will read the sample file."]
        let second = app.staticTexts["The file looks good. I will run the check."]
        let final = app.staticTexts["All checks passed."]
        XCTAssertTrue(final.waitForExistence(timeout: 8))
        self.attachScreenshot(named: "180490-after-initial")
        XCTAssertTrue(first.exists)
        XCTAssertTrue(second.exists)
        let work = app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", "Worked"))
        XCTAssertEqual(work.count, 2, "Each adjacent tool/result pair needs its own disclosure")
        let firstWork = work.element(boundBy: 0)
        let secondWork = work.element(boundBy: 1)
        XCTAssertLessThan(first.frame.maxY, firstWork.frame.midY)
        XCTAssertLessThan(firstWork.frame.midY, second.frame.minY)
        XCTAssertLessThan(second.frame.maxY, secondWork.frame.midY)
        XCTAssertLessThan(secondWork.frame.midY, final.frame.minY)
        for (index, disclosure) in [firstWork, secondWork].enumerated() {
            disclosure.tap()
            XCTAssertTrue(first.exists)
            XCTAssertTrue(second.exists)
            XCTAssertTrue(final.exists)
            let detail = index == 0 ? "sample.txt" : "printf checked"
            let otherDetail = index == 0 ? "printf checked" : "sample.txt"
            let tool = app.descendants(matching: .any).matching(NSPredicate(
                format: "value CONTAINS %@", detail)).firstMatch
            let otherTool = app.descendants(matching: .any).matching(NSPredicate(
                format: "value CONTAINS %@", otherDetail)).firstMatch
            XCTAssertTrue(tool.waitForExistence(timeout: 5), "The selected tool did not expand")
            XCTAssertFalse(otherTool.exists, "Expanding one chunk must not expand the other")
            self.attachScreenshot(named: "180490-after-work-\(index + 1)-expanded")
            disclosure.tap()
        }
        self.assertElementHasRenderedContent(first, named: "first narration outside work")
        self.assertElementHasRenderedContent(second, named: "second narration outside work")
        self.assertElementHasRenderedContent(final, named: "final answer outside work")
        self.attachScreenshot(named: "180490-after-collapsed")
    }

    func testUnknownOutcomeStepUsesLocalToolTitle() throws {
        self.launchApp(
            for: Self.chatScreenshotTarget,
            additionalArguments: ["--openclaw-step-labels-fixture"])
        let app = try XCTUnwrap(self.app)
        XCTAssertTrue(app.staticTexts["Local readiness checked."].waitForExistence(timeout: 8))
        let work = app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", "Worked")).firstMatch
        XCTAssertTrue(work.waitForExistence(timeout: 5))
        work.tap()
        app.buttons["Ran 3 commands"].tap()
        // A command row names what ran: "Ran" once it finished, "Run" while its outcome is unknown
        // (web chat-tool-card-row.solid.tsx:128-139).
        for (command, expectedStatus, verb) in [
            ("printf ready", "Outcome unknown", "Run"),
            ("printf missing", "No result", "Run"),
            ("printf complete", "Finished", "Ran"),
        ] {
            let row = app.descendants(matching: .any).matching(NSPredicate(
                format: "label == %@ AND value CONTAINS %@", verb, command)).firstMatch
            XCTAssertTrue(row.waitForExistence(timeout: 5), "Missing tool row: \(command)")
            XCTAssertTrue(
                (row.value as? String)?.hasPrefix(expectedStatus) == true,
                "The row must retain the prepared outcome for \(command)")
            // Preserve visible uncertainty even when the row has no disclosure.
            let image = try XCTUnwrap(row.screenshot().image.cgImage)
            let recognition = VNRecognizeTextRequest()
            recognition.recognitionLevel = .accurate
            recognition.recognitionLanguages = ["en-US"]
            try VNImageRequestHandler(cgImage: image, options: [:]).perform([recognition])
            let text = (recognition.results ?? []).compactMap { $0.topCandidates(1).first?.string }
                .joined(separator: " ").lowercased()
            XCTAssertTrue(text.contains(verb.lowercased()), "Rendered command verb was not recognized: \(text)")
            XCTAssertEqual(
                text.contains("outcome unknown"),
                command == "printf ready",
                "Wrong visible outcome cue: \(text)")
            XCTAssertEqual(
                text.contains("no result"),
                command == "printf missing",
                "Wrong missing-output cue: \(text)")
            XCTAssertFalse(text.contains("finished"), "Collapsed row has a status badge: \(text)")
            if command == "printf ready" {
                row.tap()
                XCTAssertTrue(app.staticTexts["ready"].waitForExistence(timeout: 5))
                XCTAssertTrue(app.staticTexts["Output"].exists)
                self.attachScreenshot(named: "step-output")
                let closeDetails = app.buttons["chat-tool-sheet-close"]
                if !closeDetails.isHittable { app.navigationBars.buttons["BackButton"].tap() }
                closeDetails.tap()
                XCTAssertTrue(row.waitForExistence(timeout: 5))
                XCTAssertTrue((row.value as? String)?.hasPrefix(expectedStatus) == true)
            }
        }
        self.attachScreenshot(named: "step-labels-expanded")
        XCTAssertTrue(app.staticTexts["Local readiness checked."].exists)
    }

    func testNestedCustomToolsExposeResultsQuietDetailsAndPendingAuthority() throws {
        self.executionTimeAllowance = 90
        self.launchApp(for: Self.chatScreenshotTarget, additionalArguments: [
            "--openclaw-step-labels-fixture", "--openclaw-nested-tools-fixture",
        ])
        let app = try XCTUnwrap(self.app)
        XCTAssertTrue(app.staticTexts["Local readiness checked."].waitForExistence(timeout: 8))
        let transcript = try self.chatTranscript(in: app)
        func inspect(_ id: String, status: String, output: String?) {
            let rows = app.buttons.matching(identifier: "chat-tool-activity-" + id)
            let row = rows.firstMatch
            for _ in 0..<6 where !row.isHittable {
                transcript.swipeDown()
            }
            XCTAssertEqual(
                rows.count,
                1,
                "The nested carrier does not duplicate its operation: \(app.debugDescription)")
            XCTAssertTrue((row.value as? String)?.hasPrefix(status) == true)
            XCTAssertTrue(row.isHittable)
            self.assertElementHasRenderedContent(row, named: id + " transcript control")
            if let output {
                XCTAssertFalse(app.staticTexts[output].exists, "The result belongs in the details sheet")
            }
            row.tap()
            XCTAssertTrue(app.staticTexts["Input"].waitForExistence(timeout: 5))
            if let output {
                let result = app.staticTexts[output]
                XCTAssertTrue(result.waitForExistence(timeout: 5))
                XCTAssertEqual(result.label, output)
                self.assertElementHasRenderedContent(result, named: id + " details output")
                self.attachScreenshot(named: "nested-custom-" + id + "-expanded")
            } else {
                XCTAssertFalse(app.staticTexts["Output"].exists, "A pending receipt has no result")
            }
            if !app.buttons["chat-tool-sheet-close"].isHittable { app.navigationBars.buttons["BackButton"].tap() }
            app.buttons["chat-tool-sheet-close"].tap()
            if let output {
                XCTAssertTrue(app.staticTexts[output].waitForNonExistence(timeout: 5))
            }
        }
        inspect("fixture-nested-success", status: "Finished", output: "Sanitized nested success output")
        inspect("fixture-nested-failed", status: "Failed", output: "Recorded nested output")
        inspect("fixture-nested-pending", status: "Working", output: nil)

        let input = self.chatMessageInput(in: app)
        input.tap()
        input.typeText("Transition the nested success fixture to pending")
        let send = app.buttons["chat-send-message"]
        self.waitForEnabled(send)
        send.tap()
        if app.keyboards.firstMatch.exists { try self.dismissChatKeyboardThroughTranscript(in: app) }
        inspect("fixture-nested-success", status: "Working", output: nil)
        XCTAssertFalse(app.staticTexts["Sanitized nested success output"].exists)
    }

    func testCompletedWorkDisclosureKeepsFinalReplyVisible() throws {
        self.launchApp(
            for: Self.chatScreenshotTarget,
            additionalArguments: ["--openclaw-long-chat-fixture"])
        let app = try XCTUnwrap(self.app)
        let latest = app.staticTexts["OPENCLAW_LONG_CHAT_LATEST"]
        XCTAssertTrue(latest.waitForExistence(timeout: 8))
        self.attachScreenshot(named: "completed-work-initial")

        let work = app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", "Worked")).firstMatch
        XCTAssertTrue(work.waitForExistence(timeout: 5))
        XCTAssertGreaterThanOrEqual(work.frame.height, 44)
        let earlier = app.staticTexts.matching(NSPredicate(
            format: "label BEGINSWITH %@", "Earlier response context.")).firstMatch
        XCTAssertFalse(earlier.exists)
        let composer = app.otherElements["chat-composer-surface"]
        XCTAssertLessThanOrEqual(latest.frame.maxY, composer.frame.minY)
        self.assertElementHasRenderedContent(latest, named: "final reply with work collapsed")
        work.tap()
        let result = app.buttons["chat-tool-activity-fixture-long-review"]
        XCTAssertTrue(result.waitForExistence(timeout: 5))
        result.tap()
        XCTAssertTrue(earlier.waitForExistence(timeout: 5))
        self.attachScreenshot(named: "completed-work-expanded")
        let closeDetails = app.buttons["chat-tool-sheet-close"]
        if !closeDetails.isHittable { app.navigationBars.buttons["BackButton"].tap() }
        closeDetails.tap()
        XCTAssertTrue(earlier.waitForNonExistence(timeout: 5))
        let transcript = try self.chatTranscript(in: app)
        for _ in 0..<12 where !work.isHittable {
            transcript.swipeDown()
        }
        XCTAssertTrue(work.isHittable)
        work.tap()
        XCTAssertTrue(result.waitForNonExistence(timeout: 5))
        XCTAssertLessThanOrEqual(latest.frame.maxY, composer.frame.minY)
        self.assertElementHasRenderedContent(latest, named: "final reply after collapsing work again")
        self.attachScreenshot(named: "completed-work-collapsed-again")
    }

    func testLandscapeTranscriptScrollsBeneathComposer() throws {
        try XCTSkipUnless(UIDevice.current.userInterfaceIdiom == .phone, "Compact landscape chat")
        XCUIDevice.shared.orientation = .landscapeLeft
        defer { XCUIDevice.shared.orientation = .portrait }
        self.launchApp(for: Self.chatScreenshotTarget, additionalArguments: ["--openclaw-chat-switch-fixture"])
        let app = try XCTUnwrap(self.app)
        let latest = app.staticTexts["OPENCLAW_SWITCH_A_LATEST"]
        XCTAssertTrue(latest.waitForExistence(timeout: 8))
        let transcript = try self.chatTranscript(in: app)
        let composer = app.otherElements["chat-composer-surface"]
        XCTAssertTrue(composer.waitForExistence(timeout: 3))
        XCTAssertGreaterThan(app.frame.width, app.frame.height)
        transcript.swipeDown(velocity: .slow)
        let capture = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
        capture.name = "landscape-composer-edge"
        capture.lifetime = .keepAlways
        self.add(capture)
        XCTAssertGreaterThan(transcript.frame.maxY, composer.frame.midY)
    }

    func testIPadTranscriptStaysInsideComposerColumn() throws {
        try XCTSkipIf(UIDevice.current.userInterfaceIdiom != .pad, "iPad reading-column proof only")
        defer { XCUIDevice.shared.orientation = .portrait }
        for (orientation, name) in [
            (UIDeviceOrientation.portrait, "portrait"),
            (UIDeviceOrientation.landscapeLeft, "landscape"),
        ] {
            XCUIDevice.shared.orientation = orientation
            self.launchApp(
                for: Self.chatScreenshotTarget,
                additionalArguments: ["--openclaw-long-chat-fixture"])
            let app = try XCTUnwrap(self.app)
            let composer = app.otherElements["chat-composer-surface"]
            XCTAssertTrue(composer.waitForExistence(timeout: 8))
            let transcript = try self.chatTranscript(in: app)
            let assistant = app.otherElements["chat-assistant-message-body"].firstMatch
            XCTAssertTrue(assistant.waitForExistence(timeout: 8))
            // Check the assistant container, not a short text leaf that fits even in a full-width row.
            XCTAssertGreaterThanOrEqual(assistant.frame.minX, composer.frame.minX - 24)
            XCTAssertLessThanOrEqual(assistant.frame.maxX, composer.frame.maxX + 24)
            self.assertElementHasRenderedContent(assistant, named: "iPad assistant column \(name)")
            self.attachScreenshot(named: "ipad-assistant-column-\(name)")
            let user = app.staticTexts["Prepare a detailed project review."]
            for _ in 0..<4 where !user.exists || !user.frame.intersects(transcript.frame) {
                transcript.swipeDown()
            }
            XCTAssertTrue(user.exists)
            guard user.exists else { return }
            XCTAssertTrue(user.frame.intersects(transcript.frame))
            XCTAssertGreaterThanOrEqual(user.frame.minX, composer.frame.minX - 24)
            XCTAssertLessThanOrEqual(user.frame.maxX, composer.frame.maxX + 24)
            XCTAssertGreaterThanOrEqual(user.frame.maxX, composer.frame.maxX - 48)
            self.assertElementHasRenderedContent(user, named: "iPad user column \(name)")
            self.attachScreenshot(named: "ipad-user-column-\(name)")
        }
    }

    func testExistingSessionRestoresLatestOutput() throws {
        try XCTSkipIf(UIDevice.current.userInterfaceIdiom != .phone, "Phone reader positioning proof only")
        self.launchApp(
            for: ScreenshotTarget(
                initialTab: "chat",
                initialDestination: "chat",
                name: "existing-session-latest-output"),
            additionalArguments: ["--openclaw-long-chat-fixture"])
        let app = try XCTUnwrap(self.app)

        let latest = app.staticTexts["OPENCLAW_LONG_CHAT_LATEST"]
        XCTAssertTrue(latest.waitForExistence(timeout: 8))
        let composer = app.otherElements["chat-composer-surface"]
        XCTAssertTrue(composer.waitForExistence(timeout: 3))
        XCTAssertLessThanOrEqual(latest.frame.maxY, composer.frame.minY + 1)
        XCTAssertFalse(app.buttons["Jump to latest reply"].exists)
        self.attachScreenshot(named: "existing-session-latest-output")
    }

    func testChatKeepsFirstScrollWhileModelCatalogLoads() throws {
        try XCTSkipIf(UIDevice.current.userInterfaceIdiom != .phone, "Phone reader positioning proof only")
        let app = self.configuredApp(
            for: Self.chatScreenshotTarget,
            appearance: "dark",
            screenshotMode: true,
            additionalArguments: ["--openclaw-chat-switch-fixture", "--openclaw-slow-model-catalog-fixture"])
        self.app = app
        app.launch()
        let latest = app.staticTexts["OPENCLAW_SWITCH_A_LATEST"]
        XCTAssertTrue(latest.waitForExistence(timeout: 8))
        XCTAssertTrue(latest.isHittable)
        let transcript = app.collectionViews.firstMatch
        transcript.swipeDown()
        let jump = app.buttons["Jump to latest reply"]
        XCTAssertTrue(jump.waitForExistence(timeout: 10))
        XCTAssertFalse(latest.exists && latest.isHittable)
        self.attachScreenshot(named: "chat-first-scroll")
        jump.tap()
        self.assertLatestReplyVisible(latest, in: transcript)
    }

    func testSwitchingChatsOpensAtLatestMessage() throws {
        try XCTSkipIf(UIDevice.current.userInterfaceIdiom != .phone, "Phone reader positioning proof only")
        self.launchApp(
            for: ScreenshotTarget(
                initialTab: "chat",
                initialDestination: "chat",
                name: "chat-switch-latest"),
            additionalArguments: ["--openclaw-chat-switch-fixture", "--openclaw-slow-model-catalog-fixture"])
        let app = try XCTUnwrap(self.app)
        let composer = app.otherElements["chat-composer-surface"]
        XCTAssertTrue(app.staticTexts["OPENCLAW_SWITCH_A_LATEST"].waitForExistence(timeout: 15))

        // The transcript paints while the held model catalog keeps the chat's load running.
        try self.selectSidebarDestination("Launch plan")
        let latest = app.staticTexts["OPENCLAW_SWITCH_B_LATEST"]
        let landedAtLatest = latest.waitForExistence(timeout: 2)
        self.attachScreenshot(named: "chat-switch-latest")
        XCTAssertTrue(landedAtLatest, "CHAT_SWITCH_LANDED_AWAY_FROM_LATEST")
        XCTAssertLessThanOrEqual(latest.frame.maxY, composer.frame.minY + 1)
        let first = app.staticTexts["OPENCLAW_SWITCH_B_FIRST"]
        XCTAssertFalse(first.exists && first.isHittable)
        let transcript = app.collectionViews.firstMatch
        XCTAssertTrue(transcript.waitForExistence(timeout: 3))
        transcript.swipeDown()
        transcript.swipeDown()
        let jump = app.buttons["Jump to latest reply"]
        XCTAssertTrue(jump.waitForExistence(timeout: 3))
        jump.tap()
        self.assertLatestReplyVisible(latest, in: transcript)
        self.attachScreenshot(named: "chat-switch-jump-latest")
    }

    func testTaskListLongPressOffersRefreshDismissAndClear() throws {
        self.launchApp(
            for: Self.chatScreenshotTarget,
            additionalArguments: ["--openclaw-progress-card-fixture"])
        let app = try XCTUnwrap(self.app)
        let card = app.buttons.matching(NSPredicate(
            format: "label BEGINSWITH %@", "Plan, 1 of 3 steps done")).firstMatch
        XCTAssertTrue(card.waitForExistence(timeout: 8))
        // On touch the one-line header keeps only the collapse caret.
        let actions = ["refresh", "dismiss", "clear-saved"]
        for action in actions {
            XCTAssertFalse(
                app.buttons["chat-progress-card-\(action)"].exists,
                "Task list header still has a \(action) button")
        }
        self.attachScreenshot(named: "task-list-card")

        card.press(forDuration: 0.8)
        for action in actions {
            XCTAssertTrue(
                app.buttons["chat-progress-card-\(action)"].waitForExistence(timeout: 3),
                "Task list menu has no \(action) action")
        }
        self.attachScreenshot(named: "task-list-menu")
        app.buttons["chat-progress-card-dismiss"].tap()
        XCTAssertTrue(card.waitForNonExistence(timeout: 3))
        self.attachScreenshot(named: "task-list-dismissed")
    }

    func testChatPresentationInLightAppearance() throws {
        try XCTSkipIf(UIDevice.current.userInterfaceIdiom != .phone, "Phone chat proof only")
        self.launchApp(
            for: ScreenshotTarget(
                initialTab: "chat",
                initialDestination: "chat",
                name: "chat-light"),
            appearance: "light")

        XCTAssertTrue(self.app.map { self.agentIdentity(in: $0).waitForExistence(timeout: 8) } == true)
        XCTAssertTrue(self.app?.otherElements["chat-composer-surface"].exists == true)
        self.attachScreenshot(named: "chat-light")
    }

    func testChatKeepsLayeredCanvasInDarkAppearance() throws {
        try XCTSkipIf(UIDevice.current.userInterfaceIdiom != .phone, "Phone chat proof only")
        self.launchApp(for: ScreenshotTarget(
            initialTab: "chat",
            initialDestination: "chat",
            name: "chat-dark-layered-canvas"))

        XCTAssertTrue(self.app?.otherElements["chat-composer-surface"].waitForExistence(timeout: 8) == true)
        self.assertChatCanvasIsNotSolidBlack()
        self.attachScreenshot(named: "chat-dark-layered-canvas")

        try self.sendFixtureChatMessage("Check the release status and prepare the next steps.")
        self.attachScreenshot(named: "chat-dark-soft-bottom-edge")
    }

    func testRewindRequiresConfirmationAndCancelKeepsDraft() throws {
        self.launchApp(for: Self.chatScreenshotTarget, additionalArguments: ["--openclaw-reaction-tool-fixture"])
        let app = try XCTUnwrap(self.app)
        let message = app.staticTexts["Great"]
        let input = self.chatMessageInput(in: app)
        let confirm = app.buttons["Rewind"]
        let toast = app.staticTexts["Toast.Text"]
        XCTAssertTrue(message.waitForExistence(timeout: 8))
        input.tap()
        input.typeText("Keep this draft")

        func requestRewind() {
            message.press(forDuration: 0.8)
            let rewind = app.buttons["Rewind to Here"]
            XCTAssertTrue(rewind.waitForExistence(timeout: 3))
            rewind.tap()
        }

        requestRewind()
        XCTAssertTrue(confirm.waitForExistence(timeout: 3))
        self.attachScreenshot(named: "rewind-request")
        XCTAssertFalse(toast.exists)
        // A popover drops its Cancel button. Its Rewind button sits at the edge facing the message,
        // so a tap on the far side of the message lands outside it.
        if app.buttons["Cancel"].exists {
            app.buttons["Cancel"].tap()
        } else {
            let opensAbove = confirm.frame.midY < message.frame.midY
            let y = opensAbove ? message.frame.maxY + 48 : message.frame.minY - 48
            app.coordinate(withNormalizedOffset: .zero).withOffset(CGVector(dx: 12, dy: y)).tap()
        }
        XCTAssertTrue(confirm.waitForNonExistence(timeout: 3))
        XCTAssertFalse(toast.exists)
        XCTAssertEqual(input.value as? String, "Keep this draft")
        XCTAssertTrue(app.staticTexts["React to my message with an emoji"].exists)

        requestRewind()
        XCTAssertTrue(confirm.waitForExistence(timeout: 3))
        confirm.tap()
        XCTAssertTrue(
            toast.waitForExistence(timeout: 3),
            "Only confirmation should reach the unsupported demo transport")
        XCTAssertEqual(toast.label, "Couldn’t go back to this message.")
    }

    func testSavedPromptReactionsAndQuickPalette() throws {
        try XCTSkipIf(UIDevice.current.userInterfaceIdiom != .phone, "Phone message reaction proof only")
        let prompt = "Check the release status and prepare the next steps."
        self.launchApp(
            for: Self.chatScreenshotTarget,
            additionalArguments: ["--openclaw-no-reactions-fixture"])
        try self.sendFixtureChatMessage(prompt)
        let before = try XCTUnwrap(self.app)
        XCTAssertFalse(before.descendants(matching: .any).matching(NSPredicate(
            format: "identifier BEGINSWITH %@", "chat-message-reactions-")).firstMatch.exists)
        self.attachScreenshot(named: "ios-reactions-prompt-before")
        before.staticTexts[prompt].press(forDuration: 0.8)
        XCTAssertTrue(before.buttons["Copy Message"].waitForExistence(timeout: 3))
        XCTAssertFalse(before.buttons["chat-reaction-choice-👍"].exists)

        self.launchApp(for: ScreenshotTarget(
            initialTab: "chat",
            initialDestination: "chat",
            name: "chat-message-reactions"))
        let app = try XCTUnwrap(self.app)
        try self.sendFixtureChatMessage(prompt)

        // All of a message's reactions share one pill; it opens the picker that toggles yours.
        let pill = app.buttons.matching(NSPredicate(
            format: "identifier BEGINSWITH %@ AND label CONTAINS %@", "chat-message-reactions-", "👍")).firstMatch
        XCTAssertTrue(pill.waitForExistence(timeout: 5))
        XCTAssertTrue(pill.label.contains("You, Casey reacted with 👍"))
        XCTAssertTrue(pill.label.contains("Morgan reacted with 🚀"))
        self.attachScreenshot(named: "ios-reactions-prompt-after")

        let thumbsUp = app.buttons["chat-reaction-👍"]
        let picker = app.descendants(matching: .any)["chat-reaction-picker"].firstMatch
        pill.tap()
        XCTAssertTrue(thumbsUp.waitForExistence(timeout: 3))
        XCTAssertTrue(thumbsUp.isSelected)
        thumbsUp.tap()
        XCTAssertTrue(picker.waitForNonExistence(timeout: 3))
        pill.tap()
        XCTAssertTrue(thumbsUp.wait(for: \.isSelected, toEqual: false, timeout: 5))
        XCTAssertEqual(thumbsUp.label, "Casey reacted with 👍")
        thumbsUp.tap()
        XCTAssertTrue(picker.waitForNonExistence(timeout: 3))

        app.staticTexts[prompt].press(forDuration: 0.8)
        XCTAssertTrue(app.buttons["chat-reaction-choice-👍"].waitForExistence(timeout: 3))
        XCTAssertFalse(app.buttons["chat-add-reaction"].exists)
        XCTAssertFalse(picker.exists)
        let quickEmoji = ["👍", "❤️", "🎉", "👀", "🚀", "😂"]
        let choices = quickEmoji.map { app.buttons["chat-reaction-choice-\($0)"] }
        for choice in choices {
            XCTAssertTrue(choice.exists)
        }
        for (left, right) in zip(choices, choices.dropFirst()) {
            XCTAssertLessThan(left.frame.minX, right.frame.minX)
        }
        XCTAssertTrue(choices[0].isSelected)
        XCTAssertTrue(app.buttons["chat-reaction-more"].exists)
        self.attachScreenshot(named: "ios-reactions-quick-palette")

        let preview = app.descendants(matching: .any)["chat-held-message"].firstMatch
        XCTAssertTrue(preview.exists)
        XCTAssertLessThan(choices[0].frame.maxY, preview.frame.minY)
        XCTAssertLessThan(preview.frame.maxY, app.buttons["Copy Message"].frame.minY)
        choices[5].tap()
        XCTAssertTrue(choices[5].waitForNonExistence(timeout: 3))
        XCTAssertTrue(app.buttons.matching(NSPredicate(
            format: "identifier BEGINSWITH %@ AND label CONTAINS %@", "chat-message-reactions-", "😂"))
            .firstMatch.waitForExistence(timeout: 5))
    }

    func testUserBubbleKeepsPositionWhenFirstReactionReturns() throws {
        func assertUnchanged(_ actual: CGRect, _ expected: CGRect, file: StaticString = #filePath, line: UInt = #line) {
            XCTAssertEqual(actual.minX, expected.minX, accuracy: 0.01, file: file, line: line)
            XCTAssertEqual(actual.minY, expected.minY, accuracy: 0.01, file: file, line: line)
            XCTAssertEqual(actual.width, expected.width, accuracy: 0.01, file: file, line: line)
            XCTAssertEqual(actual.height, expected.height, accuracy: 0.01, file: file, line: line)
        }

        self.launchApp(for: Self.chatScreenshotTarget, additionalArguments: ["--openclaw-reaction-tool-fixture"])
        let app = try XCTUnwrap(self.app)
        let message = app.staticTexts["Great"]
        let neighbor = app.staticTexts["React to my message with an emoji"]
        let pill = app.buttons["chat-message-reactions-thanks"]
        XCTAssertTrue(message.waitForExistence(timeout: 8))
        XCTAssertTrue(neighbor.exists)
        XCTAssertFalse(pill.exists)
        let messageFrame = message.frame
        let neighborFrame = neighbor.frame
        self.attachScreenshot(named: "user-reaction-empty")

        message.press(forDuration: 0.8)
        let choice = app.buttons["chat-reaction-choice-😂"]
        XCTAssertTrue(choice.waitForExistence(timeout: 3))
        choice.tap()
        XCTAssertTrue(pill.waitForExistence(timeout: 5))
        XCTAssertTrue(pill.isHittable)
        assertUnchanged(message.frame, messageFrame)
        assertUnchanged(neighbor.frame, neighborFrame)
        let firstPillFrame = pill.frame
        self.attachScreenshot(named: "user-reaction-first")
        assertUnchanged(pill.frame, firstPillFrame)

        pill.tap()
        let selected = app.buttons["chat-reaction-😂"]
        XCTAssertTrue(selected.waitForExistence(timeout: 3))
        XCTAssertTrue(selected.isSelected)
        selected.tap()
        XCTAssertTrue(pill.waitForNonExistence(timeout: 5))
        assertUnchanged(message.frame, messageFrame)
        assertUnchanged(neighbor.frame, neighborFrame)

        message.press(forDuration: 0.8)
        XCTAssertTrue(choice.waitForExistence(timeout: 3))
        choice.tap()
        XCTAssertTrue(pill.waitForExistence(timeout: 5))
        XCTAssertTrue(pill.isHittable)
        assertUnchanged(pill.frame, firstPillFrame)
        assertUnchanged(message.frame, messageFrame)
        assertUnchanged(neighbor.frame, neighborFrame)
        self.attachScreenshot(named: "user-reaction-reinserted")
    }

    func testFirstAndLastReactionUpdateOnlyTheSelectedReplyPill() throws {
        self.launchApp(for: Self.chatScreenshotTarget, additionalArguments: ["--openclaw-reaction-tool-fixture"])
        let app = try XCTUnwrap(self.app)
        let promptPill = app.buttons["chat-message-reactions-reaction-prompt"]
        let replyPill = app.buttons["chat-message-reactions-reply"]
        XCTAssertTrue(promptPill.waitForExistence(timeout: 8))
        let originalPromptLabel = promptPill.label
        XCTAssertTrue(originalPromptLabel.contains("👍"))
        XCTAssertFalse(replyPill.exists)

        let reply = app.staticTexts["Hi! I’m here."]
        XCTAssertTrue(reply.waitForExistence(timeout: 5))
        reply.press(forDuration: 0.8)
        let choice = app.buttons["chat-reaction-choice-😂"]
        XCTAssertTrue(choice.waitForExistence(timeout: 3))
        choice.tap()
        XCTAssertTrue(replyPill.waitForExistence(timeout: 5))
        XCTAssertTrue(replyPill.label.contains("😂"))
        XCTAssertEqual(promptPill.label, originalPromptLabel)

        reply.press(forDuration: 0.8)
        XCTAssertTrue(choice.waitForExistence(timeout: 3))
        XCTAssertTrue(choice.isSelected)
        choice.tap()
        XCTAssertTrue(replyPill.waitForNonExistence(timeout: 5))
        XCTAssertEqual(promptPill.label, originalPromptLabel)
    }

    func testAssistantReplyHoldOffersActionsInMenu() throws {
        XCUIDevice.shared.orientation = .portrait
        try XCTSkipIf(UIDevice.current.userInterfaceIdiom != .phone, "Phone message interaction proof only")
        self.launchApp(for: ScreenshotTarget(
            initialTab: "chat",
            initialDestination: "chat",
            name: "assistant-message-actions"))
        let app = try XCTUnwrap(self.app)

        let assistant = app.staticTexts[
            "Ready when you are. I can check a project, coordinate an agent, or prepare the next step.",
        ]
        XCTAssertTrue(assistant.waitForExistence(timeout: 8))
        // An unreacted reply has no footer or action bar at rest.
        for action in ["Copy Message", "Reply", "Listen", "chat-reaction-choice-👍"] {
            XCTAssertFalse(app.buttons[action].exists, action)
        }

        // Holding the reply opens its menu instead of selecting a word.
        assistant.press(forDuration: 0.8)
        XCTAssertTrue(app.buttons["Copy Message"].waitForExistence(timeout: 3))
        for action in ["chat-reaction-choice-👍", "Select Text", "Reply", "Listen"] {
            XCTAssertTrue(app.buttons[action].exists, action)
        }
        self.attachScreenshot(named: "assistant-message-menu")
        app.buttons["chat-reaction-more"].tap()
        let picker = app.descendants(matching: .any)["chat-reaction-picker"].firstMatch
        XCTAssertTrue(picker.waitForExistence(timeout: 3))
        XCTAssertFalse(app.textFields["chat-reaction-emoji-input"].exists)
        let grid = app.buttons["chat-reaction-grid"]
        if grid.exists { grid.tap() }
        app.buttons["chat-reaction-choice-🔥"].tap()
        XCTAssertTrue(picker.waitForNonExistence(timeout: 3))
        XCTAssertTrue(app.buttons.matching(NSPredicate(
            format: "identifier BEGINSWITH %@ AND label CONTAINS %@", "chat-message-reactions-", "🔥"))
            .firstMatch.waitForExistence(timeout: 5))
    }

    func testShortMessageTextSelectionStartsAtMediumAndExpands() throws {
        XCUIDevice.shared.orientation = .portrait
        try XCTSkipIf(UIDevice.current.userInterfaceIdiom != .phone, "Phone sheet detents only")
        self.launchApp(for: Self.chatScreenshotTarget)
        let app = try XCTUnwrap(self.app)
        let text = "Ready when you are. I can check a project, coordinate an agent, or prepare the next step."
        let reply = app.staticTexts[text]
        XCTAssertTrue(reply.waitForExistence(timeout: 8))
        reply.press(forDuration: 0.8)
        app.buttons["Select Text"].tap()

        let title = app.navigationBars["Select Text"]
        XCTAssertTrue(title.waitForExistence(timeout: 5))
        let body = app.textViews["chat-selectable-text"]
        XCTAssertEqual(body.value as? String, text)
        self.attachScreenshot(named: "select-text-initial")
        XCTAssertGreaterThan(title.frame.minY, app.frame.height / 3)

        title.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5))
            .press(forDuration: 0.1, thenDragTo: app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.1)))
        XCTAssertLessThan(title.frame.minY, app.frame.height / 4)
        XCTAssertEqual(body.value as? String, text)
        self.attachScreenshot(named: "select-text-expanded")
    }

    func testLongMessageTextSelectionOpensExpanded() throws {
        XCUIDevice.shared.orientation = .portrait
        try XCTSkipIf(UIDevice.current.userInterfaceIdiom != .phone, "Phone sheet detents only")
        self.launchApp(for: Self.chatScreenshotTarget, additionalArguments: ["--openclaw-numbered-prompt-fixture"])
        let app = try XCTUnwrap(self.app)
        let item = app.staticTexts.matching(NSPredicate(format: "label BEGINSWITH %@", "Review item 3 ")).firstMatch
        XCTAssertTrue(item.waitForExistence(timeout: 8))
        item.press(forDuration: 0.8)
        app.buttons["Select Text"].tap()

        let title = app.navigationBars["Select Text"]
        XCTAssertTrue(title.waitForExistence(timeout: 5))
        XCTAssertLessThan(title.frame.minY, app.frame.height / 4)
        let text = try XCTUnwrap(app.textViews["chat-selectable-text"].value as? String)
        XCTAssertTrue(text.hasSuffix("End of review."))
    }

    func testSelectedTextStagesOnlyTheExcerptInCurrentAndNewChat() throws {
        try XCTSkipIf(UIDevice.current.userInterfaceIdiom != .phone, "Phone edit menu proof only")
        for command in ["Add to Chat", "Ask in New Chat"] {
            self.launchApp(for: Self.chatScreenshotTarget)
            let app = try XCTUnwrap(self.app)
            let reply = app.staticTexts[
                "Ready when you are. I can check a project, coordinate an agent, or prepare the next step.",
            ]
            let cancel = app.buttons["chat-reply-pill-cancel"]
            XCTAssertTrue(reply.waitForExistence(timeout: 8))
            reply.press(forDuration: 0.8)
            let select = app.buttons["Select Text"]
            XCTAssertTrue(select.waitForExistence(timeout: 3))
            select.tap()
            let text = app.textViews["chat-selectable-text"]
            XCTAssertTrue(text.waitForExistence(timeout: 3))
            text.coordinate(withNormalizedOffset: .zero).withOffset(CGVector(dx: 42, dy: 26)).doubleTap()
            XCTAssertTrue(app.menuItems["Copy"].waitForExistence(timeout: 3))
            if command == "Add to Chat" { self.attachScreenshot(named: "selection-menu") }
            let action = app.menuItems[command]
            if !action.exists, app.buttons["Next Page"].isHittable { app.buttons["Next Page"].tap() }
            guard action.waitForExistence(timeout: 3) else { return XCTFail("Missing \(command)") }
            action.tap()
            XCTAssertTrue(cancel.waitForExistence(timeout: 5))
            XCTAssertTrue(app.staticTexts["Ready"].exists)
            XCTAssertTrue(app.keyboards.firstMatch.waitForExistence(timeout: 5))
            XCTAssertEqual(app.buttons["chat-agent-identity"].exists, command == "Add to Chat")
            self.attachScreenshot(named: command == "Add to Chat" ? "selection-current" : "selection-new")
            cancel.tap()
            XCTAssertTrue(cancel.waitForNonExistence(timeout: 3))
        }
    }

    func testCodeBlockCopyButtonCopiesRawCode() throws {
        try XCTSkipIf(UIDevice.current.userInterfaceIdiom != .phone, "Phone code block copy proof only")
        self.launchApp(for: ScreenshotTarget(
            initialTab: "chat",
            initialDestination: "chat",
            name: "code-block-copy"))
        let app = try XCTUnwrap(self.app)
        let input = self.chatMessageInput(in: app)
        XCTAssertTrue(input.waitForExistence(timeout: 8))
        input.tap()
        input.typeText("```swift\nlet copied = true\n```")
        let send = app.buttons["chat-send-message"]
        XCTAssertTrue(send.waitForExistence(timeout: 3))
        send.tap()

        // The user's block precedes any code parsed from the fixture's echoed reply.
        let copyCode = app.buttons["Copy code"].firstMatch
        XCTAssertTrue(copyCode.waitForExistence(timeout: 8))
        app.scrollViews.firstMatch.swipeDown()
        self.attachScreenshot(named: "code-block-copy")
        // iOS prompts before another process reads pasteboard contents, so the runner can only
        // observe that the tap wrote a string; ChatPasteboardTests covers the exact bytes in-process.
        UIPasteboard.general.items = []
        XCTAssertFalse(UIPasteboard.general.hasStrings)
        copyCode.tap()
        XCTAssertTrue(UIPasteboard.general.hasStrings)
        self.attachScreenshot(named: "code-block-copied")
    }

    func testEmptyChatStarterPromptSendsMessage() throws {
        self.launchApp(
            for: ScreenshotTarget(
                initialTab: "chat",
                initialDestination: "chat",
                name: "chat-empty-starters"),
            additionalArguments: ["--openclaw-empty-chat-fixture"])

        let starter = try XCTUnwrap(self.app?.buttons["chat-starter-summarize-status"])
        XCTAssertTrue(starter.waitForExistence(timeout: 8))
        XCTAssertTrue(self.app?.staticTexts["What would you like to work on?"].exists == true)
        self.attachScreenshot(named: "chat-empty-starters")

        starter.tap()
        let sentText = "Summarize the current OpenClaw status and tell me what needs attention."
        let sentRows = self.app?.staticTexts.matching(NSPredicate(format: "label == %@", sentText))
        XCTAssertTrue(sentRows?.firstMatch.waitForExistence(timeout: 5) == true)
        XCTAssertEqual(sentRows?.count, 1)
        XCTAssertTrue(
            self.app?.staticTexts.matching(NSPredicate(format: "label CONTAINS %@", "I can help with"))
                .firstMatch.waitForExistence(timeout: 5) == true)
        self.attachScreenshot(named: "chat-starter-response")
    }

    func testEmptyChatStarterPromptsLocalizeInGerman() throws {
        self.launchApp(
            for: ScreenshotTarget(
                initialTab: "chat",
                initialDestination: "chat",
                name: "chat-empty-starters-german"),
            additionalArguments: [
                "--openclaw-empty-chat-fixture",
                "-AppleLanguages",
                "(de)",
                "-AppleLocale",
                "de_DE",
            ])

        XCTAssertTrue(self.app?.staticTexts["Woran möchtest du arbeiten?"].waitForExistence(timeout: 8) == true)
        let starter = try XCTUnwrap(self.app?.buttons["OpenClaw-Status prüfen"])
        XCTAssertTrue(starter.exists)
        starter.tap()
        XCTAssertTrue(
            self.app?.staticTexts[
                "Fasse den aktuellen OpenClaw-Status zusammen und sage mir, was Aufmerksamkeit erfordert.",
            ].waitForExistence(timeout: 5) == true)
        self.attachScreenshot(named: "chat-empty-starters-german")
    }

    func testOnboardingPairCommandAndCompletionOpenChat() throws {
        try XCTSkipIf(UIDevice.current.userInterfaceIdiom != .phone, "Phone onboarding proof only")
        self.addUIInterruptionMonitor(withDescription: "Local network access") { alert in
            guard alert.buttons["Allow"].exists else { return false }
            alert.buttons["Allow"].tap()
            return true
        }

        let app = XCUIApplication()
        app.launchArguments += ["--openclaw-reset-onboarding"]
        app.launch()
        self.app = app

        XCTAssertTrue(app.buttons["Continue"].waitForExistence(timeout: 8))
        app.buttons["Continue"].tap()
        app.tap()
        XCTAssertFalse(app.staticTexts["Allow access"].exists)

        let copySetupCommand = app.buttons["Copy setup code command"]
        XCTAssertTrue(copySetupCommand.waitForExistence(timeout: 8))
        copySetupCommand.tap()
        XCTAssertEqual(copySetupCommand.value as? String, "Copied")
        self.attachScreenshot(named: "onboarding-copy-setup-code-command")

        app.buttons["Connect Manually"].tap()
        let setupCode = app.textFields["Enter setup code"]
        XCTAssertTrue(setupCode.waitForExistence(timeout: 5))
        setupCode.tap()
        setupCode.typeText("APPLE-REVIEW-DEMO")
        app.buttons["Dismiss Keyboard"].tap()
        app.buttons["Apply"].tap()

        XCTAssertTrue(app.staticTexts["You're connected"].waitForExistence(timeout: 8))
        XCTAssertTrue(app.staticTexts["Apple Review Demo Gateway"].exists)
        XCTAssertTrue(app.staticTexts["Local demo mode"].exists)
        self.attachScreenshot(named: "onboarding-connected-go-to-chat")

        app.buttons["Go to Chat"].tap()
        XCTAssertTrue(self.agentIdentity(in: app).waitForExistence(timeout: 5))
        XCTAssertTrue(app.buttons["RootTabs.Sidebar.Show"].exists)
    }

    func testChatAndSessionsNavigateThroughSidebar() throws {
        try XCTSkipIf(UIDevice.current.userInterfaceIdiom != .phone, "Phone sidebar proof only")
        self.launchApp(for: ScreenshotTarget(
            initialTab: "control",
            initialDestination: "sessions",
            name: "sessions-chat-return"))
        let app = try XCTUnwrap(self.app)
        let sessions = app.descendants(matching: .any)["Sessions.StatusScope"]
        XCTAssertTrue(sessions.waitForExistence(timeout: 8))
        self.attachScreenshot(named: "sessions-before-chat")

        try self.selectSidebarDestination("RootTabs.Sidebar.Destination.chat")
        XCTAssertTrue(app.otherElements["chat-composer-surface"].waitForExistence(timeout: 8))
        self.attachScreenshot(named: "chat-return-to-sessions")

        try self.selectSidebarDestination("RootTabs.Sidebar.Destination.sessions")
        XCTAssertTrue(sessions.waitForExistence(timeout: 8))
        let session = app.buttons.matching(NSPredicate(
            format: "identifier BEGINSWITH %@", "SessionDashboard.Session.")).firstMatch
        XCTAssertTrue(session.waitForExistence(timeout: 8))
        session.tap()
        XCTAssertTrue(app.otherElements["chat-composer-surface"].waitForExistence(timeout: 8))

        try self.selectSidebarDestination("RootTabs.Sidebar.Destination.sessions")
        XCTAssertTrue(sessions.waitForExistence(timeout: 8))
        self.attachScreenshot(named: "sessions-after-chat")
    }

    /// Real app onboarding, history decoder, artifact RPC, HTTP loader, and system share sheet.
    /// Only the loopback Gateway is synthetic; no production UI state is injected.
    func testManagedDocumentDownloadAndSystemShare() async throws {
        try XCTSkipUnless(
            ProcessInfo.processInfo.environment["OPENCLAW_IOS_ATTACHMENT_FIXTURE_URL"] != nil,
            "Run through scripts/test-ios-chat-attachments.sh with the owned loopback fixture")
        let fixtureURL = try XCTUnwrap(ProcessInfo.processInfo.environment["OPENCLAW_IOS_ATTACHMENT_FIXTURE_URL"])
        let fixtureBaseURL = try XCTUnwrap(URL(string: fixtureURL))
        let app = try await self.launchPairedLiveGatewayApp(
            initialTab: "chat",
            initialDestination: "chat",
            readinessURL: fixtureBaseURL.appendingPathComponent("attachment-ready"))
        // A fixture/history failure must never produce the expected baseline regression marker.
        guard app.staticTexts["Your report is ready."].waitForExistence(timeout: 15) else {
            XCTFail("Managed document fixture history did not load")
            return
        }
        let download = app.buttons["chat-file-download"]
        let available = download.waitForExistence(timeout: 5)
        let stage = ProcessInfo.processInfo.environment["OPENCLAW_IOS_ATTACHMENT_BASELINE"] == "1"
            ? "before" : "after"
        self.attachScreenshot(named: "document-\(stage)")
        XCTAssertTrue(available, "MANAGED_DOCUMENT_DOWNLOAD_MISSING")
        XCTAssertTrue(download.isEnabled)
        XCTAssertTrue(download.label.contains("CSV · 18 bytes"), download.label)
        download.tap()
        let share = app.buttons["Share"].firstMatch
        XCTAssertTrue(share.waitForExistence(timeout: 10), "The system preview must offer sharing")
        self.attachScreenshot(named: "document-system-preview")
        share.tap()
        let saveToFiles = app.descendants(matching: .any)["Save to Files"].firstMatch
        XCTAssertTrue(saveToFiles.waitForExistence(timeout: 10), "Downloaded file must reach the system exporter")
        self.attachScreenshot(named: "document-system-share")

        let statusURL = fixtureBaseURL
        let (statusData, _) = try await URLSession.shared.data(from: statusURL)
        let status = try XCTUnwrap(JSONSerialization.jsonObject(with: statusData) as? [String: Any])
        XCTAssertEqual(status["documentDownloads"] as? Int, 1)
        let requests = try XCTUnwrap(status["requests"] as? [[String: Any]])
        let artifacts = requests.filter { $0["method"] as? String == "artifacts.download" }
        XCTAssertEqual(artifacts.count, 1)
        XCTAssertEqual(
            artifacts.first?["artifactId"] as? String,
            "artifact_managed_media_11111111-1111-4111-8111-111111111111")
        XCTAssertTrue(["main", "agent:main:main"].contains(artifacts.first?["sessionKey"] as? String ?? ""))

        // Relaunch exercises persisted history plus fresh scoped retrieval, not a retained ticket.
        let reloaded = self.relaunchConnectedLiveGatewayApp(initialTab: "chat", initialDestination: "chat")
        let reloadedDownload = reloaded.buttons["chat-file-download"]
        XCTAssertTrue(reloadedDownload.waitForExistence(timeout: 15))
        let retryURL = fixtureBaseURL.appendingPathComponent("attachment-fail-once")
        _ = try await URLSession.shared.data(from: retryURL)
        reloadedDownload.tap()
        let retry = reloaded.buttons.matching(NSPredicate(format: "label CONTAINS %@", "Couldn’t download · Try again"))
            .firstMatch
        XCTAssertTrue(retry.waitForExistence(timeout: 10))
        XCTAssertFalse(reloaded.alerts.firstMatch.exists)
        reloadedDownload.tap()
        XCTAssertTrue(reloaded.buttons["Share"].firstMatch.waitForExistence(timeout: 10))
        let done = reloaded.buttons["Done"].firstMatch
        XCTAssertTrue(done.waitForExistence(timeout: 5))
        done.tap()
        let deniedURL = try XCTUnwrap(URL(string: fixtureURL + "/attachment-denied"))
        _ = try await URLSession.shared.data(from: deniedURL)
        reloadedDownload.tap()
        let unavailable = reloaded.buttons.matching(NSPredicate(format: "label CONTAINS %@", "Unavailable")).firstMatch
        XCTAssertTrue(unavailable.waitForExistence(timeout: 10))
        XCTAssertFalse(unavailable.isEnabled)
        XCTAssertFalse(reloaded.alerts.firstMatch.exists)
        self.attachScreenshot(named: "document-expired")
        let (reloadedStatusData, _) = try await URLSession.shared.data(from: statusURL)
        let reloadedStatus = try XCTUnwrap(JSONSerialization.jsonObject(with: reloadedStatusData) as? [String: Any])
        let reloadedRequests = try XCTUnwrap(reloadedStatus["requests"] as? [[String: Any]])
        let refreshedArtifacts = reloadedRequests.filter { $0["method"] as? String == "artifacts.download" }
        XCTAssertEqual(refreshedArtifacts.count, 4, "Each user-initiated download obtains fresh artifact access")
        XCTAssertEqual(refreshedArtifacts.last?["artifactId"] as? String, artifacts.first?["artifactId"] as? String)
        XCTAssertEqual(refreshedArtifacts.last?["sessionKey"] as? String, artifacts.first?["sessionKey"] as? String)
    }

    func testLiveGatewayPairAndSharePhoto() throws {
        let app = try self.launchPairedLiveGatewayApp(initialTab: "chat", initialDestination: "chat")
        try self.sharePhotoFromPhotos(returningTo: app)
    }

    func testExistingGatewaySharesPhoto() throws {
        try XCTSkipUnless(ProcessInfo.processInfo.environment["OPENCLAW_IOS_LIVE_GATEWAY"] == "1")
        // Do not reset onboarding or credentials: this also drives an installed upgrade.
        let app = self.relaunchConnectedLiveGatewayApp(initialTab: "chat", initialDestination: "chat")
        try self.sharePhotoFromPhotos(returningTo: app)
    }

    private func sharePhotoFromPhotos(returningTo app: XCUIApplication) throws {
        self.attachScreenshot(named: "share-app-paired")
        let photos = try self.openOpenClawPhotoShareSheet()
        let draft = photos.textViews["share-compose.draft"]
        XCTAssertTrue(draft.waitForExistence(timeout: 15), "Share compose card missing")
        XCTAssertTrue(photos.staticTexts["Preparing share…"].waitForNonExistence(timeout: 30))
        let marker = ProcessInfo.processInfo.environment["OPENCLAW_IOS_SHARE_MARKER"] ?? "OPENCLAW_E2E_SHARE"
        draft.tap()
        draft.typeText("Describe this image. \(marker)")
        let send = photos.buttons["share-compose.send"]
        self.waitForEnabled(send)
        let compose = XCTAttachment(screenshot: photos.screenshot())
        compose.name = "share-photo-ready"
        compose.lifetime = .keepAlways
        self.add(compose)
        send.tap()
        XCTAssertTrue(draft.waitForNonExistence(timeout: 30), "Successful share must dismiss the compose card")
        app.activate()
        let delivered = app.staticTexts.matching(NSPredicate(format: "label CONTAINS %@", marker)).firstMatch
        XCTAssertTrue(delivered.waitForExistence(timeout: 30), "Shared message did not reach the app's chat")
        self.attachScreenshot(named: "share-photo-delivered")
        print("IOS_SHARE_CHECKPOINT delivered-without-companion-approval")
    }

    func testLiveGatewayWorkshopDocumentationOpensOutsideTheApp() throws {
        // Run with an isolated Gateway and Safari as the default browser.
        _ = try self.launchPairedLiveGatewayApp(initialTab: "chat", initialDestination: "chat")
        let app = self.relaunchConnectedLiveGatewayApp(initialTab: "chat", initialDestination: "skillWorkshop")
        let learnMore = app.webViews.links["Learn more"].firstMatch
        XCTAssertTrue(learnMore.waitForExistence(timeout: 10), app.debugDescription)

        let browser = XCUIApplication(bundleIdentifier: "com.apple.mobilesafari")
        defer {
            browser.terminate()
            app.activate()
        }
        learnMore.tap()
        XCTAssertTrue(
            browser.wait(for: .runningForeground, timeout: 10),
            "The documentation link must leave the authenticated Settings WebView")
        let background = XCTNSPredicateExpectation(
            predicate: NSPredicate(format: "state != %d", XCUIApplication.State.runningForeground.rawValue),
            object: app)
        XCTAssertEqual(XCTWaiter.wait(for: [background], timeout: 5), .completed)
        app.activate()
        XCTAssertTrue(learnMore.waitForExistence(timeout: 5), "Returning preserves the Workshop page")
    }

    func testLiveGatewayPairChatAndRelaunch() throws {
        try XCTSkipIf(UIDevice.current.userInterfaceIdiom != .phone, "Phone lifecycle proof only")
        let app = try self.launchPairedLiveGatewayApp(initialTab: "chat", initialDestination: "chat")
        XCTAssertEqual(app.state, .runningForeground)
        print("IOS_RELEASE_CHECKPOINT paired")
        for (stage, marker) in [("first", "OPENCLAW_E2E_FIRST"), ("second", "OPENCLAW_E2E_SECOND")] {
            try self.sendLiveGatewayMessage(
                "Reply exactly with \(marker) and no other text.",
                expecting: marker,
                stage: stage,
                in: app)
            print("IOS_RELEASE_CHECKPOINT \(stage)")
        }

        // A new request after process termination exercises the credentials persisted during pairing.
        let relaunchedApp = self.relaunchConnectedLiveGatewayApp(initialTab: "chat", initialDestination: "chat")
        print("IOS_RELEASE_CHECKPOINT relaunched")
        try self.sendLiveGatewayMessage(
            "Reply exactly with OPENCLAW_E2E_RELAUNCH and no other text.",
            expecting: "OPENCLAW_E2E_RELAUNCH",
            stage: "relaunch",
            in: relaunchedApp)
        print("IOS_RELEASE_CHECKPOINT relaunch")
        try self.selectSidebarDestination("RootTabs.Sidebar.Destination.sessions")
        XCTAssertTrue(relaunchedApp.descendants(matching: .any)["Sessions.StatusScope"]
            .waitForExistence(timeout: 8))
        XCTAssertTrue(relaunchedApp.buttons["RootTabs.Sidebar.Show"].exists)
        self.attachScreenshot(named: "live-gateway-overview")
        XCTAssertEqual(relaunchedApp.state, .runningForeground)
        // Keep the release runner's historical checkpoint and artifact identity.
        print("IOS_RELEASE_CHECKPOINT overview")
    }

    func testManualAuthRetryUsesEditedToken() throws {
        try XCTSkipUnless(
            ProcessInfo.processInfo.environment["OPENCLAW_IOS_RETRY_E2E"] == "1",
            "Set OPENCLAW_IOS_RETRY_E2E=1 with a local token-auth Gateway on port 18920")
        let token = try XCTUnwrap(ProcessInfo.processInfo.environment["OPENCLAW_IOS_RETRY_TOKEN"])

        let app = XCUIApplication()
        addUIInterruptionMonitor(withDescription: "Local network access") { alert in
            guard alert.buttons["Allow"].exists else { return false }
            alert.buttons["Allow"].tap()
            return true
        }
        app.launchArguments += ["--openclaw-reset-onboarding"]
        app.launch()
        self.app = app

        XCTAssertTrue(app.buttons["Continue"].waitForExistence(timeout: 8))
        app.buttons["Continue"].tap()
        app.tap()
        XCTAssertTrue(app.buttons["Connect Manually"].waitForExistence(timeout: 8))
        app.buttons["Connect Manually"].tap()
        app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", "Home Network")).firstMatch.tap()
        app.buttons["Continue"].tap()

        let host = app.textFields["Host"]
        XCTAssertTrue(host.waitForExistence(timeout: 5))
        host.tap()
        self.clearTextField(host)
        host.typeText("localhost")

        let port = app.textFields["Port"]
        XCTAssertTrue(port.waitForExistence(timeout: 5))
        port.tap()
        self.clearTextField(port)
        port.typeText("18920")
        let unencrypted = app.buttons["Unencrypted"]
        XCTAssertTrue(unencrypted.waitForExistence(timeout: 5))
        unencrypted.tap()
        app.buttons["Connect"].tap()

        let tokenField = app.secureTextFields["Gateway Auth Token"]
        XCTAssertTrue(tokenField.waitForExistence(timeout: 20))
        tokenField.tap()
        tokenField.typeText(token)
        app.buttons["Dismiss Keyboard"].tap()
        app.buttons["Retry Connection"].tap()

        XCTAssertTrue(app.staticTexts["You're connected"].waitForExistence(timeout: 30))
        self.attachScreenshot(named: "manual-auth-retry-connected")
    }
}
