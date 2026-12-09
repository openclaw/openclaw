import UIKit
import Vision
import XCTest

extension OpenClawSnapshotUITests {
    func verifyApprovalNotificationsNavigation() async throws {
        try XCTSkipUnless(
            ProcessInfo.processInfo.environment["OPENCLAW_IOS_APPROVAL_FIXTURE_URL"] != nil,
            "Requires a task-owned synthetic Gateway approval fixture")
        let fixtureURL = try XCTUnwrap(
            ProcessInfo.processInfo.environment["OPENCLAW_IOS_APPROVAL_FIXTURE_URL"]
                .flatMap(URL.init(string:)),
            "Provide a task-owned synthetic Gateway approval fixture")
        let app = try self.launchPairedLiveGatewayApp(initialTab: "chat", initialDestination: "chat")
        let (_, response) = try await URLSession.shared.data(from: fixtureURL.appendingPathComponent("approval"))
        XCTAssertEqual((response as? HTTPURLResponse)?.statusCode, 200)
        if app.buttons["Not Now"].waitForExistence(timeout: 8) {
            app.buttons["Not Now"].tap()
        }
        XCTAssertFalse(
            app.descendants(matching: .any).matching(identifier: "chat-session-approval").firstMatch.exists,
            "A request without session provenance belongs in Settings")

        try self.selectSidebarDestination("Settings")
        let approvals = app.buttons.containing(.staticText, identifier: "Approvals").firstMatch
        XCTAssertTrue(approvals.waitForExistence(timeout: 8))
        approvals.tap()

        let origin = "settings"
        let review = app.buttons["Review exec approval"].firstMatch
        XCTAssertTrue(review.waitForExistence(timeout: 5))
        review.tap()
        XCTAssertTrue(app.staticTexts["Reviewing"].waitForExistence(timeout: 5))
        let notifications = app.buttons["Open Notifications"]
        XCTAssertTrue(notifications.waitForExistence(timeout: 8))
        self.attachScreenshot(named: "\(origin)-approvals-before-notifications")
        notifications.tap()
        let reachedNotifications = app.navigationBars["Notifications"].waitForExistence(timeout: 8)
        self.attachScreenshot(named: "\(origin)-approvals-notifications-result")
        let hierarchy = XCTAttachment(string: app.debugDescription)
        hierarchy.name = "\(origin)-approvals-notifications-hierarchy"
        hierarchy.lifetime = .keepAlways
        add(hierarchy)
        XCTAssertTrue(
            reachedNotifications,
            "Open Notifications must open Dashboard notification settings from \(origin) Approvals")
        let dashboard = app.webViews.firstMatch
        XCTAssertTrue(
            dashboard.waitForExistence(timeout: 8),
            "Notification settings must render in the embedded Dashboard")
        XCTAssertTrue(dashboard.staticTexts["Notifications"].waitForExistence(timeout: 8))
        XCTAssertFalse(app.descendants(matching: .any).matching(identifier: "chat-session-approval").firstMatch.exists)
        let close = app.buttons["DashboardPage.Close"]
        XCTAssertTrue(close.exists)
        close.tap()
        XCTAssertTrue(notifications.waitForExistence(timeout: 5), "Done must return to Approvals")
        self.attachScreenshot(named: "\(origin)-approvals-after-back")
    }

    func agentIdentity(in app: XCUIApplication) -> XCUIElement {
        app.descendants(matching: .any).matching(identifier: "chat-agent-identity").firstMatch
    }

    func readinessMarker(in app: XCUIApplication, destination: String? = nil) -> XCUIElement {
        let markers = app.otherElements.matching(identifier: Self.appReadinessAccessibilityIdentifier)
        guard let destination else { return markers.element }
        // Match the value in the app's accessibility snapshot, not in a second runner-side lookup.
        return markers.matching(NSPredicate(format: "value == %@", "ready:\(destination)")).element
    }

    func destinationAnchor(in app: XCUIApplication, destination: String) -> XCUIElement {
        switch destination {
        case "overview": app.staticTexts["Agent session"]
        case "chat": app.otherElements["chat-composer-surface"]
        case "settings": app.descendants(matching: .any)["SettingsHub.Native"]
        case "gateway": app.navigationBars["Gateway"]
        default: self.readinessMarker(in: app)
        }
    }

    func launchApp(
        for target: ScreenshotTarget,
        appearance: String? = "dark",
        screenshotMode: Bool = true,
        initialSidebarVisible: Bool = false,
        additionalArguments: [String] = [])
    {
        self.terminateCurrentApp()

        let app = self.configuredApp(
            for: target,
            appearance: appearance,
            screenshotMode: screenshotMode,
            initialSidebarVisible: initialSidebarVisible,
            additionalArguments: additionalArguments)
        app.launch()
        self.app = app
        XCTAssertTrue(app.wait(for: .runningForeground, timeout: 8))
        if screenshotMode {
            self.dismissScreenshotNotificationPrompt()
        }
        let readiness = self.readinessMarker(in: app, destination: screenshotMode ? target.initialDestination : nil)
        XCTAssertTrue(
            readiness.waitForExistence(timeout: 8),
            "OpenClaw root did not become ready for \(target.name)")
    }

    func configuredApp(
        for target: ScreenshotTarget,
        appearance: String?,
        screenshotMode: Bool,
        initialSidebarVisible: Bool = false,
        additionalArguments: [String]) -> XCUIApplication
    {
        let app = XCUIApplication()
        setupSnapshot(app)
        app.launchArguments += [
            "--openclaw-initial-tab",
            target.initialTab,
            "--openclaw-initial-destination",
            target.initialDestination,
            "--openclaw-sidebar-visibility",
            initialSidebarVisible ? "visible" : "hidden",
            "--openclaw-ui-test-readiness",
        ]
        if screenshotMode {
            app.launchArguments.append("--openclaw-screenshot-mode")
        }
        app.launchArguments += additionalArguments
        if let appearance {
            app.launchArguments += ["--openclaw-appearance", appearance]
        }
        return app
    }

    func captureReleaseScreenshot(
        _ target: ScreenshotTarget,
        beforeCapture: ((XCUIApplication) -> Void)? = nil)
    {
        self.launchApp(for: target)
        self.waitForReleaseScreenshotTarget(target)
        guard let app = self.app else {
            XCTFail("OpenClaw is not running for screenshot target \(target.name)")
            return
        }
        beforeCapture?(app)
        snapshot(target.name, timeWaitingForIdle: 5)
        self.attachScreenshot(named: target.name)
    }

    func waitForReleaseScreenshotTarget(_ target: ScreenshotTarget) {
        guard let app = self.app else {
            XCTFail("OpenClaw is not running for screenshot target \(target.name)")
            return
        }
        let anchor = self.destinationAnchor(in: app, destination: target.initialDestination)
        XCTAssertTrue(
            anchor.waitForExistence(timeout: 8),
            "Screenshot target \(target.name) did not render its readiness anchor")
    }

    func terminateCurrentApp(
        file: StaticString = #filePath,
        line: UInt = #line)
    {
        guard let app = self.app else { return }
        app.terminate()
        XCTAssertTrue(
            app.wait(for: .notRunning, timeout: 5),
            "OpenClaw did not terminate before the next launch",
            file: file,
            line: line)
        self.app = nil
    }

    func waitForValue(
        _ value: String,
        of element: XCUIElement,
        timeout: TimeInterval = 3)
    {
        XCTAssertTrue(self.element(element, hasValue: value, timeout: timeout))
    }

    func assertMinimumTouchTarget(
        _ element: XCUIElement,
        file: StaticString = #filePath,
        line: UInt = #line)
    {
        let minimum: CGFloat = 44
        // XCUI converts screen coordinates through floating-point transforms.
        // Permit rounding noise without accepting a genuinely undersized target.
        let tolerance = minimum.ulp * 16
        XCTAssertGreaterThanOrEqual(element.frame.width + tolerance, minimum, file: file, line: line)
        XCTAssertGreaterThanOrEqual(element.frame.height + tolerance, minimum, file: file, line: line)
    }

    /// `allowing` is how far a target may reach over its neighbor's empty padding.
    func assertNoHorizontalOverlap(
        _ elements: [XCUIElement],
        allowing allowedOverlap: CGFloat = 0,
        file: StaticString = #filePath,
        line: UInt = #line)
    {
        let ordered = elements.sorted { $0.frame.minX < $1.frame.minX }
        for (left, right) in zip(ordered, ordered.dropFirst()) {
            XCTAssertLessThanOrEqual(
                left.frame.maxX,
                right.frame.minX + allowedOverlap + 0.5,
                "\(left.identifier) overlaps \(right.identifier)",
                file: file,
                line: line)
        }
    }

    func element(_ element: XCUIElement, hasValue value: String, timeout: TimeInterval) -> Bool {
        let expectation = XCTNSPredicateExpectation(
            predicate: NSPredicate(format: "value == %@", value),
            object: element)
        return XCTWaiter.wait(for: [expectation], timeout: timeout) == .completed
    }

    func waitForEnabled(_ element: XCUIElement, timeout: TimeInterval = 5) {
        XCTAssertTrue(element.wait(for: \.isEnabled, toEqual: true, timeout: timeout))
    }

    func waitForHittable(_ isHittable: Bool, of element: XCUIElement) {
        let expectation = XCTNSPredicateExpectation(
            predicate: NSPredicate(format: "hittable == %@", NSNumber(value: isHittable)),
            object: element)
        XCTAssertEqual(XCTWaiter.wait(for: [expectation], timeout: 5), .completed)
    }

    func tapSidebarReveal(
        in app: XCUIApplication,
        file: StaticString = #filePath,
        line: UInt = #line)
    {
        let reveal = app.buttons["RootTabs.Sidebar.Show"]
        XCTAssertTrue(reveal.waitForExistence(timeout: 5), file: file, line: line)
        if reveal.isHittable {
            reveal.tap()
            return
        }

        // iOS 18 can mirror the nested SwiftUI button's accessibility frame
        // while the visible control remains at the navigation bar's leading edge.
        let navigationBar = app.navigationBars.firstMatch
        XCTAssertTrue(navigationBar.waitForExistence(timeout: 5), file: file, line: line)
        let appFrame = app.frame
        let navigationFrame = navigationBar.frame
        let coordinate = app.coordinate(withNormalizedOffset: CGVector(
            dx: (navigationFrame.minX + 38) / appFrame.width,
            dy: (navigationFrame.minY + 22) / appFrame.height))
        coordinate.tap()
    }

    func openSidebarWithSlowEdgeDrag(
        file: StaticString = #filePath,
        line: UInt = #line) throws
    {
        let app = try XCTUnwrap(self.app, file: file, line: line)
        let start = app.coordinate(withNormalizedOffset: CGVector(dx: 0.01, dy: 0.5))
        let end = app.coordinate(withNormalizedOffset: CGVector(dx: 0.78, dy: 0.5))
        start.press(
            forDuration: 0.1,
            thenDragTo: end,
            withVelocity: .slow,
            thenHoldForDuration: 0.1)

        self.waitForHittable(true, of: app.buttons["RootTabs.Sidebar.Hide"])
    }

    func closeSidebarWithSlowDrag(
        file: StaticString = #filePath,
        line: UInt = #line) throws
    {
        let app = try XCTUnwrap(self.app, file: file, line: line)
        // Start inside the exposed sidebar, not on the translated detail card.
        let start = app.coordinate(withNormalizedOffset: CGVector(dx: 0.72, dy: 0.5))
        let end = app.coordinate(withNormalizedOffset: CGVector(dx: 0.05, dy: 0.5))
        start.press(
            forDuration: 0.1,
            thenDragTo: end,
            withVelocity: .slow,
            thenHoldForDuration: 0.1)

        self.waitForHittable(true, of: app.buttons["RootTabs.Sidebar.Show"])
    }

    func selectSidebarDestination(
        _ name: String,
        file: StaticString = #filePath,
        line: UInt = #line) throws
    {
        let app = try XCTUnwrap(self.app, file: file, line: line)
        let hideSidebar = app.buttons["RootTabs.Sidebar.Hide"]
        if !hideSidebar.isHittable {
            self.tapSidebarReveal(in: app, file: file, line: line)
            self.waitForHittable(true, of: hideSidebar)
        }

        let destination = app.buttons.matching(NSPredicate(
            format: "identifier == %@ OR label == %@ OR label BEGINSWITH %@",
            name, name, "\(name),")).firstMatch
        XCTAssertTrue(destination.waitForExistence(timeout: 5), file: file, line: line)
        self.waitForHittable(true, of: destination)
        destination.tap()

        if name == "Settings" {
            XCTAssertTrue(
                app.descendants(matching: .any)["SettingsHub.Native"].waitForExistence(timeout: 5),
                file: file,
                line: line)
        } else {
            self.waitForHittable(false, of: hideSidebar)
            XCTAssertTrue(app.buttons["RootTabs.Sidebar.Show"].waitForExistence(timeout: 5), file: file, line: line)
        }
    }

    func startNewChatFromSidebar(
        file: StaticString = #filePath,
        line: UInt = #line) throws
    {
        let app = try XCTUnwrap(self.app, file: file, line: line)
        let hideSidebar = app.buttons["RootTabs.Sidebar.Hide"]
        if !hideSidebar.isHittable {
            self.tapSidebarReveal(in: app, file: file, line: line)
            self.waitForHittable(true, of: hideSidebar)
        }

        let newChat = app.buttons["New Chat"]
        XCTAssertTrue(newChat.waitForExistence(timeout: 5), file: file, line: line)
        XCTAssertTrue(newChat.isEnabled, file: file, line: line)
        self.waitForHittable(true, of: newChat)
        // The tap only asks for a new chat; the app applies it asynchronously after the tap. Wait for that,
        // so the steps after this one use the new chat and not the one it replaces.
        let marker = app.otherElements["RootTabs.NewChatPending"]
        let before = marker.exists ? marker.value as? String : nil
        let tappedAt = Date()
        newChat.tap()
        let landed = NSPredicate { element, _ in
            guard let value = (element as? XCUIElementAttributes)?.value as? String else { return false }
            return value.hasPrefix("applied:") && value != before
        }
        let applied = self.expectation(for: landed, evaluatedWith: marker)
        let result = XCTWaiter().wait(for: [applied], timeout: 30)
        XCTAssertEqual(result, .completed, "New Chat não foi aplicado em 30 s", file: file, line: line)
        let seconds = Date().timeIntervalSince(tappedAt)
        let note = XCTAttachment(string: String(format: "New Chat applied after %.2f s", seconds))
        note.name = "new-chat-latency"
        note.lifetime = .keepAlways
        self.add(note)
        print(String(format: "PK209149 new-chat-latency %.2f", seconds))

        self.waitForHittable(false, of: hideSidebar)
        XCTAssertTrue(app.buttons["RootTabs.Sidebar.Show"].waitForExistence(timeout: 5), file: file, line: line)
    }

    func launchPairedLiveGatewayApp(
        initialTab: String,
        initialDestination: String) throws -> XCUIApplication
    {
        let app = try self.startPairedLiveGatewayApp(
            initialTab: initialTab,
            initialDestination: initialDestination)
        XCTAssertTrue(app.staticTexts["You're connected"].waitForExistence(timeout: 45))
        app.buttons["Go to Chat"].tap()
        return app
    }

    func launchPairedLiveGatewayApp(
        initialTab: String,
        initialDestination: String,
        readinessURL: URL) async throws -> XCUIApplication
    {
        let app = try self.startPairedLiveGatewayApp(
            initialTab: initialTab,
            initialDestination: initialDestination)
        var request = URLRequest(url: readinessURL)
        request.timeoutInterval = 45
        let (data, response) = try await URLSession.shared.data(for: request)
        XCTAssertEqual((response as? HTTPURLResponse)?.statusCode, 200)
        let readiness = try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: Any])
        XCTAssertEqual(readiness["ready"] as? Bool, true)
        XCTAssertTrue(app.staticTexts["You're connected"].exists)
        app.buttons["Go to Chat"].tap()
        return app
    }

    func startPairedLiveGatewayApp(
        initialTab: String,
        initialDestination: String,
        appearance: String? = nil) throws -> XCUIApplication
    {
        try XCTSkipUnless(
            ProcessInfo.processInfo.environment["OPENCLAW_IOS_LIVE_GATEWAY"] == "1",
            "Set OPENCLAW_IOS_LIVE_GATEWAY=1 and provide a fresh setup code")

        if let setupCode = ProcessInfo.processInfo.environment["OPENCLAW_IOS_LIVE_SETUP_CODE"] {
            UIPasteboard.general.string = setupCode
        }

        let app = XCUIApplication()
        app.launchArguments += [
            "--openclaw-reset-onboarding",
            "--openclaw-initial-tab",
            initialTab,
            "--openclaw-initial-destination",
            initialDestination,
            "-AppleLanguages", "(en)",
            "-AppleLocale", "en_US",
        ]
        if let appearance { app.launchArguments += ["--openclaw-appearance", appearance] }
        app.launch()
        self.app = app

        XCTAssertTrue(app.buttons["Continue"].waitForExistence(timeout: 8))
        app.buttons["Continue"].tap()
        // Continue deliberately requests Local Network access. Handle the expected
        // system prompt directly, before the next app interaction can interrupt it.
        // Later tests on the same simulator retain the authorization and show no prompt.
        let springboard = XCUIApplication(bundleIdentifier: "com.apple.springboard")
        let alert = springboard.alerts.firstMatch
        let localNetwork = alert.staticTexts.matching(
            NSPredicate(format: "label CONTAINS[c] %@", "local network")).firstMatch
        if localNetwork.waitForExistence(timeout: 8) {
            let allow = alert.buttons["Allow"]
            XCTAssertTrue(allow.wait(for: \.isHittable, toEqual: true, timeout: 5))
            allow.tap()
            XCTAssertTrue(alert.waitForNonExistence(timeout: 5))
        }
        XCTAssertTrue(app.buttons["Connect Manually"].waitForExistence(timeout: 8))
        app.buttons["Connect Manually"].tap()

        let setupCodeField = app.textFields["Enter setup code"]
        XCTAssertTrue(setupCodeField.waitForExistence(timeout: 5))
        setupCodeField.tap()
        setupCodeField.press(forDuration: 1)
        XCTAssertTrue(app.menuItems["Paste"].waitForExistence(timeout: 3))
        app.menuItems["Paste"].tap()
        app.buttons["Apply"].tap()
        return app
    }

    func relaunchConnectedLiveGatewayApp(
        initialTab: String,
        initialDestination: String) -> XCUIApplication
    {
        self.terminateCurrentApp()
        let app = XCUIApplication()
        app.launchArguments += [
            "--openclaw-initial-tab",
            initialTab,
            "--openclaw-initial-destination",
            initialDestination,
        ]
        app.launch()
        self.app = app
        XCTAssertTrue(app.wait(for: .runningForeground, timeout: 8))
        return app
    }

    func chatTranscript(in app: XCUIApplication) throws -> XCUIElement {
        let candidates = app.descendants(matching: .any).matching(identifier: "chat-transcript").allElementsBoundByIndex
        return try XCTUnwrap(
            candidates.count == 1 ? candidates.first : nil,
            "Expected one chat transcript")
    }

    func sendLiveGatewayMessage(
        _ text: String,
        expecting replyMarker: String,
        stage: String,
        in app: XCUIApplication) throws
    {
        let input = self.chatMessageInput(in: app)
        XCTAssertTrue(input.waitForExistence(timeout: 8))
        self.waitForEnabled(input)
        input.tap()
        input.typeText(text)

        let send = app.buttons["chat-send-message"]
        XCTAssertTrue(send.waitForExistence(timeout: 3))
        XCTAssertTrue(send.isEnabled)
        XCTAssertEqual(input.value as? String, text)
        send.tap()

        let working = app.descendants(matching: .any)["chat-working-status"]
        let failureContext = { (checkpoint: String) in
            "IOS_RELEASE_CHAT_FAILURE \(stage) \(checkpoint) draft=\(input.value as? String == text) " +
                "keyboard=\(app.keyboards.firstMatch.exists) reply=\(app.staticTexts[replyMarker].exists) " +
                "working=\(working.exists) jump=\(app.buttons["Jump to latest reply"].exists) " +
                "foreground=\(app.state == .runningForeground) input=\(input.exists) " +
                "transcript=\(app.scrollViews["chat-transcript"].exists) send=\(send.exists)"
        }
        let submittedText = app.staticTexts.matching(NSPredicate(format: "label == %@", text)).firstMatch
        XCTAssertTrue(submittedText.waitForExistence(timeout: 5), failureContext("submission"))
        XCTAssertTrue(
            app.staticTexts[replyMarker].waitForExistence(timeout: 60),
            failureContext("reply"))
        XCTAssertTrue(working.waitForNonExistence(timeout: 5))
    }

    func dismissChatKeyboardThroughTranscript(in app: XCUIApplication) throws {
        // Typing can move historical replies off-screen; tap visible text without activating an action.
        let transcript = try self.chatTranscript(in: app)
        let actionQueries = [transcript.buttons, transcript.links]
        // The header and the composer float over the transcript, and XCUI still reports text under
        // them as hittable: tap only text between them, where a tap reaches the transcript.
        let headerControls = ["RootTabs.Sidebar.Show", "chat-agent-identity"]
            .map { app.descendants(matching: .any)[$0].firstMatch }
        let headerBottom = headerControls
            .filter(\.exists)
            .map(\.frame.maxY)
            .max() ?? transcript.frame.minY
        let composer = app.descendants(matching: .any)["chat-composer-surface"].firstMatch
        let composerTop = composer.exists ? composer.frame.minY : transcript.frame.maxY
        let dismissalText = try XCTUnwrap(
            transcript.staticTexts.allElementsBoundByIndex.first { candidate in
                guard candidate.isHittable,
                      candidate.frame.minY >= headerBottom,
                      candidate.frame.maxY <= composerTop,
                      !candidate.buttons.firstMatch.exists,
                      !candidate.links.firstMatch.exists
                else {
                    return false
                }
                let label = NSPredicate(format: "label == %@", candidate.label)
                return actionQueries.allSatisfy {
                    !$0.matching(label).firstMatch.exists && !$0.containing(label).firstMatch.exists
                }
            },
            "Expected visible noninteractive transcript text")
        dismissalText.tap()
        XCTAssertTrue(app.keyboards.firstMatch.waitForNonExistence(timeout: 3))
    }

    func openChatGatewaySettings(
        file: StaticString = #filePath,
        line: UInt = #line) throws
    {
        let app = try XCTUnwrap(self.app, file: file, line: line)
        self.tapSidebarReveal(in: app, file: file, line: line)
        let gatewaySettings = app.buttons["RootTabs.Sidebar.GatewaySettings"]
        XCTAssertTrue(gatewaySettings.waitForExistence(timeout: 5), file: file, line: line)
        self.waitForHittable(true, of: gatewaySettings)
        gatewaySettings.tap()
    }

    func assertElementHasRenderedContent(
        _ element: XCUIElement,
        named name: String,
        file: StaticString = #filePath,
        line: UInt = #line)
    {
        guard element.exists, element.frame.width > 1, element.frame.height > 1 else {
            XCTFail("\(name) has no visible screenshot region", file: file, line: line)
            return
        }
        // Capture the element directly: app-frame coordinates and screenshot orientation
        // do not share a coordinate space on every simulator orientation.
        let screenshot = element.screenshot().image
        let normalized = UIGraphicsImageRenderer(size: screenshot.size).image { _ in
            screenshot.draw(in: CGRect(origin: .zero, size: screenshot.size))
        }
        guard let cropped = normalized.cgImage else {
            XCTFail("Could not capture screenshot for \(name)", file: file, line: line)
            return
        }

        let width = cropped.width
        let height = cropped.height
        var pixels = [UInt8](repeating: 0, count: width * height * 4)
        let rendered = pixels.withUnsafeMutableBytes { buffer in
            guard let context = CGContext(
                data: buffer.baseAddress,
                width: width,
                height: height,
                bitsPerComponent: 8,
                bytesPerRow: width * 4,
                space: CGColorSpaceCreateDeviceRGB(),
                bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)
            else {
                return false
            }
            context.draw(cropped, in: CGRect(x: 0, y: 0, width: width, height: height))
            return true
        }
        guard rendered else {
            XCTFail("Could not render screenshot crop for \(name)", file: file, line: line)
            return
        }

        func luminance(at offset: Int) -> Int {
            (Int(pixels[offset]) * 299 + Int(pixels[offset + 1]) * 587 + Int(pixels[offset + 2]) * 114) / 1000
        }

        var contrastingEdges = 0
        var comparedEdges = 0
        for y in 0..<height {
            for x in 1..<width {
                let offset = (y * width + x) * 4
                let previousOffset = offset - 4
                if abs(luminance(at: offset) - luminance(at: previousOffset)) >= 12 {
                    contrastingEdges += 1
                }
                comparedEdges += 1
            }
        }

        XCTAssertGreaterThan(
            Double(contrastingEdges) / Double(max(1, comparedEdges)),
            0.002,
            "\(name) must contain rendered glyph edges, not only an accessibility frame",
            file: file,
            line: line)
    }

    func assertChatCanvasIsNotSolidBlack(
        file: StaticString = #filePath,
        line: UInt = #line)
    {
        guard let app, let image = app.screenshot().image.cgImage else {
            XCTFail("App screenshot has no CGImage", file: file, line: line)
            return
        }
        let width = image.width
        let height = image.height
        var pixels = [UInt8](repeating: 0, count: width * height * 4)
        let rendered = pixels.withUnsafeMutableBytes { buffer in
            guard let context = CGContext(
                data: buffer.baseAddress,
                width: width,
                height: height,
                bitsPerComponent: 8,
                bytesPerRow: width * 4,
                space: CGColorSpaceCreateDeviceRGB(),
                bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)
            else {
                return false
            }
            context.draw(image, in: CGRect(x: 0, y: 0, width: width, height: height))
            return true
        }
        guard rendered else {
            XCTFail("Could not render the chat screenshot", file: file, line: line)
            return
        }

        // The fixture leaves this canvas region empty. A pure-black host makes
        // both system scroll-edge effects collapse into hard black clipping.
        let sampleX = (width / 8)..<(width * 7 / 8)
        let sampleY = (height * 2 / 5)..<(height * 7 / 10)
        var layeredPixels = 0
        for y in sampleY {
            for x in sampleX {
                let offset = (y * width + x) * 4
                if pixels[offset] > 3 || pixels[offset + 1] > 3 || pixels[offset + 2] > 3 {
                    layeredPixels += 1
                }
            }
        }
        let sampledPixels = max(1, sampleX.count * sampleY.count)
        XCTAssertGreaterThan(
            Double(layeredPixels) / Double(sampledPixels),
            0.95,
            "Dark Chat must retain a layered canvas behind its translucent edge chrome",
            file: file,
            line: line)
    }

    func sendFixtureChatMessage(_ text: String) throws {
        guard let app else {
            XCTFail("Fixture app is unavailable")
            return
        }
        let input = self.chatMessageInput(in: app)
        XCTAssertTrue(input.waitForExistence(timeout: 8))
        input.tap()
        input.typeText(text)

        let send = app.buttons["chat-send-message"]
        XCTAssertTrue(send.waitForExistence(timeout: 3))
        send.tap()

        XCTAssertTrue(app.staticTexts[text].waitForExistence(timeout: 5))
        XCTAssertTrue(
            app.staticTexts.matching(NSPredicate(format: "label CONTAINS %@", "I can help with"))
                .firstMatch.waitForExistence(timeout: 5))
        try self.dismissChatKeyboardThroughTranscript(in: app)
    }

    func attachScreenshot(named name: String) {
        guard let app else { return }
        let screenshot = UIDevice.current.userInterfaceIdiom == .pad
            ? XCUIScreen.main.screenshot()
            : app.screenshot()
        let attachment = XCTAttachment(screenshot: screenshot)
        attachment.name = name
        attachment.lifetime = .keepAlways
        add(attachment)
    }

    func chatMessageInput(in app: XCUIApplication) -> XCUIElement {
        app.descendants(matching: .any)["chat-message-input"]
    }

    /// A burst of synthetic key events can drop a keystroke under simulator load, so one
    /// delete-per-character `typeText` does not reliably empty a field. Re-send against
    /// whatever is actually left instead of assuming the first burst landed in full.
    func clearTextField(_ element: XCUIElement, attempts: Int = 4) {
        for _ in 0..<attempts {
            let value = element.value as? String ?? ""
            if value.isEmpty {
                return
            }
            element.typeText(String(repeating: XCUIKeyboardKey.delete.rawValue, count: value.count))
        }
    }

    /// The Model submenu in the model control's menu; system menus expose it by its title, not an identifier.
    func modelSubmenu(in app: XCUIApplication) -> XCUIElement {
        app.buttons.matching(NSPredicate(
            format: "label BEGINSWITH %@ AND identifier != %@", "Model", "chat-composer-inline-model")).firstMatch
    }

    /// The model control opens a menu; its Model submenu ends with All models…, which opens the model sheet.
    func openModelSheetFromMenu(in app: XCUIApplication) {
        let models = self.modelSubmenu(in: app)
        guard models.waitForExistence(timeout: 2) else { return }
        models.tap()
        let allModels = app.buttons["All models…"]
        XCTAssertTrue(allModels.waitForExistence(timeout: 3), app.debugDescription)
        allModels.tap()
    }

    /// The picker sheet opens at its medium detent; drag its title bar up to the large one.
    func expandModelPickerSheet(in app: XCUIApplication) {
        self.openModelSheetFromMenu(in: app)
        let bar = app.navigationBars["Model"]
        XCTAssertTrue(bar.waitForExistence(timeout: 3), app.debugDescription)
        bar.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5)).press(
            forDuration: 0.1,
            thenDragTo: app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.05)))
    }

    /// Accounts, top right in the picker, reads as Provider accounts; the composer can also offer a sign-in shortcut.
    func pickerSignInRow(in app: XCUIApplication) -> XCUIElement {
        self.openModelSheetFromMenu(in: app)
        let signIn = app.buttons.matching(NSPredicate(
            format: "identifier == %@ AND label == %@", "chat-model-sign-in", "Provider accounts")).element
        if !signIn.waitForExistence(timeout: 2) {
            self.expandModelPickerSheet(in: app)
        }
        XCTAssertTrue(signIn.waitForExistence(timeout: 3), app.debugDescription)
        return signIn
    }

    /// The phone composer shows its model control while the draft is focused.
    func inlineModelChip(in app: XCUIApplication) -> XCUIElement {
        let input = self.chatMessageInput(in: app)
        XCTAssertTrue(input.waitForExistence(timeout: 8))
        input.tap()
        return app.buttons["chat-composer-inline-model"]
    }

    /// Opens a provider in the model picker card and returns one of its model rows.
    func pickerModelRow(_ selectionID: String, provider: String, in app: XCUIApplication) -> XCUIElement {
        self.openModelSheetFromMenu(in: app)
        let providerRow = app.buttons["chat-model-picker-provider-\(provider)"]
        if !providerRow.waitForExistence(timeout: 2) {
            self.expandModelPickerSheet(in: app)
        }
        XCTAssertTrue(providerRow.waitForExistence(timeout: 3), app.debugDescription)
        providerRow.tap()
        let row = app.buttons["chat-model-picker-model-\(selectionID)"]
        XCTAssertTrue(row.waitForExistence(timeout: 3), app.debugDescription)
        return row
    }

    /// The "+" opens a system sheet: photos with the camera first, Photo Library and Files, then skills and
    /// connectors. Permissions stay with the shield.
    func verifyComposerAddSheet(in app: XCUIApplication) {
        let attachmentButton = app.buttons["chat-attachment-picker"]
        attachmentButton.tap()
        let addSheet = app.descendants(matching: .any)["chat-composer-add-sheet"]
        XCTAssertTrue(addSheet.waitForExistence(timeout: 3))
        for id in ["chat-composer-add-photo-library", "chat-composer-add-files"] {
            XCTAssertTrue(app.buttons[id].waitForExistence(timeout: 3), id)
            XCTAssertTrue(app.buttons[id].isEnabled, id)
        }
        XCTAssertTrue(app.buttons["chat-composer-add-camera"].exists)
        XCTAssertTrue(app.buttons["chat-composer-add-skills"].exists)
        XCTAssertTrue(app.buttons["chat-composer-add-connectors"].exists)
        XCTAssertFalse(app.buttons["Permissions"].exists)
        XCTAssertFalse(app.switches["chat-composer-web-search"].exists, "Web search stays with the shield")
        self.attachScreenshot(named: "chat-composer-add-sheet")

        app.buttons["chat-composer-add-skills"].tap()
        XCTAssertTrue(app.buttons["chat-composer-skill-autoreview"].waitForExistence(timeout: 3))
        XCTAssertFalse(
            app.buttons["chat-composer-skill-disabled-fixture"].exists,
            "A skill off on the host isn't offered")
        self.attachScreenshot(named: "chat-composer-skills")
        app.buttons["chat-composer-skill-switches"].tap()
        XCTAssertTrue(app.switches["chat-composer-skill-switch-autoreview"].waitForExistence(timeout: 3))
        self.closeAddSheetFromPushedPage(in: app, through: ["Skills", "Use a skill"])
        XCTAssertTrue(addSheet.waitForNonExistence(timeout: 3))

        attachmentButton.tap()
        app.buttons["chat-composer-add-connectors"].tap()
        XCTAssertTrue(app.buttons["chat-composer-connector-GitHub"].waitForExistence(timeout: 3))
        XCTAssertTrue(app.buttons["chat-composer-connector-Linear"].exists)
        self.attachScreenshot(named: "chat-composer-connectors")
        app.buttons["chat-composer-connector-GitHub"].tap()
        XCTAssertTrue(app.switches["chat-composer-connector-switch"].waitForExistence(timeout: 3))
        XCTAssertTrue(app.switches["chat-composer-tool-search_code"].exists)
        XCTAssertTrue(app.switches["chat-composer-tool-create_issue"].exists)
        self.attachScreenshot(named: "chat-composer-connector")
        self.closeAddSheetFromPushedPage(in: app, through: ["GitHub", "Connectors"])
        XCTAssertTrue(addSheet.waitForNonExistence(timeout: 3))
    }

    /// A pushed page in the + sheet has no close; Back returns to the root, whose close is at the leading edge.
    func closeAddSheetFromPushedPage(in app: XCUIApplication, through pages: [String]) {
        let close = app.buttons["chat-composer-add-close"]
        XCTAssertFalse(close.exists, "Only the + sheet's root page carries a close button")
        for page in pages {
            let back = app.navigationBars[page].buttons.element(boundBy: 0)
            XCTAssertTrue(back.waitForExistence(timeout: 3), "\(page) has a back button")
            back.tap()
        }
        XCTAssertTrue(close.waitForExistence(timeout: 3))
        XCTAssertLessThan(close.frame.midX, app.frame.midX, "The close button sits at the leading edge")
        close.tap()
    }

    func verifyComposerMenus(in app: XCUIApplication) {
        let inlinePermissions = app.buttons["chat-composer-inline-permissions"]
        let inlineModel = app.buttons["chat-composer-inline-model"]
        let contextUsage = app.buttons["chat-context-usage"]
        // The side margin stays outside the menus and the transcript's interactive content.
        let outsideMenu = app.coordinate(withNormalizedOffset: CGVector(dx: 0.01, dy: 0.4))
        inlinePermissions.tap()
        for mode in ["default", "read-only", "guarded", "workspace", "full"] {
            XCTAssertTrue(app.buttons["chat-composer-permission-\(mode)"].waitForExistence(timeout: 3))
        }
        XCTAssertTrue(app.switches["chat-composer-web-search"].exists)
        self.attachScreenshot(named: "chat-composer-permissions")
        app.buttons["chat-composer-permissions-close"].tap()
        self.chatMessageInput(in: app).tap()

        // The model control's menu holds the levels and the speed; there is no separate effort chip.
        XCTAssertFalse(app.buttons["chat-composer-inline-effort"].exists)
        inlineModel.tap()
        XCTAssertTrue(app.buttons["High"].waitForExistence(timeout: 3), app.debugDescription)
        XCTAssertTrue(app.buttons["Fast"].exists)
        XCTAssertTrue(self.modelSubmenu(in: app).exists)
        XCTAssertFalse(app.buttons["Default (inherited)"].exists, "The menu shows only levels")
        self.attachScreenshot(named: "chat-composer-effort")
        outsideMenu.tap()
        XCTAssertTrue(self.modelSubmenu(in: app).waitForNonExistence(timeout: 3))

        app.buttons["Chat actions"].tap()
        XCTAssertTrue(contextUsage.waitForExistence(timeout: 3))
        contextUsage.tap()
        XCTAssertTrue(
            app.descendants(matching: .any)["24.0k of 128.0k tokens used"]
                .waitForExistence(timeout: 3))
        let compactThread = app.buttons["Compact Thread"]
        XCTAssertTrue(compactThread.waitForExistence(timeout: 3))
        XCTAssertTrue(compactThread.isEnabled)
        outsideMenu.tap()
        if app.buttons["Export chat"].exists {
            outsideMenu.tap()
        }
        self.chatMessageInput(in: app).tap()

        self.verifyComposerAddSheet(in: app)
        self.attachScreenshot(named: "chat-composer-compact")
    }

    func dismissScreenshotNotificationPrompt() {
        let springboard = XCUIApplication(bundleIdentifier: "com.apple.springboard")
        let alert = springboard.alerts.firstMatch
        let notificationTitle = alert.staticTexts.matching(
            NSPredicate(format: "label CONTAINS %@", "Would Like to Send You Notifications")).firstMatch
        guard notificationTitle.waitForExistence(timeout: 2) else { return }
        for title in ["Don’t Allow", "Don't Allow"] where alert.buttons[title].exists {
            alert.buttons[title].tap()
            return
        }
        XCTFail("Notification launch prompt has no denial action")
    }
}
